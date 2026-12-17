'use strict';
/**
 * Tests how the resolve and break-match routes record human decisions. FHIR is replaced by an in-memory store and
 * matching finds nothing, so only the decisions made in the request change the records. Like HAPI, the store keeps a
 * resource's existing tags on PUT, and only `$meta-delete`, which completes asynchronously, removes them.
 */
const mockStore = {};
// queries to fail, ids whose save fails (rejecting the whole bundle if it's a transaction), and tag codes whose
// $meta-delete fails
const mockFailures = { queries: [], saveIds: [], metaDeleteCodes: [] };
const mockClone = (value) => JSON.parse(JSON.stringify(value));
let mockGoldenCounter = 0;

jest.mock('../lib/fhir', () => () => ({
  getResource({ query, id }, callback) {
    if (id) {
      return mockStore[id] ? callback(mockClone(mockStore[id]), 200) : callback({}, 404);
    }
    if (mockFailures.queries.includes(query)) {
      return callback({}, 503);
    }
    const entry = [];
    for (const requested of query.replace('_id=', '').split(',')) {
      const key = requested.replace('Patient/', '');
      if (mockStore[key] && !entry.find((existing) => existing.resource.id === key)) {
        entry.push({ resource: mockClone(mockStore[key]) });
      }
    }
    return callback({ resourceType: 'Bundle', entry }, 200);
  },
  saveResource({ resourceData }, callback) {
    const failing = resourceData.entry.some((entry) => mockFailures.saveIds.includes(entry.resource.id));
    if (failing && resourceData.type === 'transaction') {
      return callback(true);
    }
    for (const entry of resourceData.entry) {
      if (mockFailures.saveIds.includes(entry.resource.id)) {
        continue;
      }
      const incoming = mockClone(entry.resource);
      const storedTags = (mockStore[incoming.id] && mockStore[incoming.id].meta && mockStore[incoming.id].meta.tag) || [];
      incoming.meta = incoming.meta || {};
      incoming.meta.tag = incoming.meta.tag || [];
      for (const tag of storedTags) {
        if (!incoming.meta.tag.find((existing) => existing.system === tag.system && existing.code === tag.code)) {
          incoming.meta.tag.push(tag);
        }
      }
      mockStore[incoming.id] = incoming;
    }
    callback(null);
  },
  '$meta-delete'({ resourceParameters, resourceID }) {
    const tag = resourceParameters.parameter[0].valueMeta.tag;
    if (mockFailures.metaDeleteCodes.includes(tag.code)) {
      return Promise.reject(Object.assign(new Error(`$meta-delete on Patient/${resourceID} returned 503`), { statusCode: 503 }));
    }
    return new Promise((resolve) => setTimeout(() => {
      const resource = mockStore[resourceID];
      if (resource && resource.meta && resource.meta.tag) {
        resource.meta.tag = resource.meta.tag.filter((existing) => !(existing.system === tag.system && existing.code === tag.code));
      }
      resolve();
    }, 20));
  },
  createGoldenRecord() {
    mockGoldenCounter++;
    return { id: `newgolden${mockGoldenCounter}`, resourceType: 'Patient', meta: { tag: [{ code: 'goldenRecord' }] } };
  },
}));
const mockMatches = { auto: () => [], potential: [], conflicts: [], esMatches: [], error: false };
const mockEntries = (matches, args) => (typeof matches === 'function' ? matches(args) : matches)
  .map((resource) => ({ resource: mockClone(resource) }));
jest.mock('../lib/esMatching', () => ({
  performMatch(args, callback) {
    callback({
      error: mockMatches.error,
      ESMatches: mockMatches.esMatches,
      FHIRAutoMatched: { entry: mockEntries(mockMatches.auto, args) },
      FHIRPotentialMatches: { entry: mockEntries(mockMatches.potential, args) },
      FHIRConflictsMatches: { entry: mockEntries(mockMatches.conflicts, args) },
    });
  },
}));

