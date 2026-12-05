/**
 * Tests the flag reasons reported by `GET /get-match-issues` and `GET /potential-matches/:id`, with only HTTP and the
 * search engine stubbed.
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
const FLAG_REASON = config.get('systems:matchFlagReason:uri') || 'http://clientregistry.org/matchFlagReason';
const MATCH_ISSUES = 'http://openclientregistry.org/fhir/matchIssues';
const CLIENT_ID = 'http://openclientregistry.org/fhir/clientid';

const RULES = [{
  matchingType: 'deterministic',
  fields: { family: { algorithm: 'jaro-winkler-similarity', threshold: 1, fhirpath: "name.where(use='official').family",
    espath: 'family', null_handling: 'conservative', null_handling_both: 'conservative' } },
  autoMatchThreshold: 2,
}];

const flagReason = (reason, record, date) => ({
  url: FLAG_REASON,
  extension: [
    { url: 'reason', valueCode: reason },
    { url: 'record', valueReference: { reference: `Patient/${record}` } },
    { url: 'from', valueReference: { reference: 'Patient/G1' } },
    { url: 'to', valueReference: { reference: 'Patient/G2' } },
    { url: 'date', valueDateTime: date },
  ],
});
const pat = (id, golden, extension = []) => ({
  resourceType: 'Patient', id,
  meta: { tag: [{ system: CLIENT_ID, code: 'openmrs' }, { system: MATCH_ISSUES, code: 'conflictMatches', display: 'Conflict On Match' }] },
  identifier: [{ system: 'http://clientregistry.org/openmrs', value: `src-${id}` }],
  name: [{ use: 'official', family: `F${id}`, given: [`G${id}`] }],
  link: [{ other: { reference: `Patient/${golden}` }, type: 'refer' }],
  extension,
});
const goldenRes = (id, members) => ({ resourceType: 'Patient', id, link: members.map((m) => ({ other: { reference: `Patient/${m}` }, type: 'seealso' })) });
const search = (q, entries) => request.__setFhirResults(`${FHIR}/Patient?${q}`, null, JSON.stringify({ resourceType: 'Bundle', entry: entries }));

const app = express();
app.use(express.json());
app.use('/', route);

beforeEach(() => {
  config.set('rules', RULES);
  config.set('matching:resolvePotentialOfPotentials', false);
});

test('the match issues list names the newest reason a record was flagged for', async () => {
  const flagged = pat('A', 'G1', [
    flagReason('golden-record-member-moved', 'B', '2026-12-01T10:00:00+00:00'),
    flagReason('golden-record-move-tie', 'B', '2026-12-02T10:00:00+00:00'),
  ]);
  const plain = pat('C', 'G3');
  search(`_tag=${MATCH_ISSUES}|potentialMatches,${MATCH_ISSUES}|conflictMatches`, [{ resource: flagged }, { resource: plain }]);

  const res = await supertest(app).get('/get-match-issues');
  expect(res.statusCode).toBe(200);
  expect(res.body.map((row) => [row.id, row.flagReason])).toEqual([['A', 'golden-record-move-tie'], ['C', undefined]]);
});

test('the resolve page gets each reason, newest first, with the record it names described by source', async () => {
  // X is on the page as A's match; Z isn't, so it's looked up
  const A = pat('A', 'G1', [
    flagReason('golden-record-member-moved', 'X', '2026-12-01T10:00:00+00:00'),
    flagReason('broken-match-prevents-merge', 'Z', '2026-12-02T10:00:00+00:00'),
  ]);
  const X = pat('X', 'G2');
  const Z = pat('Z', 'G2');
  request.__setFhirResults(`${FHIR}/Patient/A`, null, JSON.stringify(A));
  axios.__setFhirResults(ES, buildQuery(A, RULES[0]), { hits: { total: { value: 1 }, hits: [{ _id: 'X', _score: 3 }] } });
  axios.__setFhirResults(ES, buildQuery(X, RULES[0]), { hits: { total: { value: 0 }, hits: [] } });
  search('_id=X&_include=Patient:link', [
    { resource: X, search: { mode: 'match' } }, { resource: goldenRes('G2', ['X', 'Z']), search: { mode: 'include' } },
  ]);
  search('_id=Z', [{ resource: Z, search: { mode: 'match' } }]);

  const res = await supertest(app).get('/potential-matches/A');
  expect(res.statusCode).toBe(200);
  const opened = res.body.find((row) => row.id === 'A');
  expect(opened.flagReasons).toEqual([
    { reason: 'broken-match-prevents-merge', record: { id: 'Z', source: 'OpenMRS', source_id: 'src-Z' }, from: 'G1', to: 'G2', date: '2026-12-02T10:00:00+00:00' },
    { reason: 'golden-record-member-moved', record: { id: 'X', source: 'OpenMRS', source_id: 'src-X' }, from: 'G1', to: 'G2', date: '2026-12-01T10:00:00+00:00' },
  ]);
  expect(res.body.find((row) => row.id === 'X').flagReasons).toEqual([]);
});

describe('a record named by a flag reason that is not on the resolve page', () => {
  /** Opens A, which has `extension` and no matches. */
  const openAlone = (extension) => {
    const A = pat('A', 'G1', extension);
    request.__setFhirResults(`${FHIR}/Patient/A`, null, JSON.stringify(A));
    axios.__setFhirResults(ES, buildQuery(A, RULES[0]), { hits: { total: { value: 0 }, hits: [] } });
  };

  test('is still reported, by id, when it cannot be looked up', async () => {
    openAlone([flagReason('golden-record-member-moved', 'Z', '2026-12-01T10:00:00+00:00')]);
    request.__setFhirError(`${FHIR}/Patient?_id=Z`, null, 500, 'unavailable');

    const res = await supertest(app).get('/potential-matches/A');
    expect(res.statusCode).toBe(200);
    expect(res.body[0].flagReasons[0].record).toEqual({ id: 'Z' });
  });

  test('is described for every reason that names it', async () => {
    // a split has no golden record it moved to
    const split = flagReason('golden-record-member-split', 'V', '2026-12-02T10:00:00+00:00');
    split.extension = split.extension.filter((sub) => sub.url !== 'to');
    openAlone([flagReason('golden-record-member-moved', 'V', '2026-12-01T10:00:00+00:00'), split]);
    search('_id=V', [{ resource: pat('V', 'G2'), search: { mode: 'match' } }]);

    const res = await supertest(app).get('/potential-matches/A');
    expect(res.statusCode).toBe(200);
    expect(res.body[0].flagReasons.map((reason) => [reason.reason, reason.record.source_id, reason.to])).toEqual([
      ['golden-record-member-split', 'src-V', undefined],
      ['golden-record-member-moved', 'src-V', 'G2'],
    ]);
  });
});

