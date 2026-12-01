// Pins the HTTP contract of lib/fhir.js against a real server, so the transport library can be swapped safely.
jest.unmock('axios');

const http = require('http');
const config = require('../lib/config');
const fhirWrapper = require('../lib/fhir')();

/** Recording HTTP server; set `reply(req)` to script a `{ status, headers, body }` response (string body = raw text). */
function fakeServer() {
  const srv = { requests: [], reply: () => ({ status: 200, body: {} }) };
  srv.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      const rec = { method: req.method, url: req.url, path: req.url.split('?')[0], headers: req.headers, raw, body };
      srv.requests.push(rec);
      const { status = 200, headers = {}, body: out = {} } = srv.reply(rec) || {};
      const isText = typeof out === 'string';
      res.writeHead(status, { 'Content-Type': isText ? 'text/plain' : 'application/json', ...headers });
      res.end(isText ? out : JSON.stringify(out));
    });
  });
  srv.start = () => new Promise(r => srv.server.listen(0, '127.0.0.1', () => {
    srv.base = `http://127.0.0.1:${srv.server.address().port}`;
    r();
  }));
  srv.stop = () => new Promise(r => { srv.server.closeAllConnections(); srv.server.close(r); });
  return srv;
}

const closedPortUrl = async () => {
  const s = fakeServer();
  await s.start();
  await s.stop();
  return s.base;
};

const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const getResource = opts => new Promise(r => fhirWrapper.getResource(opts, (data, status) => r({ data, status })));

const srv = fakeServer();
let FHIR;

beforeAll(async () => {
  await srv.start();
  FHIR = `${srv.base}/fhir`;
});
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.reply = () => ({ status: 200, body: {} });
  config.set('fhirServer:baseURL', FHIR);
  config.set('fhirServer:username', 'hapi');
  config.set('fhirServer:password', 'secret');
});

const bundle = (entries, next) => ({
  resourceType: 'Bundle',
  type: 'searchset',
  entry: entries.map(id => ({ resource: { resourceType: 'Patient', id } })),
  link: [{ relation: 'self', url: 'self-url' }].concat(next ? [{ relation: 'next', url: next }] : []),
});

