'use strict';
/** Tests the Patient/$match operation in lib/routes/fhir.js. Matching is replaced by a stub returning set results. */
const mockState = { result: null, calls: [] };

jest.mock('../lib/esMatching', () => ({
  performMatch: (args, callback) => {
    mockState.calls.push(args);
    callback(mockState.result);
  },
}));

const supertest = require('supertest');
const express = require('express');
const config = require('../lib/config');
const route = require('../lib/routes/fhir');

const app = express();
app.use(express.json());
app.use('/', route);

const MATCH_GRADE = 'http://hl7.org/fhir/StructureDefinition/match-grade';
const MATCH_SCORE = `${config.get('systems:CRBaseURI')}/StructureDefinition/match-score`;
const SUBMITTED = { resourceType: 'Patient', id: 'self', name: [{ family: 'Doe' }] };

const patient = (id) => ({ resourceType: 'Patient', id });
const hits = (...pairs) => pairs.map(([_id, _score]) => ({ _id, _score }));
const parameters = (...parameter) => ({ resourceType: 'Parameters', parameter });
const match = (body) => supertest(app).post('/Patient/$match').send(body);
const graded = (bundle) => bundle.entry.map((entry) => [
  entry.resource.id,
  entry.search.extension.find((ext) => ext.url === MATCH_GRADE).valueCode,
  entry.search.extension.find((ext) => ext.url === MATCH_SCORE).valueDecimal,
]);

const MATCHING_TOOL = config.get('matching:tool');
afterAll(() => config.set('matching:tool', MATCHING_TOOL));

beforeEach(() => {
  mockState.calls = [];
  config.set('matching:tool', 'elasticsearch');
  mockState.result = {
    error: false,
    FHIRAutoMatched: { entry: [{ resource: patient('a1') }, { resource: patient('a2') }] },
    FHIRConflictsMatches: { entry: [{ resource: patient('c1') }] },
    FHIRPotentialMatches: { entry: [{ resource: patient('p1') }, { resource: patient('p2') }] },
    ESMatches: [
      { autoMatchResults: hits(['a1', 3], ['a2', 4]), conflictsMatchResults: hits(['c1', 3.5]), potentialMatchResults: hits(['p1', 2]) },
      { autoMatchResults: hits(['a1', 5]), conflictsMatchResults: [], potentialMatchResults: hits(['p2', 2.5]) },
    ],
  };
});

test('returns auto, conflict and potential matches as certain, probable and possible, each by score', async () => {
  const res = await match(parameters({ name: 'resource', resource: SUBMITTED }));

  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ resourceType: 'Bundle', type: 'searchset', total: 5 });
  // a1 matched two rules; its highest score counts
  expect(graded(res.body)).toEqual([
    ['a1', 'certain', 5], ['a2', 'certain', 4],
    ['c1', 'probable', 3.5],
    ['p2', 'possible', 2.5], ['p1', 'possible', 2],
  ]);
  expect(res.body.entry[0]).toMatchObject({ fullUrl: 'Patient/a1', search: { mode: 'match' } });
});

test('does not match the submitted patient against its own stored record', async () => {
  await match(parameters({ name: 'resource', resource: SUBMITTED }));
  expect(mockState.calls).toEqual([{ sourceResource: SUBMITTED, ignoreList: ['self'] }]);
});

test('onlyCertainMatches returns only the certain matches', async () => {
  const res = await match(parameters({ name: 'resource', resource: SUBMITTED }, { name: 'onlyCertainMatches', valueBoolean: true }));
  expect(graded(res.body).map(([id]) => id)).toEqual(['a1', 'a2']);
  expect(res.body.total).toBe(2);
});

test('count limits the number of matches returned, most likely first', async () => {
  const res = await match(parameters({ name: 'resource', resource: SUBMITTED }, { name: 'count', valueInteger: 3 }));
  expect(graded(res.body).map(([id]) => id)).toEqual(['a1', 'a2', 'c1']);
  expect(res.body.total).toBe(3);
});

test.each([
  ['no resource parameter', parameters({ name: 'count', valueInteger: 1 })],
  ['a resource that is not a Patient', parameters({ name: 'resource', resource: { resourceType: 'Observation' } })],
  ['a bare Patient rather than Parameters', SUBMITTED],
])('rejects %s with a 400 OperationOutcome', async (label, body) => {
  const res = await match(body);
  expect(res.status).toBe(400);
  expect(res.body.resourceType).toBe('OperationOutcome');
  expect(mockState.calls).toEqual([]);
});

test('a matching error is a 500 OperationOutcome', async () => {
  mockState.result = { ...mockState.result, error: new Error('ES is down') };
  const res = await match(parameters({ name: 'resource', resource: SUBMITTED }));
  expect(res.status).toBe(500);
  expect(res.body.resourceType).toBe('OperationOutcome');
});

test('is not supported with the mediator matching tool', async () => {
  config.set('matching:tool', 'mediator');
  const res = await match(parameters({ name: 'resource', resource: SUBMITTED }));
  expect(res.status).toBe(501);
  expect(res.body.resourceType).toBe('OperationOutcome');
});
