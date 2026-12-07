/**
 * Tests the match types `GET /potential-matches/:id` reports, with real matching and only HTTP and the search
 * engine stubbed.
 */
jest.mock('../lib/modules/httpRequest');
jest.mock('axios');
const URI = require('urijs');
const express = require('express');
const supertest = require('supertest');
const request = require('../lib/modules/httpRequest');
const axios = require('axios');
const config = require('../lib/config');
const { buildQuery } = require('../lib/esMatching');
const route = require('../lib/routes/match');

const FHIR = URI(config.get('fhirServer:baseURL')).toString();
const ES = URI(config.get('elastic:server')).segment(config.get('elastic:index')).segment('_search')
  .addQuery('scroll', '1m').addQuery('size', 1000).toString();

const field = (espath, fhirpath) => ({ algorithm: 'jaro-winkler-similarity', threshold: 1, fhirpath, espath,
  null_handling: 'conservative', null_handling_both: 'conservative' });
// rule 0 auto-matches at 2; rule 1 auto-matches at 5
const RULES = [
  { matchingType: 'deterministic', fields: { family: field('family', "name.where(use='official').family") }, autoMatchThreshold: 2 },
  { matchingType: 'deterministic', fields: { given: field('given', "name.where(use='official').given") }, potentialMatchThreshold: 1, autoMatchThreshold: 5 },
];

const pat = (id, golden) => ({
  resourceType: 'Patient', id,
  identifier: [{ system: 'http://clientregistry.org/openmrs', value: `src-${id}` }],
  name: [{ use: 'official', family: `F${id}`, given: [`G${id}`] }],
  link: [{ other: { reference: `Patient/${golden}` }, type: 'refer' }],
});
const goldenRes = (id, members) => ({ resourceType: 'Patient', id, link: members.map((m) => ({ other: { reference: `Patient/${m}` }, type: 'seealso' })) });
const hits = (rule, src, list) => axios.__setFhirResults(ES, buildQuery(src, rule), {
  hits: { total: { value: list.length }, hits: list.map(([id, s]) => ({ _id: id, _score: s })) },
});
const search = (q, entries) => request.__setFhirResults(`${FHIR}/Patient?${q}`, null, JSON.stringify({ resourceType: 'Bundle', entry: entries }));

const app = express();
app.use(express.json());
app.use('/', route);

test('a record that is a conflict match by one rule and a potential match by a later rule is reported as a conflict', async () => {
  config.set('rules', RULES);
  config.set('matching:resolvePotentialOfPotentials', false);
  const A = pat('A', 'G1');
  const X = pat('X', 'G1'); // on A's CR ID
  const Y = pat('Y', 'G2'); // A's best auto match, on another CR ID
  request.__setFhirResults(`${FHIR}/Patient/A`, null, JSON.stringify(A));
  // rule 0: Y and X both auto (Y higher); rule 1: X is a potential match
  hits(RULES[0], A, [['Y', 3], ['X', 2]]);
  hits(RULES[1], A, [['X', 2]]);
  search('_id=Y,X&_include=Patient:link', [
    { resource: Y, search: { mode: 'match' } }, { resource: X, search: { mode: 'match' } },
    { resource: goldenRes('G2', ['Y']), search: { mode: 'include' } }, { resource: goldenRes('G1', ['A', 'X']), search: { mode: 'include' } },
  ]);
  search('_id=X', [{ resource: X, search: { mode: 'match' } }]);
  for (const child of [X, Y]) { hits(RULES[0], child, []); hits(RULES[1], child, []); }

  const res = await supertest(app).get('/potential-matches/A');
  expect(res.statusCode).toBe(200);
  const opened = res.body.find((r) => r.id === 'A');
  // performMatch made X a conflict: it is in FHIRConflictsMatches
  expect(opened.matchTypes['src-Y']).toBe('auto');
  expect(opened.matchTypes['src-X']).toBe('conflict');
});
