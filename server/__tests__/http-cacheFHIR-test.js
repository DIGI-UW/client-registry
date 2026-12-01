// Pins the HTTP contract of lib/tools/cacheFHIR.js (FHIR to Elasticsearch sync) against a real server.
jest.unmock('axios');
jest.unmock('request');
// A full sync persists sync:lastFHIR2ESSync to the config file; keep the real file untouched.
jest.mock('../lib/mixins/generalMixin', () => ({
  ...jest.requireActual('../lib/mixins/generalMixin'),
  updateConfigFile: jest.fn((path, value, callback) => callback()),
}));

const http = require('http');
const axios = require('axios');
const config = require('../lib/config');
const generalMixin = require('../lib/mixins/generalMixin');
const { fhir2ES } = require('../lib/tools/cacheFHIR');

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

const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

const ELEMENT = 'http://ihris.org/fhir/StructureDefinition/iHRISReportElement';
const element = (label, name) => ({ url: ELEMENT, extension: [{ url: 'label', valueString: label }, { url: 'name', valueString: name }] });
const RELATIONSHIP = {
  resourceType: 'Basic',
  id: 'patientreport',
  extension: [{
    url: 'http://ihris.org/fhir/StructureDefinition/iHRISReportDetails',
    extension: [
      { url: 'label', valueString: 'Patient Report' },
      { url: 'name', valueString: 'patients' },
      element('gender', 'gender'),
      element('given', "name.where(use='official').given"),
    ],
  }],
  subject: { reference: 'StructureDefinition/Patient' },
};
const SD = {
  resourceType: 'StructureDefinition',
  id: 'Patient',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  type: 'Patient',
  kind: 'resource',
  snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
};
const GOLDEN_TAG = () => config.get('codes:goldenRecord');

const patient = (id, given, linked = true) => ({
  resourceType: 'Patient',
  id,
  gender: 'male',
  name: [{ use: 'official', given }],
  link: linked ? [{ other: { reference: 'Patient/g1' }, type: 'refer' }] : [],
});
const golden = { resourceType: 'Patient', id: 'g1', meta: { tag: [{ code: 'tag' }] }, link: [{ other: { reference: 'Patient/p1' } }] };

const srv = fakeServer();

beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.reply = defaultReply;
  generalMixin.updateConfigFile.mockClear();
  config.set('fhirServer:baseURL', `${srv.base}/fhir`);
  config.set('fhirServer:username', 'hapi');
  config.set('fhirServer:password', 'secret');
  config.set('elastic:server', `${srv.base}/es`);
  config.set('elastic:username', 'esuser');
  config.set('elastic:password', 'espass');
  config.set('elastic:max_compilations_rate', '10000/1m');
  config.set('structureDefinition:reportRelationship', 'patientreport');
  golden.meta.tag[0].code = GOLDEN_TAG();
});

function defaultReply(req) {
  if (req.path === '/fhir/Basic/patientreport') return { body: RELATIONSHIP };
  if (req.path === '/fhir/StructureDefinition/Patient') return { body: SD };
  if (req.path.startsWith('/es/patients/_doc/')) return { body: { result: 'created', _shards: { total: 1, successful: 1, failed: 0 } } };
  return { body: { acknowledged: true } };
}

const sync = args => new Promise(r => fhir2ES(args, (...a) => r(a)));
const summary = req => `${req.method} ${req.url}`;
const docRequests = () => srv.requests.filter(r => r.path.startsWith('/es/patients/_doc/'));
const bundleOf = (...entries) => ({ resourceType: 'Bundle', entry: entries });

