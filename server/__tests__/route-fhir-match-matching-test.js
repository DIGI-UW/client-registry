'use strict';
/**
 * Tests Patient/$match in lib/routes/fhir.js against the real performMatch, with Elasticsearch and FHIR replaced by a
 * fake HTTP server, for the cases that depend on what performMatch returns.
 */
jest.unmock('axios');
const http = require('http');
const supertest = require('supertest');
const express = require('express');
const config = require('../lib/config');
const route = require('../lib/routes/fhir');

const srv = { reply: () => ({ body: {} }) };
srv.server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const { status = 200, body = {} } = srv.reply({ url: req.url, path: req.url.split('?')[0] });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
});

const app = express();
app.use(express.json());
app.use('/', route);

const MATCH_GRADE = 'http://hl7.org/fhir/StructureDefinition/match-grade';
const FIELDS = { given: { algorithm: 'jaro-winkler-similarity', threshold: 0.9, fhirpath: "name.where(use='official').given", espath: 'given' } };
// Two rules over the same field, so a hit can auto match under the first and only potentially match under the second
const RULES = [
  { matchingType: 'deterministic', fields: FIELDS, potentialMatchThreshold: 1, autoMatchThreshold: 2 },
  { matchingType: 'deterministic', fields: FIELDS, potentialMatchThreshold: 1, autoMatchThreshold: 5 },
];
const SOURCE = { resourceType: 'Patient', name: [{ use: 'official', given: ['John'] }] };
const linked = (id, goldenId) => ({ resourceType: 'Patient', id, link: [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }] });
const searchset = (...patients) => ({ resourceType: 'Bundle', type: 'searchset', entry: patients.map((resource) => ({ resource, search: { mode: 'match' } })) });
const esHits = (...hits) => ({ hits: { total: { value: hits.length }, hits: hits.map(([_id, _score]) => ({ _id, _score })) } });
const match = () => supertest(app).post('/Patient/$match').timeout(3000)
  .send({ resourceType: 'Parameters', parameter: [{ name: 'resource', resource: SOURCE }] });
const graded = (bundle) => bundle.entry.map((entry) => [entry.resource.id, entry.search.extension.find((ext) => ext.url === MATCH_GRADE).valueCode]);

const ORIGINAL = ['matching:tool', 'fhirServer:baseURL', 'elastic:server', 'elastic:index', 'rules'].map((key) => [key, config.get(key)]);
beforeAll(() => new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve)));
afterAll(() => {
  for (const [key, value] of ORIGINAL) {
    config.set(key, value);
  }
  return new Promise((resolve) => { srv.server.closeAllConnections(); srv.server.close(resolve); });
});
beforeEach(() => {
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  config.set('matching:tool', 'elasticsearch');
  config.set('fhirServer:baseURL', `${base}/fhir`);
  config.set('elastic:server', `${base}/es`);
  config.set('elastic:index', 'patients');
  config.set('rules', RULES);
});

const reply = (hits, patients) => (req) => {
  if (req.path === '/es/patients/_search') return { body: esHits(...hits) };
  if (req.path === '/fhir/Patient') return { body: searchset(...patients) };
  return { body: {} };
};

test('returns a record that is an auto match under one rule and a potential match under another once', async () => {
  srv.reply = reply([['x', 3]], [linked('x', 'g')]);
  const res = await match();
  expect(graded(res.body)).toEqual([['x', 'certain']]);
  expect(res.body.total).toBe(1);
});

test('returns a conflict that is also a potential match under another rule once, with its stronger grade', async () => {
  srv.reply = reply([['a', 3.5], ['y', 3]], [linked('a', 'g1'), linked('y', 'g2')]);
  const res = await match();
  expect(graded(res.body)).toEqual([['a', 'certain'], ['y', 'probable']]);
  expect(res.body.total).toBe(2);
});

test('a search engine failure is a 500 OperationOutcome, not an empty searchset', async () => {
  srv.reply = (req) => (req.path === '/es/patients/_search' ? { status: 500, body: { error: 'search_phase_execution_exception' } } : { body: {} });
  const res = await match();
  expect(res.status).toBe(500);
  expect(res.body.resourceType).toBe('OperationOutcome');
});

test('a rule matching cannot run is a 500 OperationOutcome', async () => {
  config.set('rules', [{ ...RULES[0], matchingType: 'unknown' }]);
  const res = await match();
  expect(res.status).toBe(500);
  expect(res.body.resourceType).toBe('OperationOutcome');
});
