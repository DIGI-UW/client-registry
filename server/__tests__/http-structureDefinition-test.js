// Pins the HTTP contract of lib/tools/structureDefinition.js against a real server.
jest.unmock('axios');
jest.unmock('request');

const http = require('http');
const config = require('../lib/config');
const structureDefinition = require('../lib/tools/structureDefinition');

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

beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.reply = () => ({ status: 200, body: {} });
  config.set('fhirServer:baseURL', `${srv.base}/fhir`);
  config.set('fhirServer:username', 'hapi');
  config.set('fhirServer:password', 'secret');
});

const load = name => new Promise(r => structureDefinition(name, (err, parsed) => r({ err, parsed })));

// No element has a type profile; with profiles the code throws (see report), so that path is not exercised.
const SD = {
  resourceType: 'StructureDefinition',
  id: 'Patient',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  type: 'Patient',
  kind: 'resource',
  snapshot: {
    element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.gender', path: 'Patient.gender', min: 0, max: '1', type: [{ code: 'code' }] },
    ],
  },
};

test('GETs StructureDefinition/name with basic auth and calls back with the parsed definition', async () => {
  srv.reply = () => ({ body: SD });
  const { err, parsed } = await load('Patient');
  expect(srv.requests).toHaveLength(1);
  expect(srv.requests[0].method).toBe('GET');
  expect(srv.requests[0].url).toBe('/fhir/StructureDefinition/Patient');
  expect(srv.requests[0].headers.authorization).toBe(basic('hapi', 'secret'));
  expect(err).toBeNull();
  expect(parsed._type).toBe('Patient');
  expect(parsed._url).toBe(SD.url);
  expect(parsed._properties.map(p => p._name)).toEqual(['gender']);
});

test('a leading slash in the name is dropped from the path', async () => {
  srv.reply = () => ({ body: SD });
  await load('/Patient');
  expect(srv.requests[0].url).toBe('/fhir/StructureDefinition/Patient');
});

test('a response without a snapshot (e.g. 404 OperationOutcome) calls back with true', async () => {
  srv.reply = () => ({ status: 404, body: { resourceType: 'OperationOutcome', issue: [] } });
  const { err } = await load('Missing');
  expect(err).toBe(true);
});

test('a network error calls back with the request error', async () => {
  config.set('fhirServer:baseURL', `${await closedPortUrl()}/fhir`);
  const { err } = await load('Patient');
  expect(err.code).toBe('ECONNREFUSED');
});