test('with a patientsBundle: reads the relationship, sets up the index, and indexes linked non-golden patients', async () => {
  const result = await sync({
    patientsBundle: bundleOf(
      { resource: patient('p1', ['John', 'Paul']) },
      { resource: patient('p2', ['Unlinked'], false) },
      { resource: golden },
      { fullUrl: `${srv.base}/fhir/Patient/p3`, request: { method: 'DELETE', url: 'Patient/p3' } },
      { resource: patient('p1', ['Duplicate']) },
    ),
  });

  expect(result).toEqual([]);
  expect(srv.requests.map(summary)).toEqual([
    'GET /fhir/Basic/patientreport',
    'GET /fhir/StructureDefinition/Patient',
    'PUT /es/_cluster/settings',
    'PUT /es/patients',
    'PUT /es/patients/_mapping',
    'POST /es/patients/_doc/p1',
    'DELETE /es/patients/_doc/p3',
  ]);
  const [rel, sd, settings, analyzer, mapping, doc, del] = srv.requests;

  for (const req of [rel, sd]) expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
  for (const req of [settings, analyzer, mapping, doc, del]) expect(req.headers.authorization).toBe(basic('esuser', 'espass'));
  for (const req of [settings, analyzer, mapping, doc]) expect(req.headers['content-type']).toMatch(/^application\/json/);

  expect(settings.body).toEqual({ transient: { 'script.max_compilations_rate': '10000/1m' } });
  expect(analyzer.body.settings.analysis.analyzer).toEqual({
    levenshtein_analyzer: { type: 'custom', tokenizer: 'keyword', filter: ['lowercase'] },
    phonetic_analyzer: { tokenizer: 'keyword', filter: ['lowercase', 'cr_metaphone'] },
  });
  expect(analyzer.body.settings.analysis.filter).toEqual({ cr_metaphone: { type: 'phonetic', encoder: 'metaphone', replace: false } });
  const textField = {
    type: 'text',
    analyzer: 'levenshtein_analyzer',
    fields: { jaro: { type: 'keyword' }, phonetic: { type: 'text', analyzer: 'phonetic_analyzer' } },
  };
  expect(mapping.body).toEqual({ properties: { patients: { type: 'keyword' }, gender: textField, given: textField } });

  // Array values are joined with spaces
  expect(doc.body).toEqual({ gender: 'male', given: 'John Paul', patients: 'Patient/p1' });
  expect(generalMixin.updateConfigFile).not.toHaveBeenCalled();
});

test('without a bundle: reads Patient/_history since lastSync in reverse order and records the sync time', async () => {
  srv.reply = req => (req.path === '/fhir/Patient/_history'
    ? { body: { resourceType: 'Bundle', type: 'history', entry: [{ resource: patient('newer', ['B']) }, { resource: patient('older', ['A']) }] } }
    : defaultReply(req));

  await sync({ lastSync: '2021-03-04T05:06:07' });

  const history = srv.requests.find(r => r.path === '/fhir/Patient/_history');
  expect(summary(history)).toBe('GET /fhir/Patient/_history?_since=2021-03-04T05%3A06%3A07');
  expect(history.headers.authorization).toBe(basic('hapi', 'secret'));
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/older', 'POST /es/patients/_doc/newer']);
  expect(generalMixin.updateConfigFile).toHaveBeenCalledWith(
    ['sync', 'lastFHIR2ESSync'], expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/), expect.any(Function),
  );
});

test('an invalid lastSync falls back to the epoch', async () => {
  await sync({ lastSync: 'not a date' });
  expect(srv.requests.map(r => r.url)).toContain('/fhir/Patient/_history?_since=1970-01-01T00%3A00%3A00');
});

test.each([400, 403])('a %i when creating the analyzer or mapping is treated as "already exists"', async (status) => {
  srv.reply = req => (req.path === '/es/patients' || req.path === '/es/patients/_mapping' ? { status, body: {} } : defaultReply(req));
  await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['John']) }) });
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p1']);
});

test('any other analyzer error stops the sync with true before the mapping or documents', async () => {
  srv.reply = req => (req.path === '/es/patients' ? { status: 500, body: {} } : defaultReply(req));
  expect(await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['John']) }) })).toEqual([true]);
  expect(srv.requests.map(summary)).not.toContain('PUT /es/patients/_mapping');
  expect(docRequests()).toHaveLength(0);
});

test('a 409 when indexing a document is retried with the same body after a delay', async () => {
  let attempts = 0;
  srv.reply = (req) => {
    if (req.path === '/es/patients/_doc/p1' && ++attempts === 1) return { status: 409, body: {} };
    return defaultReply(req);
  };
  await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['John']) }) });
  const docs = docRequests();
  expect(docs).toHaveLength(2);
  expect(docs[1].body).toEqual(docs[0].body);
}, 10000);

test('a 2xx with failed shards is retried after a delay', async () => {
  let attempts = 0;
  srv.reply = (req) => {
    if (req.path === '/es/patients/_doc/p1' && ++attempts === 1) return { body: { _shards: { total: 1, successful: 0, failed: 1 } } };
    return defaultReply(req);
  };
  await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['John']) }) });
  expect(docRequests()).toHaveLength(2);
}, 10000);