const supertest = require('supertest');
const express = require('express');
const route = require('../lib/routes/match');

const app = express();
app.use(express.json());
app.use('/', route);

const CONFIRMED = 'http://clientregistry.org/confirmedMatch';
const BROKEN = 'http://clientregistry.org/brokenMatch';
const FLAG = 'http://clientregistry.org/matchFlagReason';
const CONFLICT = { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' };
const confirmation = (reference) => ({ url: CONFIRMED, valueReference: { reference } });
const patient = (id, goldenId, extension = []) => ({
  resourceType: 'Patient',
  id,
  link: [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }],
  extension,
});
const golden = (id, members) => ({
  resourceType: 'Patient',
  id,
  meta: { tag: [{ code: 'goldenRecord' }] },
  link: members.map((member) => ({ other: { reference: `Patient/${member}` }, type: 'seealso' })),
});
const confirmed = (id) => (mockStore[id].extension || [])
  .filter((ext) => ext.url === CONFIRMED)
  .map((ext) => ext.valueReference.reference)
  .sort();
const goldenOf = (id) => mockStore[id].link[0].other.reference;
const resolve = (body) => supertest(app).post('/resolve-match-issue').send(body);

beforeEach(() => {
  mockFailures.queries = [];
  mockFailures.saveIds = [];
  mockFailures.metaDeleteCodes = [];
  mockMatches.auto = () => [];
  mockMatches.potential = [];
  mockMatches.conflicts = [];
  mockMatches.error = false;
  for (const key of Object.keys(mockStore)) {
    delete mockStore[key];
  }
});

