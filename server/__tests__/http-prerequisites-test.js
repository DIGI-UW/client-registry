// Pins the HTTP contract of lib/prerequisites.js (loading FHIR resources and ES setup) against a real server.
jest.unmock('axios');

const http = require('http');
const fs = require('fs');
const sharedAxios = require('axios');
let config;
let prerequisites;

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

const RESOURCES = `${__dirname}/../../resources`;
const RESOURCE_FILES = ['StructureDefinition', 'SearchParameter', 'Relationships', 'ResourcesData']
  .reduce((n, folder) => n + fs.readdirSync(`${RESOURCES}/${folder}`).length, 0);
const PLUGINS = 'node1 analysis-phonetic 7.10.2\nnode1 string-similarity-scoring 1.0\n';

const srv = fakeServer();

beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  // A fresh module each test, since it remembers the FHIR servers it has seen installed
  jest.isolateModules(() => {
    // One axios across the fresh copies, as each copy adds its own listeners to the reused sockets
    jest.doMock('axios', () => sharedAxios);
    config = require('../lib/config');
    prerequisites = require('../lib/prerequisites');
  });
  srv.requests.length = 0;
  srv.reply = defaultReply;
  config.set('fhirServer:baseURL', `${srv.base}/fhir`);
  config.set('fhirServer:username', 'hapi');
  config.set('fhirServer:password', 'secret');
  config.set('elastic:server', `${srv.base}/es`);
  config.set('elastic:username', 'esuser');
  config.set('elastic:password', 'espass');
  config.set('app:installed', false);
  config.set('structureDefinition:autoModifyRelationshipBasedOnDecisionRules', false);
});
afterEach(() => jest.restoreAllMocks());

const MARKER = '/fhir/Basic/opencr-installed';

function defaultReply(req) {
  if (req.path === '/es/_cat/plugins') return { body: PLUGINS };
  if (req.method === 'GET' && req.path === MARKER) return { status: 404, body: { resourceType: 'OperationOutcome' } };
  if (req.path.startsWith('/fhir/')) return { status: 201, headers: { 'Content-Location': `${req.path}/_history/1` }, body: req.body };
  return { body: { acknowledged: true } };
}

const init = () => new Promise(r => prerequisites.init(r));
const fhirRequests = () => srv.requests.filter(r => r.path.startsWith('/fhir'));
const isResourceUpload = req => req.path.startsWith('/fhir/') && req.path !== MARKER;
const resourceUploads = () => srv.requests.filter(isResourceUpload);
const markerRequests = () => fhirRequests().filter(r => r.path === MARKER).map(r => r.method);
const esRequests = () => srv.requests.filter(r => r.path.startsWith('/es'));

test('PUTs every bundled resource to Type/id, sets up ES, and marks the app installed', async () => {
  expect(await init()).toBe(false);

  const fhir = resourceUploads();
  expect(fhir).toHaveLength(RESOURCE_FILES);
  for (const req of fhir) {
    expect(req.method).toBe('PUT');
    expect(req.url).toBe(`/fhir/${req.body.resourceType}/${req.body.id}`);
    expect(req.headers['content-type']).toMatch(/^application\/json/);
    expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
  }
  expect(fhir.map(r => r.url)).toContain('/fhir/SearchParameter/ocr-person-username');
  // XML resources are converted to JSON before upload
  expect(fhir.map(r => r.url)).toContain('/fhir/StructureDefinition/Patient');

  const es = esRequests();
  expect(es.map(r => `${r.method} ${r.url}`).sort()).toEqual(['GET /es/_cat/plugins', 'POST /es/_scripts/jaro-winkler']);
  for (const req of es) expect(req.headers.authorization).toBe(basic('esuser', 'espass'));
  const script = es.find(r => r.method === 'POST');
  expect(script.headers['content-type']).toMatch(/^application\/json/);
  expect(script.body.script.lang).toBe('painless');
  expect(script.body.script.source).toMatch(/doc\[params\.field\+"\.jaro"\]/);

  expect(markerRequests()).toEqual(['GET', 'PUT']);
  const marker = fhirRequests().filter(r => r.path === MARKER);
  expect(marker[0]).toBe(fhirRequests()[0]);
  expect(marker[1]).toBe(fhirRequests()[fhirRequests().length - 1]);
  expect(marker[1].body).toEqual({ resourceType: 'Basic', id: 'opencr-installed', code: { text: 'OpenCR default resources loaded' } });
  for (const req of marker) expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
  expect(config.get('app:installed')).toBe(false);
});