test('with resolvePotentialOfPotentials, reasons on a match\'s matches are described too', async () => {
  config.set('matching:resolvePotentialOfPotentials', true);
  // A matches X, X matches Y; A's reason names Y (on the page) and X's names W (not on it)
  const A = pat('A', 'G1', [flagReason('golden-record-member-moved', 'Y', '2026-12-01T10:00:00+00:00')]);
  const X = pat('X', 'G2', [flagReason('golden-record-move-tie', 'W', '2026-12-01T10:00:00+00:00')]);
  const Y = pat('Y', 'G3');
  request.__setFhirResults(`${FHIR}/Patient/A`, null, JSON.stringify(A));
  axios.__setFhirResults(ES, buildQuery(A, RULES[0]), { hits: { total: { value: 1 }, hits: [{ _id: 'X', _score: 3 }] } });
  axios.__setFhirResults(ES, buildQuery(X, RULES[0]), { hits: { total: { value: 1 }, hits: [{ _id: 'Y', _score: 3 }] } });
  axios.__setFhirResults(ES, buildQuery(Y, RULES[0]), { hits: { total: { value: 0 }, hits: [] } });
  search('_id=X&_include=Patient:link', [{ resource: X, search: { mode: 'match' } }, { resource: goldenRes('G2', ['X']), search: { mode: 'include' } }]);
  search('_id=Y&_include=Patient:link', [{ resource: Y, search: { mode: 'match' } }, { resource: goldenRes('G3', ['Y']), search: { mode: 'include' } }]);
  search('_id=W', [{ resource: pat('W', 'G9'), search: { mode: 'match' } }]);

  const res = await supertest(app).get('/potential-matches/A');
  expect(res.statusCode).toBe(200);
  const recordOf = (id) => res.body.find((row) => row.id === id).flagReasons[0].record;
  expect(recordOf('A')).toEqual({ id: 'Y', source: 'OpenMRS', source_id: 'src-Y' });
  expect(recordOf('X')).toEqual({ id: 'W', source: 'OpenMRS', source_id: 'src-W' });
});