describe('resolve-match-issue', () => {
  test('confirms records the reviewer moves onto the same golden record', async () => {
    mockStore.A = patient('A', 'G2');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect(goldenOf('A')).toBe('Patient/G1');
    expect(confirmed('A')).toEqual(['Patient/B']);
    expect(confirmed('B')).toEqual(['Patient/A']);
  });

  test('puts records moved to the same new CR ID on one new golden record and confirms them', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.C = patient('C', 'G1');
    mockStore.D = patient('D', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B', 'C', 'D']);
    const res = await resolve({
      resolvingFrom: 'C', removeFlag: false, flagType: 'conflictMatches',
      resolves: [
        { id: 'A', uid: 'New CR ID 1', ouid: 'G1' },
        { id: 'B', uid: 'New CR ID 1', ouid: 'G1' },
        { id: 'D', uid: 'New CR ID 2', ouid: 'G1' },
        { id: 'C', uid: 'G1', ouid: 'G1' },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(goldenOf('A')).toBe(goldenOf('B'));
    expect(goldenOf('D')).not.toBe(goldenOf('A'));
    expect(goldenOf('D')).not.toBe('Patient/G1');
    const newGolden = mockStore[goldenOf('A').split('/')[1]];
    expect(newGolden.link.map((link) => link.other.reference).sort()).toEqual(['Patient/A', 'Patient/B']);
    expect(mockStore.G1.link.map((link) => link.other.reference)).toEqual(['Patient/C']);
    expect(confirmed('A')).toEqual(['Patient/B']);
    expect(confirmed('B')).toEqual(['Patient/A']);
    expect(confirmed('C')).toEqual([]);
    expect(confirmed('D')).toEqual([]);
  });

  test('confirms on a save with no changes and no flag removal', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(202);
    expect(confirmed('A')).toEqual(['Patient/B']);
    expect(confirmed('B')).toEqual(['Patient/A']);
  });

  test('confirms and clears flag reasons on a save with no changes', async () => {
    mockStore.A = patient('A', 'G1', [{ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] }]);
    mockStore.A.meta = { tag: [{ ...CONFLICT }] };
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: true, flagType: 'conflictMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect(confirmed('A')).toEqual(['Patient/B']);
    expect(confirmed('B')).toEqual(['Patient/A']);
    expect(mockStore.A.extension.filter((ext) => ext.url === FLAG)).toEqual([]);
  });

  test('fails without saving when a match issue tag cannot be removed', async () => {
    mockStore.A = patient('A', 'G1', [{ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] }]);
    mockStore.A.meta = { tag: [{ ...CONFLICT }] };
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
    mockFailures.metaDeleteCodes = ['conflictMatches'];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: true, flagType: 'conflictMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(500);
    // the route must stop at the failure rather than carry on saving after responding
    await new Promise((settle) => setTimeout(settle, 200));
    expect(confirmed('A')).toEqual([]);
    expect(mockStore.A.extension.filter((ext) => ext.url === FLAG)).toHaveLength(1);
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).toEqual(['conflictMatches']);
  });

  test('removes the flag and its reasons when the reviewer moves a flagged record', async () => {
    mockStore.A = patient('A', 'G1', [{ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] }]);
    mockStore.A.meta = { tag: [{ ...CONFLICT }] };
    mockStore.B = patient('B', 'G2');
    mockStore.G1 = golden('G1', ['A']);
    mockStore.G2 = golden('G2', ['B']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: true, flagType: 'conflictMatches',
      resolves: [{ id: 'A', uid: 'G2', ouid: 'G1' }, { id: 'B', uid: 'G2', ouid: 'G2' }],
    });
    await new Promise((done) => setTimeout(done, 100));

    expect(res.statusCode).toBe(200);
    expect(mockStore.A.meta.tag.filter((tag) => tag.code === 'conflictMatches')).toEqual([]);
    expect(mockStore.A.extension.filter((ext) => ext.url === FLAG)).toEqual([]);
  });

  test('does not confirm records on the page that the reviewer neither resolved nor moved', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.C = patient('C', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B', 'C']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }, { id: 'C', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(202);
    expect(confirmed('A')).toEqual(['Patient/B', 'Patient/C']);
    expect(confirmed('B')).toEqual(['Patient/A']);
    expect(confirmed('C')).toEqual(['Patient/A']);
  });

  test('flags a conflict found on re-matching a record', async () => {
    mockStore.A = patient('A', 'G2');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
    mockMatches.auto = () => [patient('X', 'G9')];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).toContain('conflictMatches');
  });

  test('flags a conflict that re-matching reports on another golden record', async () => {
    mockStore.A = patient('A', 'G2');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
    mockMatches.conflicts = [patient('X', 'G9')];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).toContain('conflictMatches');
  });

  test('does not flag a conflict that re-matching reports on the golden record the reviewer chose', async () => {
    mockStore.A = patient('A', 'G2');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
    mockMatches.conflicts = [patient('X', 'G1')];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect((mockStore.A.meta.tag || []).map((tag) => tag.code)).not.toContain('conflictMatches');
  });

  test('flags a conflict found on re-matching a record that also has potential matches', async () => {
    mockStore.A = patient('A', 'G2');
    mockStore.A.meta = { tag: [{ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' }] };
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
    mockMatches.auto = () => [patient('X', 'G9')];
    mockMatches.potential = [patient('Y', 'G8')];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(200);
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).toEqual(expect.arrayContaining(['potentialMatches', 'conflictMatches']));
  });

  test('does not flag records the reviewer moved to the same new CR ID as conflicting with each other', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.C = patient('C', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B', 'C']);
    // A and B auto-match each other
    mockMatches.auto = ({ sourceResource }) => [mockStore[sourceResource.id === 'A' ? 'B' : 'A']];
    const res = await resolve({
      resolvingFrom: 'C', removeFlag: false, flagType: 'conflictMatches',
      resolves: [
        { id: 'A', uid: 'New CR ID 1', ouid: 'G1' },
        { id: 'B', uid: 'New CR ID 1', ouid: 'G1' },
        { id: 'C', uid: 'G1', ouid: 'G1' },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(goldenOf('A')).toBe(goldenOf('B'));
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).not.toContain('conflictMatches');
    expect(mockStore.B.meta.tag.map((tag) => tag.code)).not.toContain('conflictMatches');
  });

  test('saves both sides of a confirmation or neither', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
    mockFailures.saveIds = ['B'];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(500);
    expect(confirmed('A')).toEqual([]);
    expect(confirmed('B')).toEqual([]);
  });

  test('fails when the reviewed records cannot be loaded to record confirmations', async () => {
    mockStore.A = patient('A', 'G1');
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
    mockFailures.queries = ['_id=A,B'];
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });

    expect(res.statusCode).toBe(500);
  });

  test('keeps a moved record\'s confirmation with an unreviewed partner on its new golden record only', async () => {
    mockStore.A = patient('A', 'G1', [confirmation('Patient/C'), confirmation('Patient/D')]);
    mockStore.B = patient('B', 'G2');
    mockStore.C = patient('C', 'G2', [confirmation('Patient/A')]);
    mockStore.D = patient('D', 'G1', [confirmation('Patient/A')]);
    mockStore.G1 = golden('G1', ['A', 'D']);
    mockStore.G2 = golden('G2', ['B', 'C']);
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'conflictMatches',
      resolves: [{ id: 'A', uid: 'G2', ouid: 'G1' }, { id: 'B', uid: 'G2', ouid: 'G2' }],
    });

    expect(res.statusCode).toBe(200);
    expect(confirmed('A')).toEqual(['Patient/B', 'Patient/C']);
    expect(confirmed('C')).toEqual(['Patient/A']);
    expect(confirmed('D')).toEqual([]);
  });
});