test('when FHIR has the install marker, no FHIR resources are loaded but ES is still set up', async () => {
  srv.reply = req => (req.path === MARKER ? { body: { resourceType: 'Basic', id: 'opencr-installed' } } : defaultReply(req));
  expect(await init()).toBe(false);
  expect(markerRequests()).toEqual(['GET']);
  expect(resourceUploads()).toHaveLength(0);
  expect(esRequests()).toHaveLength(2);
});

test('a deleted install marker loads the resources again', async () => {
  srv.reply = req => (req.method === 'GET' && req.path === MARKER ? { status: 410, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await init()).toBe(false);
  expect(resourceUploads()).toHaveLength(RESOURCE_FILES);
  expect(markerRequests()).toEqual(['GET', 'PUT']);
});

test('a 409 for the install marker, written by another instance at the same moment, is not an error', async () => {
  srv.reply = req => (req.method === 'PUT' && req.path === MARKER ? { status: 409, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await init()).toBe(false);
  expect(markerRequests()).toEqual(['GET', 'PUT']);
});

test('a failed write of the install marker reports an error', async () => {
  srv.reply = req => (req.method === 'PUT' && req.path === MARKER ? { status: 500, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await init()).toBe(true);
  expect(resourceUploads()).toHaveLength(RESOURCE_FILES);
  expect(markerRequests()).toEqual(['GET', 'PUT']);
});

test('when the install marker cannot be read, nothing is loaded or marked and an error is reported', async () => {
  srv.reply = req => (req.path === MARKER ? { status: 500, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await init()).toBe(true);
  expect(markerRequests()).toEqual(['GET']);
  expect(resourceUploads()).toHaveLength(0);
  expect(esRequests()).toHaveLength(2);
});

test('transaction bundles are POSTed to Bundle/id', async () => {
  const bundle = { resourceType: 'Bundle', id: 'b1', type: 'transaction', entry: [] };
  const realReaddir = fs.readdirSync;
  const realReadFile = fs.readFile;
  jest.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
    const files = realReaddir(dir, ...rest);
    return String(dir).endsWith('ResourcesData') ? files.concat('zz-bundle.json') : files;
  });
  jest.spyOn(fs, 'readFile').mockImplementation((file, ...rest) => {
    if (String(file).endsWith('zz-bundle.json')) return rest[rest.length - 1](null, Buffer.from(JSON.stringify(bundle)));
    return realReadFile(file, ...rest);
  });
  srv.reply = req => (req.path === '/fhir/Bundle/b1' ? { status: 200, body: { resourceType: 'Bundle', type: 'transaction-response' } } : defaultReply(req));

  expect(await init()).toBe(false);
  const post = fhirRequests().filter(r => r.method === 'POST');
  expect(post).toHaveLength(1);
  // Suspected bug: FHIR expects transactions at the base URL, not Bundle/id
  expect(post[0].url).toBe('/fhir/Bundle/b1');
  expect(post[0].body).toEqual(bundle);
  expect(post[0].headers['content-type']).toMatch(/^application\/json/);
});

test('when already installed, no FHIR resources are loaded but ES is still set up', async () => {
  config.set('app:installed', true);
  expect(await init()).toBe(false);
  expect(fhirRequests()).toHaveLength(0);
  expect(esRequests()).toHaveLength(2);
});

test('a non-2xx/3xx resource upload reports an error, still loads the rest, and leaves the marker unwritten for a retry', async () => {
  let first = true;
  srv.reply = (req) => {
    if (isResourceUpload(req) && first) {
      first = false;
      return { status: 500, body: { resourceType: 'OperationOutcome' } };
    }
    return defaultReply(req);
  };
  expect(await init()).toBe(true);
  expect(resourceUploads()).toHaveLength(RESOURCE_FILES);
  expect(markerRequests()).toEqual(['GET']);
});

test.each([
  ['written', 404],
  ['read', 200],
])('a second init, as on a mediator config event, does not read the marker again once it was %s', async (how, status) => {
  const body = { resourceType: status === 404 ? 'OperationOutcome' : 'Basic' };
  srv.reply = req => (req.method === 'GET' && req.path === MARKER ? { status, body } : defaultReply(req));
  expect(await init()).toBe(false);
  srv.requests.length = 0;
  srv.reply = req => (req.path === MARKER ? { status: 500, body: { resourceType: 'OperationOutcome' } } : defaultReply(req));
  expect(await init()).toBe(false);
  expect(fhirRequests()).toEqual([]);
});

test('an init against another FHIR server, as after a mediator config change, reads the marker there', async () => {
  expect(await init()).toBe(false);
  srv.requests.length = 0;
  config.set('fhirServer:baseURL', `${srv.base}/fhir2`);
  await init();
  expect(srv.requests.filter(r => r.method === 'GET').map(r => r.path)).toContain('/fhir2/Basic/opencr-installed');
});

test('a 404 that is not a FHIR OperationOutcome, as from a wrong base path, loads nothing and reports an error', async () => {
  srv.reply = req => (req.path === MARKER ? { status: 404, body: '<html>Not Found</html>' } : defaultReply(req));
  expect(await init()).toBe(true);
  expect(resourceUploads()).toEqual([]);
  expect(markerRequests()).toEqual(['GET']);
});

test('a 200 that is not the marker, as from a login page or an app fallback, loads nothing and reports an error', async () => {
  srv.reply = req => (req.path === MARKER ? { body: '<html>Sign in</html>' } : defaultReply(req));
  expect(await init()).toBe(true);
  expect(resourceUploads()).toEqual([]);
  expect(markerRequests()).toEqual(['GET']);
});

test('a 3xx resource upload counts as success', async () => {
  srv.reply = req => (isResourceUpload(req) ? { status: 304, body: '' } : defaultReply(req));
  expect(await init()).toBe(false);
});

test.each([
  ['phonetic plugin missing', 'node1 string-similarity-scoring 1.0\n', true],
  ['similarity plugin missing', 'node1 analysis-phonetic 7.10.2\n', true],
  ['record-linkage accepted in place of string-similarity-scoring', 'node1 analysis-phonetic\nnode1 record-linkage\n', false],
  ['opencr-matching accepted in place of string-similarity-scoring', 'node1 analysis-phonetic\nnode1 opencr-matching 1.0.0\n', false],
  ['empty plugin list', '', true],
])('%s', async (name, plugins, expected) => {
  config.set('app:installed', true);
  srv.reply = req => (req.path === '/es/_cat/plugins' ? { body: plugins } : defaultReply(req));
  expect(await init()).toBe(expected);
});

// Suspected bug: loadESScripts only checks for transport errors, so an ES rejection of the script is ignored.
test('a non-2xx response to the jaro-winkler script is not reported as an error', async () => {
  config.set('app:installed', true);
  srv.reply = req => (req.path === '/es/_scripts/jaro-winkler' ? { status: 400, body: { error: 'bad script' } } : defaultReply(req));
  expect(await init()).toBe(false);
});

test('an unreachable ES reports an error', async () => {
  config.set('app:installed', true);
  config.set('elastic:server', await closedPortUrl());
  expect(await init()).toBe(true);
});
