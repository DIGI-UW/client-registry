// Pins the HTTP contract of lib/tools/cacheFHIR.js (FHIR to Elasticsearch sync) against a real server.
jest.unmock('axios');

const http = require('http');
const axios = require('axios');
const config = require('../lib/config');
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
/** The writes that record the sync time on the index, as opposed to createMapping's properties-only PUT. */
const syncTimeWrites = () => srv.requests.filter(r => r.method === 'PUT' && r.path === '/es/patients/_mapping' && r.body._meta);
const SYNC_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/;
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
  expect(syncTimeWrites()).toEqual([]);
});

const historyBundle = (entries, total = entries.length) => ({ resourceType: 'Bundle', type: 'history', total, entry: entries });
const deletion = id => ({ fullUrl: `${srv.base}/fhir/Patient/${id}`, request: { method: 'DELETE', url: `Patient/${id}` } });

test('with a valid lastSync: reads Patient/_history since lastSync and records the sync time', async () => {
  srv.reply = req => (req.path === '/fhir/Patient/_history'
    ? { body: historyBundle([{ resource: patient('p2', ['B']) }, { resource: patient('p1', ['A']) }]) }
    : defaultReply(req));

  await sync({ lastSync: '2021-03-04T05:06:07' });

  const history = srv.requests.find(r => r.path === '/fhir/Patient/_history');
  expect(summary(history)).toBe('GET /fhir/Patient/_history?_since=2021-03-04T05%3A06%3A07');
  expect(history.headers.authorization).toBe(basic('hapi', 'secret'));
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p2', 'POST /es/patients/_doc/p1']);
  expect(syncTimeWrites().map(r => r.body)).toEqual([{ _meta: { opencr: { lastFHIR2ESSync: expect.stringMatching(SYNC_TIME) } } }]);
  expect(srv.requests.some(r => r.method === 'GET' && r.path === '/es/patients/_mapping')).toBe(false);
});

test('a failed write of the sync time still completes the sync', async () => {
  srv.reply = (req) => {
    if (req.path === '/fhir/Patient/_history') return { body: historyBundle([{ resource: patient('p1', ['A']) }]) };
    if (req.method === 'PUT' && req.path === '/es/patients/_mapping' && req.body._meta) return { status: 500, body: {} };
    return defaultReply(req);
  };
  expect(await sync({ lastSync: '2021-03-04T05:06:07' })).toEqual([]);
  expect(syncTimeWrites()).toHaveLength(1);
});

test('without lastSync: reads the sync time from the index, reads _history since it, and records the new time there beside the other _meta keys', async () => {
  srv.reply = (req) => {
    if (req.method === 'GET' && req.path === '/es/patients/_mapping') {
      return { body: { patients: { mappings: { _meta: { owner: 'ops', opencr: { lastFHIR2ESSync: '2021-03-04T05:06:07' } } } } } };
    }
    if (req.path === '/fhir/Patient/_history') return { body: historyBundle([{ resource: patient('p1', ['A']) }]) };
    return defaultReply(req);
  };

  expect(await sync({})).toEqual([]);

  const read = srv.requests.find(r => r.method === 'GET' && r.path === '/es/patients/_mapping');
  expect(read.headers.authorization).toBe(basic('esuser', 'espass'));
  expect(summary(srv.requests.find(r => r.path === '/fhir/Patient/_history'))).toBe('GET /fhir/Patient/_history?_since=2021-03-04T05%3A06%3A07');
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p1']);
  const [write] = syncTimeWrites();
  expect(write.body).toEqual({ _meta: { owner: 'ops', opencr: { lastFHIR2ESSync: expect.stringMatching(SYNC_TIME) } } });
  expect(write.body._meta.opencr.lastFHIR2ESSync).not.toBe('2021-03-04T05:06:07');
  expect(write.headers.authorization).toBe(basic('esuser', 'espass'));
});

test('indexes the newest version of a patient changed more than once since lastSync', async () => {
  // HAPI lists history newest first
  srv.reply = req => (req.path === '/fhir/Patient/_history'
    ? { body: historyBundle([{ resource: patient('p1', ['Newest']) }, { resource: patient('p1', ['Oldest']) }]) }
    : defaultReply(req));

  await sync({ lastSync: '2021-03-04T05:06:07' });

  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p1']);
  expect(docRequests()[0].body.given).toBe('Newest');
});