describe('getResource', () => {
  test('reads by id with basic auth and returns the body and status', async () => {
    const patient = { resourceType: 'Patient', id: '123' };
    srv.reply = () => ({ body: patient });
    const { data, status } = await getResource({ resource: 'Patient', id: '123' });
    expect(status).toBe(200);
    expect(data).toEqual(patient);
    expect(srv.requests).toHaveLength(1);
    const req = srv.requests[0];
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/fhir/Patient/123');
    expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
    expect(req.headers['cache-control']).toBeUndefined();
  });

  test('appends extraPath, _count and the split query, encoding each value', async () => {
    srv.reply = () => ({ body: bundle(['a']) });
    await getResource({
      resource: 'Patient',
      extraPath: ['_history'],
      count: 5,
      query: '_since=2020-01-01T00:00:00&identifier=http://x.org|1&_id=a,b&_include=Patient:link',
    });
    expect(srv.requests[0].url).toBe('/fhir/Patient/_history?_count=5&_since=2020-01-01T00%3A00%3A00'
      + '&identifier=http%3A%2F%2Fx.org%7C1&_id=a%2Cb&_include=Patient%3Alink');
  });

  test('follows a redirect', async () => {
    const patient = { resourceType: 'Patient', id: '123' };
    srv.reply = req => (req.path.startsWith('/secure') ? { body: patient } : { status: 301, headers: { Location: `/secure${req.url}` }, body: {} });
    const { data, status } = await getResource({ resource: 'Patient', id: '123' });
    expect(status).toBe(200);
    expect(data).toEqual(patient);
    expect(srv.requests.map(r => `${r.method} ${r.url}`)).toEqual(['GET /fhir/Patient/123', 'GET /secure/fhir/Patient/123']);
  });

  test('sends Cache-Control: no-cache when noCaching is set', async () => {
    srv.reply = () => ({ body: bundle([]) });
    await getResource({ resource: 'Patient', noCaching: true });
    expect(srv.requests[0].headers['cache-control']).toBe('no-cache');
  });

  test('without a count, follows next links verbatim and concatenates entries', async () => {
    const next = `${srv.base}/fhir?_getpages=abc&_getpagesoffset=2&_count=2&_bundletype=searchset`;
    srv.reply = req => (req.url === '/fhir/Patient' ? { body: bundle(['p1', 'p2'], next) } : { body: bundle(['p3']) });
    const { data, status } = await getResource({ resource: 'Patient' });
    expect(srv.requests.map(r => r.url)).toEqual([
      '/fhir/Patient',
      '/fhir?_getpages=abc&_getpagesoffset=2&_count=2&_bundletype=searchset',
    ]);
    expect(srv.requests[1].headers.authorization).toBe(basic('hapi', 'secret'));
    expect(status).toBe(200);
    expect(data.entry.map(e => e.resource.id)).toEqual(['p1', 'p2', 'p3']);
    // link comes from the last page fetched
    expect(data.link).toEqual([{ relation: 'self', url: 'self-url' }]);
  });

  test('with a count, stops once a page reaches the count', async () => {
    srv.reply = () => ({ body: bundle(['p1', 'p2'], `${srv.base}/fhir?page=2`) });
    const { data } = await getResource({ resource: 'Patient', count: 2 });
    expect(srv.requests).toHaveLength(1);
    expect(data.entry).toHaveLength(2);
    expect(data.resourceType).toBe('Bundle');
  });

  // Suspected bug: when a short page has a next link, later pages replace earlier entries instead of adding to them.
  test('with a count, a short page follows next but only the last page is returned', async () => {
    srv.reply = req => (req.url.startsWith('/fhir/Patient') ? { body: bundle(['p1'], `${srv.base}/fhir?page=2`) } : { body: bundle(['p2']) });
    const { data } = await getResource({ resource: 'Patient', count: 5 });
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir/Patient?_count=5', '/fhir?page=2']);
    expect(data.entry.map(e => e.resource.id)).toEqual(['p2']);
  });

  test('a _count inside query sets the page size and every next link is still followed', async () => {
    srv.reply = req => (req.url === '/fhir/Patient?_count=1'
      ? { body: { ...bundle(['p1'], `${srv.base}/fhir?page=2`), total: 2 } }
      : { body: { ...bundle(['p2']), total: 2 } });
    const { data } = await getResource({ resource: 'Patient', query: '_count=1' });
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir/Patient?_count=1', '/fhir?page=2']);
    expect(data.entry.map(e => e.resource.id)).toEqual(['p1', 'p2']);
    expect(data.total).toBe(2);
  });

  test('a supplied url is fetched as-is and its next link is not followed', async () => {
    srv.reply = () => ({ body: bundle(['p1'], `${srv.base}/fhir?page=2`) });
    const { data } = await getResource({ url: `${FHIR}/Patient?name=a%20b&_count=1` });
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir/Patient?name=a%20b&_count=1']);
    expect(data.entry).toHaveLength(1);
  });

  test('a query part without exactly one "=" returns 400 without any request', async () => {
    const { data, status } = await getResource({ resource: 'Patient', query: 'bad' });
    expect(status).toBe(400);
    expect(data).toEqual({ entry: [] });
    expect(srv.requests).toHaveLength(0);
  });

  test('an empty page after the first keeps the entries already read', async () => {
    srv.reply = req => (req.url === '/fhir/Patient?_count=1'
      ? { body: bundle(['p1'], `${srv.base}/fhir?page=2`) }
      : { body: bundle([]) });
    const { data, status } = await getResource({ resource: 'Patient', query: '_count=1' });
    expect(status).toBe(200);
    expect(data.entry.map(e => e.resource.id)).toEqual(['p1']);
  });

  test('an error on a page after the first stops paging and is returned as the status', async () => {
    srv.reply = (req) => {
      if (req.url === '/fhir/Patient?_count=1') return { body: bundle(['p1'], `${srv.base}/fhir?page=2`) };
      if (req.url === '/fhir?page=2') return { status: 410, body: { resourceType: 'OperationOutcome', issue: [] } };
      return { body: bundle(['p3']) };
    };
    const { data, status } = await getResource({ resource: 'Patient', query: '_count=1' });
    expect(status).toBe(410);
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir/Patient?_count=1', '/fhir?page=2']);
    expect(data.entry.map(e => e.resource.id)).toEqual(['p1']);
  });

  test('a non-2xx JSON response is returned as the data with its status', async () => {
    const oo = { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] };
    srv.reply = () => ({ status: 404, body: oo });
    expect(await getResource({ resource: 'Patient', id: 'missing' })).toEqual({ data: oo, status: 404 });
  });

  test('a non-2xx search does not follow next links', async () => {
    srv.reply = () => ({ status: 500, body: bundle(['p1'], `${srv.base}/fhir?page=2`) });
    const { data, status } = await getResource({ resource: 'Patient' });
    expect(srv.requests).toHaveLength(1);
    expect(status).toBe(500);
    expect(data.entry).toHaveLength(1);
  });

  test('a non-JSON response yields an empty entry list with the status', async () => {
    srv.reply = () => ({ status: 502, body: 'Bad Gateway' });
    expect(await getResource({ resource: 'Patient' })).toEqual({ data: { entry: [] }, status: 502 });
  });

  test('an empty searchset yields the bundle with entry: []', async () => {
    srv.reply = () => ({ body: { resourceType: 'Bundle', type: 'searchset', total: 0 } });
    const { data } = await getResource({ resource: 'Patient' });
    expect(data).toEqual({ resourceType: 'Bundle', type: 'searchset', total: 0, entry: [], link: undefined });
  });
});