describe('resolve-match-issue removing a flag', () => {
  const POTENTIAL = { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' };
  const AUTO = { system: 'http://openclientregistry.org/fhir/automatch', code: 'autoMatches' };
  const flagged = () => {
    mockStore.A = patient('A', 'G1');
    mockStore.A.meta = { tag: [{ ...POTENTIAL }, { ...CONFLICT }, { ...AUTO }] };
    mockStore.B = patient('B', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B']);
  };
  const removeFlag = async (flagType) => {
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: true, flagType,
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G1' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });
    await new Promise((done) => setTimeout(done, 100));
    return res;
  };
  const codes = (id = 'A') => mockStore[id].meta.tag.map((tag) => tag.code).sort();

  test('from the auto matches page removes only the auto match flag', async () => {
    flagged();
    expect((await removeFlag('autoMatches')).statusCode).toBe(200);
    expect(codes()).toEqual(['conflictMatches', 'humanAdjudication', 'potentialMatches']);
  });

  test.each(['potentialMatches', 'conflictMatches'])('from the review page (%s) removes the potential and conflict flags only', async (flagType) => {
    flagged();
    expect((await removeFlag(flagType)).statusCode).toBe(200);
    expect(codes()).toEqual(['autoMatches', 'humanAdjudication']);
  });

  describe('while moving another record', () => {
    const moved = (qTags) => {
      mockStore.P = patient('P', 'G1');
      mockStore.P.meta = { tag: [{ ...AUTO }, { ...POTENTIAL }] };
      mockStore.Q = patient('Q', 'G2');
      mockStore.Q.meta = { tag: qTags.map((tag) => ({ ...tag })) };
      mockStore.G1 = golden('G1', ['P']);
      mockStore.G2 = golden('G2', ['Q']);
      mockStore.G3 = golden('G3', []);
      mockMatches.potential = ({ sourceResource }) => [mockStore[sourceResource.id === 'P' ? 'Q' : 'P']];
    };
    const resolveMoving = (remove, flagType) => resolve({
      resolvingFrom: 'P', removeFlag: remove, flagType,
      resolves: [{ id: 'P', uid: 'G1', ouid: 'G1' }, { id: 'Q', uid: 'G3', ouid: 'G2' }],
    });

    test.each([
      ['a potential match flag', [POTENTIAL]],
      ['auto and potential match flags', [AUTO, POTENTIAL]],
    ])('removing the auto match flag leaves a moved record with %s flagged as a potential match', async (label, qTags) => {
      moved(qTags);
      expect((await resolveMoving(true, 'autoMatches')).statusCode).toBe(200);
      expect(codes('Q')).toEqual(['autoMatches', 'potentialMatches']);
      expect(codes('P')).toEqual(['humanAdjudication', 'potentialMatches']);
    });

    test('removing the auto match flag leaves a moved record that conflicts with it flagged as a conflict', async () => {
      moved([CONFLICT]);
      mockMatches.potential = [];
      mockMatches.conflicts = ({ sourceResource }) => (sourceResource.id === 'Q' ? [mockStore.P] : []);
      expect((await resolveMoving(true, 'autoMatches')).statusCode).toBe(200);
      expect(codes('Q')).toEqual(['autoMatches', 'conflictMatches']);
    });

    test('leaving the auto match flag gives the moved record the same flags as removing it', async () => {
      moved([POTENTIAL]);
      expect((await resolveMoving(false, 'autoMatches')).statusCode).toBe(200);
      expect(codes('Q')).toEqual(['autoMatches', 'potentialMatches']);
      expect(codes('P')).toEqual(['autoMatches', 'potentialMatches']);
    });

    test.each([
      ['potentialMatches', 'potential match', POTENTIAL],
      ['conflictMatches', 'conflict', CONFLICT],
    ])('leaving the %s flag keeps the %s flag of a moved record whose only match it was', async (flagType, label, tag) => {
      moved([tag]);
      mockMatches.potential = ({ sourceResource }) => (tag === POTENTIAL && sourceResource.id === 'Q' ? [mockStore.P] : []);
      mockMatches.conflicts = ({ sourceResource }) => (tag === CONFLICT && sourceResource.id === 'Q' ? [mockStore.P] : []);
      expect((await resolveMoving(false, flagType)).statusCode).toBe(200);
      expect(codes('Q')).toEqual(['autoMatches', tag.code]);
    });

    test.each([
      ['conflictMatches', 'potential match', POTENTIAL],
      ['potentialMatches', 'conflict', CONFLICT],
    ])('removing the %s flag resolves the %s flag of a moved record whose only match it was', async (flagType, label, tag) => {
      moved([tag]);
      mockMatches.potential = ({ sourceResource }) => (tag === POTENTIAL && sourceResource.id === 'Q' ? [mockStore.P] : []);
      mockMatches.conflicts = ({ sourceResource }) => (tag === CONFLICT && sourceResource.id === 'Q' ? [mockStore.P] : []);
      expect((await resolveMoving(true, flagType)).statusCode).toBe(200);
      expect(codes('Q')).toEqual(['autoMatches', 'humanAdjudication']);
    });
  });
});

describe('when matching fails', () => {
  const named = (id, goldenId) => ({
    ...patient(id, goldenId),
    identifier: [{ system: 'http://clientregistry.org/openmrs', value: `src-${id}` }],
    name: [{ use: 'official', family: 'Doe', given: ['John'] }],
  });
  beforeEach(() => {
    mockMatches.error = new Error('search engine unavailable');
    mockStore.A = named('A', 'G2');
    mockStore.B = named('B', 'G1');
    mockStore.G1 = golden('G1', ['B']);
    mockStore.G2 = golden('G2', ['A']);
  });

  test('resolving a match issue is a 500 and keeps the record flagged', async () => {
    mockStore.A.meta = { tag: [{ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' }] };
    const res = await resolve({
      resolvingFrom: 'A', removeFlag: false, flagType: 'potentialMatches',
      resolves: [{ id: 'A', uid: 'G1', ouid: 'G2' }, { id: 'B', uid: 'G1', ouid: 'G1' }],
    });
    expect(res.statusCode).toBe(500);
    expect(mockStore.A.meta.tag.map((tag) => tag.code)).toContain('potentialMatches');
  });

  test.each([false, true])('listing the potential matches of a record (matching fails: %s)', async (fails) => {
    mockMatches.error = fails && new Error('search engine unavailable');
    const res = await supertest(app).get('/potential-matches/A');
    expect(res.statusCode).toBe(fails ? 500 : 200);
  });

  test.each([false, true])('scoring the matches of a submitted patient (matching fails: %s)', async (fails) => {
    mockMatches.error = fails && new Error('search engine unavailable');
    const res = await supertest(app).post('/matches').send(named('A', 'G2'));
    expect(res.statusCode).toBe(fails ? 500 : 200);
  });
});

describe('potential-matches', () => {
  const named = (id, goldenId) => ({
    ...patient(id, goldenId),
    identifier: [{ system: 'http://clientregistry.org/openmrs', value: `src-${id}` }],
    name: [{ use: 'official', family: 'Doe', given: ['John'] }],
  });
  afterEach(() => {
    mockMatches.auto = () => [];
    mockMatches.potential = [];
    mockMatches.esMatches = [];
  });

  test('says whether each match is an auto or a potential match', async () => {
    mockStore.A = named('A', 'G1');
    mockStore.B = named('B', 'G1');
    mockStore.C = named('C', 'G1');
    mockStore.G1 = golden('G1', ['A', 'B', 'C']);
    mockMatches.auto = () => [mockStore.C];
    mockMatches.potential = [mockStore.B];
    mockMatches.esMatches = [{ autoMatchResults: [{ _id: 'C', _score: 6 }], potentialMatchResults: [{ _id: 'B', _score: 4 }], conflictsMatchResults: [] }];
    const res = await supertest(app).get('/potential-matches/A');

    expect(res.statusCode).toBe(200);
    const opened = res.body.find((row) => row.id === 'A');
    expect(opened.scores).toEqual({ 'src-B': 4, 'src-C': 6 });
    expect(opened.matchTypes).toEqual({ 'src-B': 'potential', 'src-C': 'auto' });
  });
});

describe('break-match', () => {
  test('removes confirmations on both sides', async () => {
    mockStore.A = patient('A', 'G1', [confirmation('Patient/B'), confirmation('Patient/C')]);
    mockStore.B = patient('B', 'G1', [confirmation('Patient/A')]);
    mockStore.C = patient('C', 'G1', [confirmation('Patient/A')]);
    mockStore.G1 = golden('G1', ['A', 'B', 'C']);
    const res = await supertest(app).post('/break-match').send(['Patient/A']);

    expect(res.statusCode).toBe(200);
    expect(confirmed('A')).toEqual([]);
    expect(confirmed('B')).toEqual([]);
    expect(confirmed('C')).toEqual([]);
  });

  test('removes the confirmation from a partner that already had a broken match with the record', async () => {
    mockStore.A = patient('A', 'G1', [confirmation('Patient/B')]);
    mockStore.B = patient('B', 'G1', [{ url: BROKEN, valueReference: { reference: 'Patient/A' } }, confirmation('Patient/A')]);
    mockStore.G1 = golden('G1', ['A', 'B']);
    const res = await supertest(app).post('/break-match').send(['Patient/A']);

    expect(res.statusCode).toBe(200);
    expect(confirmed('B')).toEqual([]);
    expect(mockStore.B.extension.filter((ext) => ext.url === BROKEN)).toHaveLength(1);
  });

  test('keeps confirmations between records broken off together', async () => {
    mockStore.A = patient('A', 'G1', [confirmation('Patient/B'), confirmation('Patient/C')]);
    mockStore.B = patient('B', 'G1', [confirmation('Patient/A'), confirmation('Patient/C')]);
    mockStore.C = patient('C', 'G1', [confirmation('Patient/A'), confirmation('Patient/B')]);
    mockStore.G1 = golden('G1', ['A', 'B', 'C']);
    const res = await supertest(app).post('/break-match').send(['Patient/A', 'Patient/B']);

    expect(res.statusCode).toBe(200);
    expect(goldenOf('A')).toBe(goldenOf('B'));
    expect(confirmed('A')).toEqual(['Patient/B']);
    expect(confirmed('B')).toEqual(['Patient/A']);
    expect(confirmed('C')).toEqual([]);
  });
});
