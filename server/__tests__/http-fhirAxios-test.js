// Pins the HTTP contract of lib/modules/fhirAxios.js against a real server, so the axios upgrade can be verified.
jest.unmock('axios');
jest.unmock('request');

const http = require('http');
const config = require('../lib/config');
const fhirAxios = require('../lib/modules/fhirAxios');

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
  fhirAxios.options = { base: undefined, username: undefined, password: undefined };
});

describe('auth', () => {
  // Credentials come only from fhirAxios.options, which nothing in lib sets, so fhirServer:username/password
  // are ignored. With an empty auth object axios still sends Basic auth for an empty user and password.
  test('ignores fhirServer credentials and sends Basic auth for ":" when options are unset', async () => {
    await fhirAxios.read('Patient', '1');
    expect(srv.requests[0].headers.authorization).toBe(basic('', ''));
  });

  test('sends Basic auth from fhirAxios.options when both username and password are set', async () => {
    fhirAxios.options = { username: 'u', password: 'p' };
    await fhirAxios.read('Patient', '1');
    expect(srv.requests[0].headers.authorization).toBe(basic('u', 'p'));
  });
});

describe('read', () => {
  test('GETs Type/id and resolves with the parsed body', async () => {
    const patient = { resourceType: 'Patient', id: '1' };
    srv.reply = () => ({ body: patient });
    await expect(fhirAxios.read('Patient', '1')).resolves.toEqual(patient);
    expect(srv.requests[0].method).toBe('GET');
    expect(srv.requests[0].url).toBe('/fhir/Patient/1');
    expect(srv.requests[0].headers['cache-control']).toBeUndefined();
  });

  test('GETs Type/id/_history/vid when a version is given', async () => {
    await fhirAxios.read('Patient', '1', '3');
    expect(srv.requests[0].url).toBe('/fhir/Patient/1/_history/3');
  });

  test('GETs Type when no id is given', async () => {
    await fhirAxios.read('Patient');
    expect(srv.requests[0].url).toBe('/fhir/Patient');
  });

  test('a non-2xx rejects with err.response carrying status and parsed data', async () => {
    const oo = { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] };
    srv.reply = () => ({ status: 404, body: oo });
    const err = await fhirAxios.read('Patient', 'x').catch(e => e);
    expect(err.response.status).toBe(404);
    expect(err.response.data).toEqual(oo);
  });

  test('a network error rejects with the connection error and no response', async () => {
    config.set('fhirServer:baseURL', `${await closedPortUrl()}/fhir`);
    const err = await fhirAxios.read('Patient', '1').catch(e => e);
    expect(err.code).toBe('ECONNREFUSED');
    expect(err.response).toBeUndefined();
  });

  test('an undefined resource rejects with a 400 InvalidRequestError', async () => {
    const err = await fhirAxios.read(undefined).catch(e => e);
    expect(err.message).toBe('resource must be defined');
    expect(err.response.status).toBe(400);
    expect(err.response.body.resourceType).toBe('OperationOutcome');
  });
});

describe('search', () => {
  test('GETs Type with no-cache and serializes params with qs, repeating array keys', async () => {
    const bundle = { resourceType: 'Bundle', entry: [] };
    srv.reply = () => ({ body: bundle });
    await expect(fhirAxios.search('Patient', {
      identifier: 'http://x.org|1',
      _id: 'a,b',
      _include: 'Patient:link',
      given: ['John', 'Paul'],
      name: 'a b',
    })).resolves.toEqual(bundle);
    const req = srv.requests[0];
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/fhir/Patient?identifier=http%3A%2F%2Fx.org%7C1&_id=a%2Cb&_include=Patient%3Alink'
      + '&given=John&given=Paul&name=a%20b');
    expect(req.headers['cache-control']).toBe('no-cache');
  });

  test('URLSearchParams are serialized with their own toString', async () => {
    await fhirAxios.search('Patient', new URLSearchParams([['name', 'a b'], ['name', 'c']]));
    expect(srv.requests[0].url).toBe('/fhir/Patient?name=a+b&name=c');
  });

  test('no params sends no query string', async () => {
    await fhirAxios.search('Patient');
    expect(srv.requests[0].url).toBe('/fhir/Patient');
  });

  test('a non-2xx rejects with status and data', async () => {
    srv.reply = () => ({ status: 400, body: { resourceType: 'OperationOutcome' } });
    const err = await fhirAxios.search('Patient', { bad: 'x' }).catch(e => e);
    expect(err.response.status).toBe(400);
    expect(err.response.data).toEqual({ resourceType: 'OperationOutcome' });
  });
});