test('other indexing errors are logged and the sync continues', async () => {
  srv.reply = req => (req.path === '/es/patients/_doc/p1' ? { status: 500, body: { error: 'boom' } } : defaultReply(req));
  const result = await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['A']) }, { resource: patient('p2', ['B']) }) });
  expect(result).toEqual([]);
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p1', 'POST /es/patients/_doc/p2']);
});

test('a failed ES delete is logged and the sync continues', async () => {
  srv.reply = req => (req.method === 'DELETE' ? { status: 404, body: {} } : defaultReply(req));
  const result = await sync({
    patientsBundle: bundleOf(
      { fullUrl: 'Patient/gone', request: { method: 'DELETE' } },
      { resource: patient('p1', ['A']) },
    ),
  });
  expect(result).toEqual([]);
  expect(docRequests().map(summary)).toEqual(['DELETE /es/patients/_doc/gone', 'POST /es/patients/_doc/p1']);
});

test('a structure definition without a snapshot stops the sync with true', async () => {
  srv.reply = req => (req.path === '/fhir/StructureDefinition/Patient' ? { status: 404, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['A']) }) })).toEqual([true]);
  expect(srv.requests.filter(r => r.path.startsWith('/es'))).toHaveLength(0);
});

test('a report element whose label has two data types is logged and skipped', async () => {
  const twoTypes = { url: ELEMENT, extension: [{ url: 'label', valueString: 'g', valueCode: 'g' }, { url: 'name', valueString: 'gender' }] };
  const relationship = JSON.parse(JSON.stringify(RELATIONSHIP));
  relationship.extension[0].extension.push(twoTypes);
  srv.reply = req => (req.path === '/fhir/Basic/patientreport' ? { body: relationship } : defaultReply(req));
  expect(await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['A']) }) })).toEqual([]);
  const mapping = srv.requests.find(r => r.path === '/es/patients/_mapping');
  expect(Object.keys(mapping.body.properties)).toEqual(['patients', 'gender', 'given']);
});

test('a linked report element without a label is logged and skipped', async () => {
  const relationship = JSON.parse(JSON.stringify(RELATIONSHIP));
  relationship.extension.push({
    url: 'http://ihris.org/fhir/StructureDefinition/iHRISReportLink',
    extension: [
      { url: 'name', valueString: 'linked' },
      { url: 'resource', valueString: 'Patient' },
      { url: 'linkElement', valueString: 'Patient.link.other.reference' },
      { url: 'linkTo', valueString: 'patients' },
      { url: ELEMENT, extension: [{ url: 'name', valueString: 'gender' }] },
    ],
  });
  srv.reply = req => (req.path === '/fhir/Basic/patientreport' ? { body: relationship } : defaultReply(req));
  expect(await sync({ patientsBundle: bundleOf({ resource: patient('p1', ['A']) }) })).toEqual([]);
  const mapping = srv.requests.find(r => r.path === '/es/patients/_mapping');
  expect(Object.keys(mapping.body.properties)).toEqual(['patients', 'linked', 'gender', 'given']);
});

test('an error thrown by the caller after indexing reaches the caller once, not the indexing error handler', async () => {
  // Records what the promise built on each ES document request rejects with, which also keeps the caller's
  // error from becoming an unhandled rejection.
  const rejections = [];
  const realPost = axios.post;
  const post = jest.spyOn(axios, 'post').mockImplementation((...args) => {
    const request = realPost.apply(axios, args);
    const then = request.then.bind(request);
    request.then = (...handlers) => {
      const derived = then(...handlers);
      derived.catch(err => rejections.push(err));
      return derived;
    };
    return request;
  });
  const boom = new Error('thrown by the caller');
  let calls = 0;
  try {
    await new Promise((resolve) => {
      fhir2ES({ patientsBundle: bundleOf({ resource: patient('p1', ['A']) }) }, () => {
        calls += 1;
        resolve();
        throw boom;
      });
    });
    // give the request's error handler a chance to run the callback again
    await new Promise(r => setTimeout(r, 100));
  } finally {
    post.mockRestore();
  }
  expect(calls).toBe(1);
  expect(rejections).toEqual([boom]);
  expect(docRequests()).toHaveLength(1);
});