test('does not re-index an older version of a patient deleted since lastSync', async () => {
  srv.reply = req => (req.path === '/fhir/Patient/_history'
    ? { body: historyBundle([deletion('p1'), { resource: patient('p1', ['A']) }]) }
    : defaultReply(req));

  await sync({ lastSync: '2021-03-04T05:06:07' });

  expect(docRequests().map(summary)).toEqual(['DELETE /es/patients/_doc/p1']);
});

test('re-reads _history with total as the page size when HAPI returns a short page without a next link', async () => {
  srv.reply = (req) => {
    if (req.path !== '/fhir/Patient/_history') return defaultReply(req);
    return req.url.includes('_count=3')
      ? { body: historyBundle([{ resource: patient('p1', ['A']) }, { resource: patient('p2', ['B']) }, { resource: patient('p3', ['C']) }]) }
      : { body: historyBundle([{ resource: patient('p1', ['A']) }], 3) };
  };

  await sync({ lastSync: '2021-03-04T05:06:07' });

  expect(srv.requests.filter(r => r.path === '/fhir/Patient/_history').map(r => r.url)).toEqual([
    '/fhir/Patient/_history?_since=2021-03-04T05%3A06%3A07',
    '/fhir/Patient/_history?_since=2021-03-04T05%3A06%3A07&_count=3',
  ]);
  expect(docRequests().map(summary)).toEqual(['POST /es/patients/_doc/p1', 'POST /es/patients/_doc/p2', 'POST /es/patients/_doc/p3']);
});

test('a failed re-read of _history indexes nothing and leaves the sync time for the next run to retry', async () => {
  srv.reply = (req) => {
    if (req.path !== '/fhir/Patient/_history') return defaultReply(req);
    return req.url.includes('_count=')
      ? { status: 500, body: { resourceType: 'OperationOutcome', issue: [] } }
      : { body: historyBundle([{ resource: patient('p1', ['A']) }], 3) };
  };
  await sync({ lastSync: '2021-03-04T05:06:07' });
  expect(docRequests()).toHaveLength(0);
  expect(syncTimeWrites()).toEqual([]);
});

test('a failed read of _history indexes nothing and leaves the sync time for the next run to retry', async () => {
  srv.reply = req => (req.path === '/fhir/Patient/_history' ? { status: 503, body: { resourceType: 'OperationOutcome', issue: [] } } : defaultReply(req));
  await sync({ lastSync: '2021-03-04T05:06:07' });
  expect(docRequests()).toHaveLength(0);
  expect(syncTimeWrites()).toEqual([]);
});