describe('searchLink', () => {
  test('GETs the URL verbatim without no-cache', async () => {
    await fhirAxios.searchLink(`${FHIR}?_getpages=abc&_getpagesoffset=20&_count=20`);
    expect(srv.requests[0].url).toBe('/fhir?_getpages=abc&_getpagesoffset=20&_count=20');
    expect(srv.requests[0].headers['cache-control']).toBeUndefined();
  });
});

describe('searchAll', () => {
  const page = (ids, next) => ({
    resourceType: 'Bundle',
    entry: ids.map(id => ({ resource: { resourceType: 'Patient', id } })),
    link: next ? [{ relation: 'next', url: next }] : [],
  });

  const PENDING = Symbol('pending');
  const settleWithin = (promise, ms) => Promise.race([
    promise.then(v => ({ v }), e => ({ e })),
    new Promise(r => setTimeout(() => r(PENDING), ms)),
  ]);

  // Suspected bug: async 3's doWhilst expects an async test callback, but searchAll passes a synchronous
  // predicate, so after the first page it neither follows next links nor settles.
  test('GETs the first page with params, then never settles', async () => {
    srv.reply = () => ({ body: page(['p1'], `${FHIR}?page=2`) });
    const outcome = await settleWithin(fhirAxios.searchAll('Patient', { gender: 'male' }), 500);
    expect(outcome).toBe(PENDING);
    expect(srv.requests.map(r => r.url)).toEqual(['/fhir/Patient?gender=male']);
  });

  test('a failing first page rejects with that error', async () => {
    srv.reply = () => ({ status: 500, body: {} });
    const outcome = await settleWithin(fhirAxios.searchAll('Patient'), 2000);
    expect(outcome.e.response.status).toBe(500);
  });
});

describe('create', () => {
  test('POSTs JSON to Type and resolves with the parsed body', async () => {
    const patient = { resourceType: 'Patient', name: [{ family: 'Doe' }] };
    srv.reply = () => ({ status: 201, body: { ...patient, id: '9' } });
    await expect(fhirAxios.create(patient)).resolves.toEqual({ ...patient, id: '9' });
    const req = srv.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/fhir/Patient');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.body).toEqual(patient);
  });

  test('POSTs transaction bundles to the base URL', async () => {
    await fhirAxios.create({ resourceType: 'Bundle', type: 'transaction', entry: [] });
    expect(srv.requests[0].url).toBe('/fhir');
  });

  // Suspected bug: the rejection's 400 OperationOutcome response is replaced with { status: 404 }, and the
  // invalid bundle is still POSTed.
  test('other bundle types reject with response { status: 404 } but are still POSTed', async () => {
    const err = await fhirAxios.create({ resourceType: 'Bundle', type: 'collection' }).catch(e => e);
    expect(err.message).toBe("Bundles must of type 'transaction' or 'batch'");
    expect(err.response).toEqual({ status: 404 });
    await new Promise(r => setTimeout(r, 200));
    expect(srv.requests.map(r => `${r.method} ${r.url}`)).toEqual(['POST /fhir']);
  });

  test('a non-2xx rejects with status and data', async () => {
    srv.reply = () => ({ status: 422, body: { resourceType: 'OperationOutcome' } });
    const err = await fhirAxios.create({ resourceType: 'Patient' }).catch(e => e);
    expect(err.response.status).toBe(422);
    expect(err.response.data).toEqual({ resourceType: 'OperationOutcome' });
  });
});

describe('update', () => {
  test('PUTs JSON to Type/id and resolves with the parsed body', async () => {
    const patient = { resourceType: 'Patient', id: 'p1', gender: 'male' };
    srv.reply = () => ({ body: { ...patient, meta: { versionId: '2' } } });
    await expect(fhirAxios.update(patient)).resolves.toEqual({ ...patient, meta: { versionId: '2' } });
    const req = srv.requests[0];
    expect(req.method).toBe('PUT');
    expect(req.url).toBe('/fhir/Patient/p1');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.body).toEqual(patient);
  });

  test('a resource without an id rejects with a 400 InvalidRequestError', async () => {
    const err = await fhirAxios.update({ resourceType: 'Patient' }).catch(e => e);
    expect(err.message).toBe('resource must have an id field');
    expect(err.response.status).toBe(400);
  });

  test('a non-2xx rejects with status and data', async () => {
    srv.reply = () => ({ status: 409, body: { resourceType: 'OperationOutcome' } });
    const err = await fhirAxios.update({ resourceType: 'Patient', id: 'p1' }).catch(e => e);
    expect(err.response.status).toBe(409);
    expect(err.response.data).toEqual({ resourceType: 'OperationOutcome' });
  });
});