describe('deleteResource', () => {
  const del = resource => new Promise(r => fhirWrapper.deleteResource(resource, (...args) => r(args)));

  test('sends DELETE to base/resource with auth and passes the raw body string back', async () => {
    srv.reply = () => ({ body: { resourceType: 'OperationOutcome' } });
    const [err, body] = await del('Patient/1');
    expect(err).toBeNull();
    expect(body).toBe('{"resourceType":"OperationOutcome"}');
    expect(srv.requests[0].method).toBe('DELETE');
    expect(srv.requests[0].url).toBe('/fhir/Patient/1');
    expect(srv.requests[0].headers.authorization).toBe(basic('hapi', 'secret'));
  });

  test('a 3xx counts as success', async () => {
    srv.reply = () => ({ status: 304, body: '' });
    const [err] = await del('Patient/1');
    expect(err).toBeNull();
  });

  test('a 4xx yields error argument true', async () => {
    srv.reply = () => ({ status: 404, body: {} });
    expect(await del('Patient/1')).toEqual([true]);
  });

  test('a network error yields the request error', async () => {
    config.set('fhirServer:baseURL', `${await closedPortUrl()}/fhir`);
    const [err] = await del('Patient/1');
    expect(err.code).toBe('ECONNREFUSED');
  });
});

describe('saveResource', () => {
  const save = resourceData => new Promise(r => fhirWrapper.saveResource({ resourceData }, (...args) => r(args)));
  const tx = { resourceType: 'Bundle', type: 'transaction', entry: [{ resource: { resourceType: 'Patient', id: 'p1' }, request: { method: 'PUT', url: 'Patient/p1' } }] };

  test('POSTs the JSON bundle to the base URL and passes back the parsed body', async () => {
    const response = { resourceType: 'Bundle', type: 'transaction-response' };
    srv.reply = () => ({ body: response });
    const [err, body] = await save(tx);
    expect(err).toBeNull();
    expect(body).toEqual(response);
    const req = srv.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/fhir');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
    expect(req.body).toEqual(tx);
  });

  test('a non-2xx yields error true with the parsed body', async () => {
    const oo = { resourceType: 'OperationOutcome', issue: [] };
    srv.reply = () => ({ status: 400, body: oo });
    expect(await save(tx)).toEqual([true, oo]);
  });
});