describe('without a valid lastSync', () => {
  const searchBundle = (ids, next) => ({
    resourceType: 'Bundle',
    type: 'searchset',
    entry: ids.map(id => ({ resource: patient(id, [id]) })),
    link: next ? [{ relation: 'next', url: next }] : [],
  });
  const esIds = ids => ({ _scroll_id: 'scroll-1', hits: { total: { value: ids.length }, hits: ids.map(_id => ({ _id })) } });
  const fullSyncReply = ({ fhirStatus = {} } = {}) => (req) => {
    if (req.path === '/fhir/Patient' && req.url.includes('page=2')) return { body: searchBundle(['p2']) };
    if (req.path === '/fhir/Patient') return { body: searchBundle(['p1'], `${srv.base}/fhir/Patient?page=2`) };
    if (req.path === '/es/patients/_search') return { body: esIds(['p1', 'p2', 'gone', 'recent']) };
    if (req.method === 'GET' && req.path === '/es/patients/_mapping') return { body: { patients: { mappings: { properties: {} } } } };
    if (req.path === '/es/_search/scroll' && req.method === 'POST') return { body: esIds([]) };
    if (req.path.startsWith('/fhir/Patient/')) {
      const id = req.path.split('/').pop();
      return { status: fhirStatus[id] || 200, body: fhirStatus[id] ? { resourceType: 'OperationOutcome' } : patient(id, ['X']) };
    }
    return defaultReply(req);
  };

  test.each([undefined, 'not a date'])('reads every page of a Patient search when lastSync is %p', async (lastSync) => {
    srv.reply = fullSyncReply();
    await sync({ lastSync });
    expect(srv.requests.filter(r => r.path.startsWith('/fhir/Patient')).slice(0, 2).map(r => r.url)).toEqual([
      '/fhir/Patient?_count=200',
      '/fhir/Patient?page=2',
    ]);
    expect(srv.requests.find(r => r.path === '/fhir/Patient/_history')).toBeUndefined();
    expect(docRequests().filter(r => r.method === 'POST').map(summary)).toEqual(['POST /es/patients/_doc/p1', 'POST /es/patients/_doc/p2']);
  });

  test('stops with true, reading and removing nothing, when the sync time cannot be read from the index', async () => {
    const reply = fullSyncReply({ fhirStatus: { gone: 410 } });
    srv.reply = req => (req.method === 'GET' && req.path === '/es/patients/_mapping' ? { status: 500, body: {} } : reply(req));
    expect(await sync({})).toEqual([true]);
    expect(srv.requests.filter(r => r.path.startsWith('/fhir/Patient'))).toEqual([]);
    expect(docRequests()).toEqual([]);
    expect(syncTimeWrites()).toEqual([]);
  });

  test('rebuilds from a search when the index has no sync time recorded', async () => {
    srv.reply = fullSyncReply();
    await sync({});
    expect(srv.requests.some(r => r.method === 'GET' && r.path === '/es/patients/_mapping')).toBe(true);
    expect(srv.requests.find(r => r.path.startsWith('/fhir/Patient')).url).toBe('/fhir/Patient?_count=200');
  });

  test('removes documents for patients the search did not return once FHIR confirms they are gone', async () => {
    srv.reply = fullSyncReply({ fhirStatus: { gone: 410 } });
    await sync({});

    const idsSearch = srv.requests.find(r => r.path === '/es/patients/_search');
    expect(idsSearch.body).toEqual({ size: 1000, _source: false, query: { match_all: {} } });
    expect(idsSearch.headers.authorization).toBe(basic('esuser', 'espass'));
    // Only the ids the search did not return are checked, and only the gone one is deleted
    expect(srv.requests.filter(r => r.method === 'GET' && /^\/fhir\/Patient\/[^_]/.test(r.path)).map(r => r.path))
      .toEqual(['/fhir/Patient/gone', '/fhir/Patient/recent']);
    expect(docRequests().filter(r => r.method === 'DELETE').map(summary)).toEqual(['DELETE /es/patients/_doc/gone']);
    const clear = srv.requests.find(r => r.method === 'DELETE' && r.path === '/es/_search/scroll');
    expect(clear.body).toEqual({ scroll_id: ['scroll-1'] });
    expect(syncTimeWrites()).toHaveLength(1);
  });

  test('an empty final search page still indexes every patient read', async () => {
    const reply = fullSyncReply();
    srv.reply = req => (req.path === '/fhir/Patient' && req.url.includes('page=2') ? { body: searchBundle([]) } : reply(req));
    await sync({});
    expect(docRequests().filter(r => r.method === 'POST').map(summary)).toEqual(['POST /es/patients/_doc/p1']);
    expect(syncTimeWrites()).toHaveLength(1);
  });

  test('an error on a later search page indexes and removes nothing, and leaves the rebuild for the next run', async () => {
    const reply = fullSyncReply({ fhirStatus: { gone: 410 } });
    srv.reply = req => (req.path === '/fhir/Patient' && req.url.includes('page=2') ? { status: 410, body: { resourceType: 'OperationOutcome', issue: [] } } : reply(req));
    await sync({});
    expect(docRequests()).toHaveLength(0);
    expect(srv.requests.find(r => r.path === '/es/patients/_search')).toBeUndefined();
    expect(syncTimeWrites()).toEqual([]);
  });

  test('a failure listing the ES documents skips the removal and still records the sync time', async () => {
    const reply = fullSyncReply({ fhirStatus: { gone: 410 } });
    srv.reply = req => (req.path === '/es/patients/_search' ? { status: 500, body: {} } : reply(req));
    expect(await sync({})).toEqual([]);
    expect(docRequests().filter(r => r.method === 'DELETE')).toHaveLength(0);
    expect(syncTimeWrites()).toHaveLength(1);
  });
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