describe('delete', () => {
  test('sends DELETE to Type with params as the query string', async () => {
    srv.reply = () => ({ body: { resourceType: 'OperationOutcome' } });
    await expect(fhirAxios.delete('Patient', { identifier: 'http://x.org|1' })).resolves.toEqual({ resourceType: 'OperationOutcome' });
    expect(srv.requests[0].method).toBe('DELETE');
    expect(srv.requests[0].url).toBe('/fhir/Patient?identifier=http%3A%2F%2Fx.org%7C1');
  });

  test('a non-2xx rejects with status and data', async () => {
    srv.reply = () => ({ status: 412, body: { resourceType: 'OperationOutcome' } });
    const err = await fhirAxios.delete('Patient', { _id: '1' }).catch(e => e);
    expect(err.response.status).toBe(412);
  });
});

describe('expunge', () => {
  test('POSTs the Parameters JSON to Type/$expunge', async () => {
    const params = { resourceType: 'Parameters', parameter: [{ name: 'expungeDeletedResources', valueBoolean: true }] };
    await fhirAxios.expunge('Patient', params);
    const req = srv.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/fhir/Patient/$expunge');
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.body).toEqual(params);
  });

  test('omitted params POST an empty JSON object', async () => {
    await fhirAxios.expunge('Patient');
    expect(srv.requests[0].body).toEqual({});
  });

  test('an undefined resource rejects without a request', async () => {
    const err = await fhirAxios.expunge(undefined).catch(e => e);
    expect(err.message).toBe('resource must be defined');
    expect(srv.requests).toHaveLength(0);
  });
});

describe('expand', () => {
  const expansion = (contains, total, offset, count) => ({
    resourceType: 'ValueSet',
    expansion: {
      total,
      offset,
      parameter: count === undefined ? [] : [{ name: 'count', valueInteger: count }],
      contains,
    },
  });

  test('GETs ValueSet/id/$expand with params and resolves with the ValueSet', async () => {
    const vs = expansion([{ code: 'a' }], 1);
    srv.reply = () => ({ body: vs });
    await expect(fhirAxios.expand('gender', { filter: 'ma le' })).resolves.toEqual(vs);
    expect(srv.requests[0].method).toBe('GET');
    expect(srv.requests[0].url).toBe('/fhir/ValueSet/gender/$expand?filter=ma%20le');
  });

  test('containsOnly resolves with contains when the expansion is complete', async () => {
    srv.reply = () => ({ body: expansion([{ code: 'a' }, { code: 'b' }], 2) });
    await expect(fhirAxios.expand('gender', {}, false, true)).resolves.toEqual([{ code: 'a' }, { code: 'b' }]);
  });

  test('containsOnly rejects when the expansion is partial', async () => {
    srv.reply = () => ({ body: expansion([{ code: 'a' }], 2) });
    const err = await fhirAxios.expand('gender', {}, false, true).catch(e => e);
    expect(err.message).toMatch(/Unable to return only the contains element/);
  });

  test('complete with a single page resolves without further requests', async () => {
    srv.reply = () => ({ body: expansion([{ code: 'a' }], 1, 0, 1) });
    await expect(fhirAxios.expand('gender', {}, true, true)).resolves.toEqual([{ code: 'a' }]);
    expect(srv.requests).toHaveLength(1);
  });

  // Suspected bug: fetching the next page references an undefined `partition` variable.
  test('complete with more pages rejects with a ReferenceError before requesting the next page', async () => {
    srv.reply = () => ({ body: expansion([{ code: 'a' }], 2, 0, 1) });
    const err = await fhirAxios.expand('gender', {}, true, true).catch(e => e);
    expect(err).toBeInstanceOf(ReferenceError);
    expect(err.message).toMatch(/partition/);
    expect(srv.requests).toHaveLength(1);
  });
});

describe('lookup', () => {
  test('GETs CodeSystem/$lookup with system and code encoded into the query', async () => {
    srv.reply = () => ({ body: { resourceType: 'Parameters' } });
    await expect(fhirAxios.lookup({ system: 'http://hl7.org/fhir/administrative-gender', code: 'male', ignored: 'x' }))
      .resolves.toEqual({ resourceType: 'Parameters' });
    expect(srv.requests[0].url).toBe('/fhir/CodeSystem/$lookup?system=http%3A%2F%2Fhl7.org%2Ffhir%2Fadministrative-gender&code=male');
  });
});