describe('create', () => {
  const create = resource => new Promise(r => fhirWrapper.create(resource, (...args) => r(args)));

  test('POSTs a non-Bundle resource to base/resourceType and passes code, err, res and body', async () => {
    const patient = { resourceType: 'Patient', name: [{ family: 'Doe' }] };
    srv.reply = () => ({ status: 201, body: { ...patient, id: 'new' } });
    const [code, err, res, body] = await create(patient);
    expect(code).toBe(201);
    expect(err).toBeNull();
    expect(res.statusCode).toBe(201);
    expect(body).toEqual({ ...patient, id: 'new' });
    const req = srv.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/fhir/Patient');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
    expect(req.body).toEqual(patient);
  });

  test('POSTs transaction and batch bundles to the base URL', async () => {
    await create({ resourceType: 'Bundle', type: 'transaction', entry: [] });
    await create({ resourceType: 'Bundle', type: 'batch', entry: [] });
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir', '/fhir']);
  });

  test('other bundle types are rejected with 400 before any request', async () => {
    const [code, err] = await create({ resourceType: 'Bundle', type: 'collection' });
    expect(code).toBe(400);
    expect(err.message).toBe("Bundles must of type 'transaction' or 'batch'");
    expect(err.response).toEqual({ status: 400 });
    expect(srv.requests).toHaveLength(0);
  });

  test('an undefined resource is rejected with 400', async () => {
    const [code, err] = await create(undefined);
    expect(code).toBe(400);
    expect(err.message).toBe('resource must be defined');
  });

  test('a non-2xx status is passed through as code with a null error', async () => {
    const oo = { resourceType: 'OperationOutcome', issue: [] };
    srv.reply = () => ({ status: 422, body: oo });
    const [code, err, res, body] = await create({ resourceType: 'Patient' });
    expect(code).toBe(422);
    expect(err).toBeNull();
    expect(res.statusCode).toBe(422);
    expect(body).toEqual(oo);
  });

  test('a redirect is not followed: the 3xx is passed through and nothing else is requested', async () => {
    srv.reply = req => (req.path.startsWith('/secure')
      ? { body: { resourceType: 'Bundle', type: 'searchset', total: 0 } }
      : { status: 301, headers: { Location: `/secure${req.url}` }, body: {} });
    const [code] = await create({ resourceType: 'Patient' });
    expect(code).toBe(301);
    expect(srv.requests.map(r => `${r.method} ${r.url}`)).toEqual(['POST /fhir/Patient']);
  });

  test('a network error yields code 500 with the error and no response', async () => {
    config.set('fhirServer:baseURL', `${await closedPortUrl()}/fhir`);
    const [code, err, res, body] = await create({ resourceType: 'Patient' });
    expect(code).toBe(500);
    expect(err.code).toBe('ECONNREFUSED');
    expect(res).toBeUndefined();
    expect(body).toBeUndefined();
  });
});

describe('$meta-delete', () => {
  const params = { resourceType: 'Parameters', parameter: [{ name: 'meta', valueMeta: { tag: [{ code: 'x' }] } }] };

  test('POSTs the Parameters JSON to Type/id/$meta-delete and resolves', async () => {
    await expect(fhirWrapper['$meta-delete']({ resourceParameters: params, resourceType: 'Patient', resourceID: 'p1' })).resolves.toBeUndefined();
    const req = srv.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/fhir/Patient/p1/$meta-delete');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
    expect(req.body).toEqual(params);
  });

  test('a network error rejects with the request error', async () => {
    config.set('fhirServer:baseURL', `${await closedPortUrl()}/fhir`);
    await expect(fhirWrapper['$meta-delete']({ resourceParameters: params, resourceType: 'Patient', resourceID: 'p1' }))
      .rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  test('a non-2xx response rejects with the status and body', async () => {
    const outcome = { resourceType: 'OperationOutcome', issue: [{ severity: 'error' }] };
    srv.reply = () => ({ status: 404, body: outcome });
    await expect(fhirWrapper['$meta-delete']({ resourceParameters: params, resourceType: 'Patient', resourceID: 'p1' }))
      .rejects.toMatchObject({ message: '$meta-delete on Patient/p1 returned 404', statusCode: 404, body: outcome });
  });

  test('a redirect rejects, because the tag was not removed', async () => {
    srv.reply = req => ({ status: 301, headers: { Location: `/secure${req.url}` }, body: {} });
    await expect(fhirWrapper['$meta-delete']({ resourceParameters: params, resourceType: 'Patient', resourceID: 'p1' }))
      .rejects.toMatchObject({ statusCode: 301 });
    expect(srv.requests).toHaveLength(1);
  });
});
