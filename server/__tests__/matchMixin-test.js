'use strict';
/**
 * Tests how `addPatient` re-matches a resubmitted record: human protection, flagging records left behind, and the
 * golden records it saves. FHIR is replaced by an in-memory store and matching by a stubbed result.
 */
const _ = require('lodash');

const mockClone = (value) => JSON.parse(JSON.stringify(value));
const mockState = { store: {}, saved: [], match: null, failedQueries: [], metaDeletes: [], failedMetaDeletes: [], versions: {}, rejected: [], calls: [] };
/** @returns true if the `$meta-delete` of `tag` came after the last save, so a saved copy still carrying it is fine */
const deletedAfterSave = (tag) => mockState.calls.lastIndexOf(`delete ${tag}`) > mockState.calls.findLastIndex((call) => call.startsWith('save'));
/** Copies a stored record with its current version, as FHIR returns it */
const mockRead = (resource) => {
  const copy = mockClone(resource);
  copy.meta = { ...(copy.meta || {}), versionId: String(mockState.versions[resource.id] || 1) };
  return copy;
};

jest.mock('../lib/fhir', () => () => ({
  getResource: ({ query }, callback) => {
    if (mockState.failedQueries.includes(query)) {
      return callback({}, 503);
    }
    const store = mockState.store;
    if (query === '_tag=require-reprocess') {
      const tagged = Object.values(store).filter((resource) => resource.meta.tag.some((tag) => tag.code === 'require-reprocess'));
      return callback({ entry: tagged.map((resource) => ({ resource: mockClone(resource) })) }, 200);
    }
    if (query.startsWith('identifier=')) {
      const value = query.split('|')[1].split('&')[0];
      const entry = [];
      for (const patient of Object.values(store)) {
        if ((patient.identifier || []).find((identifier) => identifier.value === value)) {
          entry.push({ resource: mockRead(patient), search: { mode: 'match' } });
          for (const link of patient.link || []) {
            entry.push({ resource: mockRead(store[link.other.reference.split('/')[1]]), search: { mode: 'include' } });
          }
        }
      }
      return callback({ entry }, 200);
    }
    const ids = query.substring(4).split('&')[0].split(',');
    return callback({
      entry: ids.filter((id) => store[id]).map((id) => ({ resource: mockRead(store[id]), search: { mode: 'match' } })),
    }, 200);
  },
  // versions are tracked like FHIR's, but saved content isn't applied to the store; a transaction with an out of date
  // ifMatch is rejected whole, as HAPI does
  saveResource: ({ resourceData }, callback) => {
    const version = (url) => String(mockState.versions[url.split('/')[1]] || 1);
    const stale = resourceData.entry.find((entry) => entry.request.ifMatch && entry.request.ifMatch !== `W/"${version(entry.request.url)}"`);
    if (resourceData.type === 'transaction' && (stale || mockState.rejectTransactions > 0)) {
      mockState.rejectTransactions = Math.max(0, (mockState.rejectTransactions || 0) - 1);
      mockState.rejected.push(mockClone(resourceData));
      return callback(true, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing' }] });
    }
    mockState.saved.push(mockClone(resourceData));
    mockState.calls.push(`save ${resourceData.type}`);
    // a batch saves each entry on its own, so some can fail while the rest are saved
    const fails = (entry) => resourceData.type === 'batch' && mockState.failBatchEntries.includes(entry.request.url.split('/')[1]);
    if (mockState.applySaves) {
      for (const entry of resourceData.entry.filter((entry) => !fails(entry))) {
        const id = entry.request.url.split('/')[1];
        const stored = mockState.store[id];
        const resource = mockClone(entry.resource);
        // a PUT keeps the tags already stored
        const tags = ((stored && stored.meta && stored.meta.tag) || []).concat((resource.meta && resource.meta.tag) || []);
        resource.meta = { ...(resource.meta || {}), tag: tags.filter((tag, i) => tags.findIndex((t) => t.system === tag.system && t.code === tag.code) === i) };
        mockState.store[id] = resource;
      }
    }
    callback(null, {
      entry: resourceData.entry.map((entry) => {
        if (fails(entry)) {
          return { response: { status: '409 Conflict', outcome: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'conflict' }] } } };
        }
        const id = entry.request.url.split('/')[1];
        mockState.versions[id] = (mockState.versions[id] || 1) + 1;
        return { response: { status: '200 OK', location: `${entry.request.url}/_history/${mockState.versions[id]}`, etag: String(mockState.versions[id]) } };
      }),
    });
  },
  '$meta-delete': ({ resourceID, resourceParameters }) => {
    const code = resourceParameters.parameter[0].valueMeta.tag.code;
    mockState.metaDeletes.push(`${resourceID}:${code}`);
    mockState.calls.push(`delete ${resourceID}:${code}`);
    if (mockState.failedMetaDeletes.includes(code)) {
      return Promise.reject(Object.assign(new Error(`$meta-delete on Patient/${resourceID} returned 503`), { statusCode: 503 }));
    }
    return Promise.resolve();
  },
  createGoldenRecord: () => ({ id: 'NEWGOLDEN', resourceType: 'Patient', meta: { tag: [] } }),
}));
jest.mock('../lib/esMatching', () => ({
  performMatch: (args, callback) => callback(mockState.match(args)),
}));
jest.mock('../lib/tools/cacheFHIR', () => ({
  fhir2ES: (args, callback) => {
    // lets a test change the store after the moving record's save
    const onCache = mockState.onCache;
    mockState.onCache = null;
    if (onCache) {
      onCache();
    }
    mockState.cacheCalls += 1;
    if (mockState.failCacheCall === mockState.cacheCalls || mockState.failAllCaching) {
      return callback(new Error('search engine unavailable'));
    }
    callback(null);
  },
}));

const config = require('../lib/config');
const matchMixin = require('../lib/mixins/matchMixin');

const CONFIRMED = 'http://clientregistry.org/confirmedMatch';
const FLAG = 'http://clientregistry.org/matchFlagReason';
const HUMAN_ADJUDICATION = { system: 'http://openclientregistry.org/fhir/humanAdjudication', code: 'humanAdjudication' };

const patient = (id, goldenId, confirmed = []) => ({
  resourceType: 'Patient',
  id,
  identifier: [{ system: 'http://clientregistry.org/openmrs', value: id }],
  meta: { tag: [{ system: 'http://openclientregistry.org/fhir/clientid', code: 'openmrs', display: 'OpenMRS' }] },
  extension: confirmed.map((partner) => ({ url: CONFIRMED, valueReference: { reference: `Patient/${partner}` } })),
  link: goldenId ? [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }] : [],
});
const golden = (id, members) => ({
  resourceType: 'Patient',
  id,
  meta: { tag: [{ code: '5c827da5-4858-4f3d-a50c-62ece001efea' }] },
  link: members.map((member) => ({ other: { reference: `Patient/${member}` }, type: 'seealso' })),
});
const noMatch = () => ({
  error: false,
  FHIRAutoMatched: { entry: [] },
  FHIRPotentialMatches: { entry: [] },
  FHIRConflictsMatches: { entry: [] },
  ESMatches: [],
  matchedGoldenRecords: { entry: [] },
});
const matchTo = (recordId, goldenId, matchedRule) => () => ({
  error: false,
  FHIRAutoMatched: { entry: [{ resource: _.cloneDeep(mockState.store[recordId]) }] },
  FHIRPotentialMatches: { entry: [] },
  FHIRConflictsMatches: { entry: [] },
  ESMatches: [],
  matchedGoldenRecords: { entry: [{ resource: _.cloneDeep(mockState.store[goldenId]) }] },
  matchedRule,
});

/** Submits `resource` as a source system would and expects it to succeed. */
const submit = async (resource) => {
  const result = await new Promise((resolve) => {
    matchMixin.addPatient('openmrs', { entry: [{ resource }] }, (err, bundle, headers, operationSummary) => {
      resolve({ err, headers, operationSummary });
    });
  });
  expect(result.err).toBe(false);
  return result;
};
/** Resubmits a stored record as its source system would: demographics only. */
const resubmit = (id) => {
  const resource = _.cloneDeep(mockState.store[id]);
  delete resource.link;
  resource.extension = [];
  resource.meta = {};
  return submit(resource);
};

/** @returns The last version of a resource saved during the test, or undefined if it wasn't saved */
const saved = (id) => {
  const entries = _.flatMap(mockState.saved, (bundle) => bundle.entry).filter((entry) => entry.request.url === `Patient/${id}`);
  return entries.length ? entries[entries.length - 1].resource : undefined;
};
const links = (resource) => resource.link.map((link) => link.other.reference);
const reasons = (resource) => (resource.extension || [])
  .filter((ext) => ext.url === FLAG)
  .map((ext) => ext.extension.find((field) => field.url === 'reason').valueCode);
const hasConflictTag = (resource) => resource.meta.tag.some((tag) => tag.code === 'conflictMatches');
/** @returns The fields of each flag reason on `resource` other than its date */
const flagFields = (resource) => (resource.extension || [])
  .filter((ext) => ext.url === FLAG)
  .map((ext) => {
    const fields = {};
    for (const field of ext.extension.filter((field) => field.url !== 'date')) {
      fields[field.url] = field.valueCode || field.valueReference.reference;
    }
    return fields;
  });

beforeEach(() => {
  mockState.saved = [];
  mockState.failedQueries = [];
  mockState.metaDeletes = [];
  mockState.failedMetaDeletes = [];
  mockState.versions = {};
  mockState.calls = [];
  mockState.rejected = [];
  mockState.rejectTransactions = 0;
  mockState.failBatchEntries = [];
  mockState.applySaves = false;
  mockState.onCache = null;
  mockState.cacheCalls = 0;
  mockState.failCacheCall = 0;
  mockState.failAllCaching = false;
  config.set('matching:autoMatchPatientWithHumanAdjudTag', false);
  config.set('matching:propagateGoldenRecordMoves', false);
  // A and C were confirmed together by a person; B joined G1 by an auto match
  mockState.store = {
    A: patient('A', 'G1', ['C']),
    B: patient('B', 'G1'),
    C: patient('C', 'G1', ['A']),
    D: patient('D', 'G2'),
    G1: golden('G1', ['A', 'B', 'C']),
    G2: golden('G2', ['D']),
  };
});

describe('records left behind by a resubmitted record', () => {
  test('are flagged when one of them is human-protected and the record moves to another golden record', async () => {
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G2']);
    for (const id of ['A', 'C']) {
      expect(hasConflictTag(saved(id))).toBe(true);
      expect(flagFields(saved(id))).toEqual([
        { reason: 'golden-record-member-moved', record: 'Patient/B', from: 'Patient/G1', to: 'Patient/G2' },
      ]);
      expect(links(saved(id))).toEqual(['Patient/G1']);
    }
  });

  test('are flagged when the record splits off to a new golden record', async () => {
    mockState.match = noMatch;
    await resubmit('B');

    expect(flagFields(saved('A'))).toEqual([
      { reason: 'golden-record-member-split', record: 'Patient/B', from: 'Patient/G1', to: 'Patient/NEWGOLDEN' },
    ]);
    expect(reasons(saved('C'))).toEqual(['golden-record-member-split']);
    expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
  });

  test('are flagged when a remaining member only has the humanAdjudication tag', async () => {
    mockState.store.A = patient('A', 'G1');
    mockState.store.C = patient('C', 'G1');
    mockState.store.A.meta.tag.push({ ...HUMAN_ADJUDICATION });
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(reasons(saved('A'))).toEqual(['golden-record-member-moved']);
    expect(reasons(saved('C'))).toEqual(['golden-record-member-moved']);
  });

  test('are not flagged, and the record still moves, when they cannot be looked up', async () => {
    mockState.failedQueries = ['_id=A,C'];
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G2']);
    expect(saved('A')).toBeUndefined();
    expect(saved('C')).toBeUndefined();
  });

  test('are not flagged when none of them is human-protected', async () => {
    mockState.store.A = patient('A', 'G1');
    mockState.store.C = patient('C', 'G1');
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(saved('A')).toBeUndefined();
    expect(saved('C')).toBeUndefined();
  });

  test('are not flagged when the record stays on their golden record', async () => {
    mockState.match = matchTo('A', 'G1');
    await resubmit('B');

    expect(saved('A')).toBeUndefined();
    expect(links(saved('G1')).sort()).toEqual(['Patient/A', 'Patient/B', 'Patient/C']);
  });

  test('are only flagged on the golden record that contains a human-protected member', async () => {
    mockState.store.B.link.push({ other: { reference: 'Patient/G3' }, type: 'refer' });
    mockState.store.E = patient('E', 'G3');
    mockState.store.G3 = golden('G3', ['B', 'E']);
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(reasons(saved('A'))).toEqual(['golden-record-member-moved']);
    expect(saved('E')).toBeUndefined();
    expect(links(saved('G3'))).toEqual(['Patient/E']);
  });
});

describe('with propagateGoldenRecordMoves', () => {
  const MERGE = { onGoldenRecordMove: 'merge' };
  const FLAG_RULE = { onGoldenRecordMove: 'flag' };
  const BROKEN = 'http://clientregistry.org/brokenMatch';
  /** @returns The entries for a resource in the bundle that saved the resubmitted record */
  const entriesFor = (id) => mockState.saved[mockState.saved.length - 1].entry.filter((entry) => entry.request.url === `Patient/${id}`);

  /** B's scores against the records left behind, and their own scores when matched again, by record id */
  let fromB;
  let memberScores;
  // auto-level matches with records on other golden records, which matching reports as conflicts
  const hits = (scores) => [{
    rule: {},
    autoMatchResults: [],
    potentialMatchResults: [],
    conflictsMatchResults: Object.entries(scores).map(([id, score]) => ({ _id: id, _score: score })),
  }];
  /** Adds `fromB` to B's matching results, and answers for any other record with its `memberScores` */
  const withScores = (matchB) => (args) => {
    const id = args.sourceResource.id;
    if (id !== 'B') {
      if (memberScores[id] === 'error') {
        return { ...noMatch(), error: new Error('search engine unavailable') };
      }
      const scores = memberScores[id] || {};
      return {
        ...noMatch(),
        FHIRPotentialMatches: { entry: Object.keys(scores).map((hitId) => ({ resource: { id: hitId } })) },
        ESMatches: hits(scores),
      };
    }
    const result = matchB(args);
    return { ...result, ESMatches: result.ESMatches.concat(hits(fromB)) };
  };

  beforeEach(() => {
    config.set('matching:propagateGoldenRecordMoves', true);
    config.set('matching:goldenRecordMoveTieBreak', undefined);
    // nobody on G1 is human-protected, and A and C match only B
    mockState.store.A = patient('A', 'G1');
    mockState.store.C = patient('C', 'G1');
    fromB = { A: 4, C: 4 };
    memberScores = {};
  });

  describe('a record left behind', () => {
    test('stays when it matches a record that stays better than the records moving', async () => {
      mockState.store.E = patient('E', 'G3');
      memberScores.C = { E: 6 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      // C stays, and like a resubmission would, its auto-level matches elsewhere mark it for review
      expect(links(saved('C'))).toEqual(['Patient/G1']);
      expect(hasConflictTag(saved('C'))).toBe(true);
      expect(reasons(saved('C'))).toEqual([]);
      expect(links(saved('G1'))).toEqual(['Patient/C']);
      expect(operationSummary[0].movedRecords).toEqual(['Patient/A']);
    });

    test('stays, marked as a potential match, when it only potentially matches the moving record', async () => {
      fromB = { C: 4 };
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        const result = match(args);
        if (args.sourceResource.id === 'B') {
          result.ESMatches = result.ESMatches.concat([{ rule: {}, autoMatchResults: [], potentialMatchResults: [{ _id: 'A', _score: 3 }], conflictsMatchResults: [] }]);
        }
        return result;
      };
      await resubmit('B');

      expect(links(saved('C'))).toEqual(['Patient/G2']);
      expect(links(saved('A'))).toEqual(['Patient/G1']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'potentialMatches')).toBe(true);
      expect(hasConflictTag(saved('A'))).toBe(false);
      expect(links(saved('G1'))).toEqual(['Patient/A']);
    });

    test('that followed gains a potentialMatches tag for a potential match with a record that stayed', async () => {
      mockState.store.E = patient('E', 'G1');
      mockState.store.G1 = golden('G1', ['A', 'B', 'C', 'E']);
      memberScores.E = { F: 9 };
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        const result = match(args);
        if (args.sourceResource.id === 'A') {
          result.FHIRPotentialMatches.entry.push({ resource: { id: 'E' } });
          result.ESMatches = result.ESMatches.concat([{ rule: {}, autoMatchResults: [], potentialMatchResults: [{ _id: 'E', _score: 2 }], conflictsMatchResults: [] }]);
        }
        return result;
      };
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'potentialMatches')).toBe(true);
    });

    test('keeps a potentialMatches tag for a potential match on its own golden record when it auto-matches no one there', async () => {
      mockState.store.A.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' });
      fromB = { C: 4 };
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        const result = match(args);
        if (args.sourceResource.id === 'A') {
          // A and C, both staying on G1, only potentially match each other
          result.FHIRPotentialMatches = { entry: [{ resource: { id: 'C' } }] };
          result.ESMatches = [{ rule: {}, autoMatchResults: [], potentialMatchResults: [{ _id: 'C', _score: 3 }], conflictsMatchResults: [] }];
        }
        if (args.sourceResource.id === 'C') {
          result.ESMatches = [{ rule: {}, autoMatchResults: [], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'E', _score: 9 }] }];
          result.FHIRPotentialMatches = { entry: [{ resource: { id: 'E' } }] };
        }
        return result;
      };
      mockState.store.E = patient('E', 'G3');
      await resubmit('B');

      expect(mockState.metaDeletes).not.toContain('A:potentialMatches');
    });

    test('stays when it no longer matches the moving record', async () => {
      fromB = {};
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(saved('A')).toBeUndefined();
      expect(saved('C')).toBeUndefined();
      expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
    });

    test('follows when it matches the record the moving record matched', async () => {
      fromB = {};
      memberScores.A = { D: 5 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('C')).toBeUndefined();
    });

    test('stays with a record held back by a broken match when it matches it better', async () => {
      // a reviewer once decided A isn't D; C matches A better than B
      mockState.store.A.extension.push({ url: BROKEN, valueReference: { reference: 'Patient/D' } });
      memberScores.C = { A: 6 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('B'))).toEqual(['Patient/G2']);
      expect(reasons(saved('A'))).toEqual(['broken-match-prevents-merge']);
      expect(links(saved('C'))).toEqual(['Patient/G1']);
      expect(reasons(saved('C'))).toEqual([]);
      expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
    });

    test('is not held back by a search index entry whose patient is gone from FHIR', async () => {
      memberScores.A = { GONE: 6 };
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        const result = match(args);
        if (args.sourceResource.id === 'A') {
          result.FHIRPotentialMatches = { entry: [] };
        }
        return result;
      };
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
    });

    test('loses a potentialMatches tag once its potential matches are all on its new golden record', async () => {
      mockState.store.A.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' });
      memberScores.A = { D: 3 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(deletedAfterSave('A:potentialMatches')).toBe(true);
    });

    test('keeps potentialMatches while a record that stayed is a potential match under one rule and a conflict under another', async () => {
      mockState.store.F = patient('F', 'G4');
      mockState.store.A.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' });
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        const result = match(args);
        if (args.sourceResource.id === 'A') {
          result.FHIRPotentialMatches = { entry: [{ resource: { id: 'F' } }] };
          result.ESMatches = [
            { rule: {}, autoMatchResults: [], potentialMatchResults: [{ _id: 'F', _score: 2 }], conflictsMatchResults: [] },
            { rule: {}, autoMatchResults: [], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'F', _score: 1 }] },
          ];
        }
        if (args.sourceResource.id === 'B') {
          result.ESMatches = result.ESMatches.concat([{ rule: {}, autoMatchResults: [{ _id: 'A', _score: 9 }], potentialMatchResults: [], conflictsMatchResults: [] }]);
        }
        return result;
      };
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'potentialMatches')).toBe(true);
      expect(mockState.metaDeletes).not.toContain('A:potentialMatches');
    });

    test('keeps its match-issue tags while it has matches with records that stayed', async () => {
      mockState.store.E = patient('E', 'G3');
      mockState.store.F = patient('F', 'G4');
      mockState.store.A.meta.tag.push(
        { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' },
        { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' },
      );
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        if (args.sourceResource.id !== 'A') {
          return match(args);
        }
        // A matches E (potential) and F (auto, on another golden record) less well than it matches B
        return {
          ...noMatch(),
          FHIRPotentialMatches: { entry: [{ resource: { id: 'E' } }, { resource: { id: 'F' } }] },
          ESMatches: [{ rule: {}, autoMatchResults: [], potentialMatchResults: [{ _id: 'E', _score: 2 }], conflictsMatchResults: [{ _id: 'F', _score: 1 }] }],
        };
      };
      fromB = { A: 9, C: 4 };
      // B's match with A is auto-level here, so it beats A's conflict with F
      const withAutoA = mockState.match;
      mockState.match = (args) => {
        const result = withAutoA(args);
        if (args.sourceResource.id === 'B') {
          result.ESMatches = result.ESMatches.concat([{ rule: {}, autoMatchResults: [{ _id: 'A', _score: 9 }], potentialMatchResults: [], conflictsMatchResults: [] }]);
        }
        return result;
      };
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('A').meta.tag.map((tag) => tag.code)).toEqual(expect.arrayContaining(['potentialMatches', 'conflictMatches']));
      expect(mockState.metaDeletes).not.toContain('A:potentialMatches');
      expect(mockState.metaDeletes).not.toContain('A:conflictMatches');
    });

    test('that followed is tagged as an auto match when it auto-matches a record it joined', async () => {
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'autoMatches')).toBe(true);
    });

    test('that followed isn\'t tagged as an auto match when a person confirmed its link with a record it joined', async () => {
      // only reachable when protection is turned off
      config.set('matching:autoMatchPatientWithHumanAdjudTag', true);
      mockState.store.A = patient('A', 'G1', ['B']);
      mockState.store.B = patient('B', 'G1', ['A']);
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'autoMatches')).toBe(false);
    });

    test('stays when matching it fails', async () => {
      memberScores.A = 'error';
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(saved('A')).toBeUndefined();
      expect(links(saved('C'))).toEqual(['Patient/G2']);
    });

    test.each([
      [undefined, ['Patient/G1']],
      ['stay', ['Patient/G1']],
      ['follow', ['Patient/G2']],
    ])('on a tie is settled by goldenRecordMoveTieBreak %s', async (tieBreak, goldenOfA) => {
      config.set('matching:goldenRecordMoveTieBreak', tieBreak);
      mockState.store.E = patient('E', 'G3');
      memberScores.A = { E: 4 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(links(saved('A') || mockState.store.A)).toEqual(goldenOfA);
    });

    test('on a tie stays and is flagged with goldenRecordMoveTieBreak flag', async () => {
      config.set('matching:goldenRecordMoveTieBreak', 'flag');
      mockState.store.E = patient('E', 'G3');
      memberScores.A = { E: 4 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G1']);
      expect(reasons(saved('A'))).toEqual(['golden-record-move-tie']);
      expect(saved('A').meta.tag.some((tag) => tag.code === 'conflictMatches')).toBe(true);
      expect(operationSummary[0].flaggedRecords).toEqual(['Patient/A']);
    });

    test('is matched without the moving record, whose search index entry is out of date', async () => {
      const calls = [];
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        calls.push(args);
        return match(args);
      };
      await resubmit('B');

      const memberCalls = calls.filter((args) => args.sourceResource.id !== 'B');
      expect(memberCalls.map((args) => args.sourceResource.id).sort()).toEqual(['A', 'C']);
      for (const args of memberCalls) {
        expect(args.ignoreList).toEqual([args.sourceResource.id, 'B']);
      }
    });

    test('is only flagged by flag when it would have followed', async () => {
      mockState.store.E = patient('E', 'G3');
      memberScores.C = { E: 6 };
      mockState.match = withScores(matchTo('D', 'G2', FLAG_RULE));
      const { operationSummary } = await resubmit('B');

      expect(reasons(saved('A'))).toEqual(['golden-record-member-moved']);
      expect(reasons(saved('C'))).toEqual([]);
      expect(operationSummary[0].flaggedRecords).toEqual(['Patient/A']);
    });
  });

  test('merge moves the records left behind to the new golden record', async () => {
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    const { operationSummary } = await resubmit('B');

    for (const id of ['A', 'B', 'C']) {
      expect(links(saved(id))).toEqual(['Patient/G2']);
    }
    expect(links(saved('G2')).sort()).toEqual(['Patient/A', 'Patient/B', 'Patient/C', 'Patient/D']);
    expect(saved('G1').link).toEqual([{ other: { reference: 'Patient/G2' }, type: 'replaced-by' }]);
    expect(entriesFor('G1')).toHaveLength(1);
    expect(entriesFor('G2')).toHaveLength(1);
    expect(hasConflictTag(saved('A'))).toBe(false);
    expect(operationSummary[0].movedRecords).toEqual(['Patient/A', 'Patient/C']);
  });

  test('the moved records are recorded in the audit event', async () => {
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    const { operationSummary } = await resubmit('B');
    const audit = matchMixin.createAddPatientAudEvent(operationSummary, { ip: '127.0.0.1' });

    const moved = audit.entry[0].resource.entity.filter((entity) => entity.name === 'movedRecord');
    expect(moved.map((entity) => entity.what.reference)).toEqual(['Patient/A', 'Patient/C']);
  });

  test('flag flags the records left behind and moves nothing', async () => {
    mockState.match = withScores(matchTo('D', 'G2', FLAG_RULE));
    const { operationSummary } = await resubmit('B');

    for (const id of ['A', 'C']) {
      expect(links(saved(id))).toEqual(['Patient/G1']);
      expect(flagFields(saved(id))).toEqual([
        { reason: 'golden-record-member-moved', record: 'Patient/B', from: 'Patient/G1', to: 'Patient/G2' },
      ]);
    }
    expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
    expect(operationSummary[0].flaggedRecords).toEqual(['Patient/A', 'Patient/C']);
  });

  test('a rule without onGoldenRecordMove flags', async () => {
    mockState.match = withScores(matchTo('D', 'G2', {}));
    await resubmit('B');

    expect(reasons(saved('A'))).toEqual(['golden-record-member-moved']);
    expect(links(saved('A'))).toEqual(['Patient/G1']);
  });

  test('merge leaves behind and flags a record with a broken match with the new golden record', async () => {
    mockState.store.A.extension.push({ url: BROKEN, valueReference: { reference: 'Patient/D' } });
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    expect(links(saved('A'))).toEqual(['Patient/G1']);
    expect(flagFields(saved('A'))).toEqual([
      { reason: 'broken-match-prevents-merge', record: 'Patient/D', from: 'Patient/G1', to: 'Patient/G2' },
    ]);
    expect(links(saved('C'))).toEqual(['Patient/G2']);
    expect(links(saved('G1'))).toEqual(['Patient/A']);
    expect(entriesFor('G1')).toHaveLength(1);
  });

  test('records left behind a human-protected member aren\'t matched again', async () => {
    mockState.store.A = patient('A', 'G1', ['C']);
    mockState.store.C = patient('C', 'G1', ['A']);
    const calls = [];
    const match = withScores(matchTo('D', 'G2', MERGE));
    mockState.match = (args) => {
      calls.push(args.sourceResource.id);
      return match(args);
    };
    await resubmit('B');

    expect(calls).toEqual(['B']);
  });

  test('records left behind a human-protected member are only flagged', async () => {
    mockState.store.A = patient('A', 'G1', ['C']);
    mockState.store.C = patient('C', 'G1', ['A']);
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    for (const id of ['A', 'C']) {
      expect(links(saved(id))).toEqual(['Patient/G1']);
      expect(reasons(saved(id))).toEqual(['golden-record-member-moved']);
    }
  });

  test('merge moves human-protected records when autoMatchPatientWithHumanAdjudTag is set', async () => {
    config.set('matching:autoMatchPatientWithHumanAdjudTag', true);
    mockState.store.A.meta.tag.push({ ...HUMAN_ADJUDICATION });
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    expect(links(saved('A'))).toEqual(['Patient/G2']);
    expect(links(saved('C'))).toEqual(['Patient/G2']);
  });

  test('nothing happens to the records left behind without a matched rule, as with the mediator', async () => {
    mockState.match = withScores(matchTo('D', 'G2'));
    await resubmit('B');

    expect(saved('A')).toBeUndefined();
    expect(saved('C')).toBeUndefined();
  });

  test('nothing happens to the records left behind when the record splits off to a new golden record', async () => {
    mockState.match = withScores(noMatch);
    await resubmit('B');

    expect(saved('A')).toBeUndefined();
    expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
  });

  describe('a record already on the golden record the moving record joined', () => {
    const POTENTIAL = { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' };
    const CONFLICT = { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' };
    /** D's own matches, when matched again */
    const matchingD = (dResult) => {
      const match = withScores(matchTo('D', 'G2', MERGE));
      return (args) => (args.sourceResource.id === 'D' ? { ...noMatch(), ...dResult } : match(args));
    };

    test('loses potentialMatches once its only potential match follows onto its golden record', async () => {
      mockState.store.D.meta.tag.push({ ...POTENTIAL });
      memberScores.A = { D: 3 };
      // D is on G2 because it auto-matches B
      mockState.match = matchingD({
        FHIRAutoMatched: { entry: [{ resource: { id: 'B' } }] },
        FHIRPotentialMatches: { entry: [{ resource: { id: 'A' } }] },
        ESMatches: [{ rule: {}, autoMatchResults: [{ _id: 'B', _score: 9 }], potentialMatchResults: [{ _id: 'A', _score: 3 }], conflictsMatchResults: [] }],
      });
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(deletedAfterSave('D:potentialMatches')).toBe(true);
      const transaction = mockState.saved[mockState.saved.length - 1];
      expect(transaction.entry.find((entry) => entry.request.url === 'Patient/D').request.ifMatch).toBe('W/"1"');
    });

    test('loses conflictMatches once the record it auto-matched elsewhere follows onto its golden record', async () => {
      mockState.store.D.meta.tag.push({ ...CONFLICT });
      memberScores.A = { D: 3 };
      mockState.match = matchingD({
        FHIRAutoMatched: { entry: [{ resource: { id: 'B' } }] },
        FHIRConflictsMatches: { entry: [{ resource: { id: 'A' } }] },
        ESMatches: [{ rule: {}, autoMatchResults: [{ _id: 'B', _score: 9 }], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'A', _score: 3 }] }],
      });
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(deletedAfterSave('D:conflictMatches')).toBe(true);
    });

    test('keeps conflictMatches while it auto-matches a record on another golden record', async () => {
      mockState.store.D.meta.tag.push({ ...CONFLICT });
      mockState.store.F = patient('F', 'G4');
      memberScores.A = { D: 3 };
      mockState.match = matchingD({
        FHIRAutoMatched: { entry: [{ resource: { id: 'B' } }] },
        FHIRConflictsMatches: { entry: [{ resource: { id: 'A' } }, { resource: { id: 'F' } }] },
        ESMatches: [{ rule: {}, autoMatchResults: [{ _id: 'B', _score: 9 }], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'A', _score: 3 }, { _id: 'F', _score: 2 }] }],
      });
      await resubmit('B');

      expect(mockState.metaDeletes).not.toContain('D:conflictMatches');
    });

    test('is written once when it is also left behind, being on both golden records', async () => {
      // E auto-matched records on both G1 and G2 when submitted, so it is linked to both
      mockState.store.E = patient('E', 'G1');
      mockState.store.E.link.push({ other: { reference: 'Patient/G2' }, type: 'refer' });
      mockState.store.E.meta.tag.push({ ...POTENTIAL });
      mockState.store.G1 = golden('G1', ['A', 'B', 'C', 'E']);
      mockState.store.G2 = golden('G2', ['D', 'E']);
      memberScores.A = { E: 3 };
      memberScores.E = {};
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      const transaction = mockState.saved[mockState.saved.length - 1];
      expect(transaction.type).toBe('transaction');
      expect(transaction.entry.filter((entry) => entry.request.url === 'Patient/E')).toHaveLength(1);
    });

    test('isn\'t matched again unless it matched a follower', async () => {
      const calls = [];
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        calls.push(args.sourceResource.id);
        return match(args);
      };
      await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(calls).not.toContain('D');
    });
  });

  describe('saving the records that follow', () => {
    test('happens in a transaction after the moving record\'s save, writing each record only if unchanged since read', async () => {
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      await resubmit('B');

      expect(mockState.calls.filter((call) => call.startsWith('save'))).toEqual(['save batch', 'save transaction']);
      const transaction = mockState.saved[1];
      const ifMatch = Object.fromEntries(transaction.entry.map((entry) => [entry.request.url, entry.request.ifMatch]));
      expect(ifMatch).toEqual({
        'Patient/A': 'W/"1"',
        'Patient/C': 'W/"1"',
        // as the moving record's save left them
        'Patient/G1': `W/"${mockState.versions.G1 - 1}"`,
        'Patient/G2': `W/"${mockState.versions.G2 - 1}"`,
      });
    });

    test.each(['B', 'G1', 'G2'])('aren\'t moved or flagged when saving %s with the moving record fails', async (failing) => {
      mockState.applySaves = true;
      mockState.failBatchEntries = [failing];
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(mockState.calls.filter((call) => call.startsWith('save'))).toEqual(['save batch']);
      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expect(links(mockState.store.C)).toEqual(['Patient/G1']);
      expect(operationSummary[0].outcome).toBe('8');
      expect(operationSummary[0].outcomeDesc).toContain(`Patient/${failing}`);
    });

    test('aren\'t moved when a member becomes human-protected meanwhile', async () => {
      mockState.applySaves = true;
      mockState.onCache = () => {
        // a reviewer approves A's auto match while B is being processed
        mockState.store.A = _.cloneDeep(mockState.store.A);
        mockState.store.A.meta.tag.push(HUMAN_ADJUDICATION);
        mockState.versions.A = (mockState.versions.A || 1) + 1;
      };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(mockState.rejected).toHaveLength(1);
      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expect(links(mockState.store.C)).toEqual(['Patient/G1']);
      expect(operationSummary[0].movedRecords).toBeUndefined();
    });

    test('leaves a record updated meanwhile as it is, and moves the others', async () => {
      mockState.applySaves = true;
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        if (args.sourceResource.id === 'A') {
          // A's source system updates it while the moving record is matched
          mockState.store.A = { ...mockState.store.A, name: [{ family: 'New' }] };
          mockState.versions.A = 2;
        }
        return match(args);
      };
      const { operationSummary } = await resubmit('B');

      expect(mockState.rejected).toHaveLength(1);
      expect(mockState.store.A.name).toEqual([{ family: 'New' }]);
      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expect(links(mockState.store.C)).toEqual(['Patient/G2']);
      expect(links(mockState.store.G2).sort()).toEqual(['Patient/B', 'Patient/C', 'Patient/D']);
      expect(links(mockState.store.G1)).toEqual(['Patient/A']);
      expect(operationSummary[0].movedRecords).toEqual(['Patient/C']);
    });

    test('leaves the tags of a record updated meanwhile alone, even when it only loses a tag', async () => {
      mockState.applySaves = true;
      fromB = { C: 4 };
      mockState.store.A.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' });
      const match = withScores(matchTo('D', 'G2', MERGE));
      mockState.match = (args) => {
        if (args.sourceResource.id === 'A') {
          mockState.store.A = { ...mockState.store.A, name: [{ family: 'New' }] };
          mockState.versions.A = 2;
        }
        return match(args);
      };
      const { operationSummary } = await resubmit('B');

      expect(operationSummary[0].movedRecords).toEqual(['Patient/C']);
      expect(mockState.metaDeletes).not.toContain('A:potentialMatches');
      expect(mockState.store.A.name).toEqual([{ family: 'New' }]);
    });

    test('stops when the moving record has left the golden record it joined by the time of a retry', async () => {
      mockState.applySaves = true;
      fromB = { A: 4 };
      mockState.onCache = () => {
        // after the moving record's save, someone moves B from G2 to G9
        mockState.store.G2 = golden('G2', ['D']);
        mockState.versions.G2 = (mockState.versions.G2 || 1) + 1;
        mockState.store.B = { ...mockState.store.B, link: [{ other: { reference: 'Patient/G9' }, type: 'refer' }] };
        mockState.store.G9 = golden('G9', ['B']);
      };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(mockState.rejected).toHaveLength(1);
      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expect(links(mockState.store.G2)).toEqual(['Patient/D']);
      expect(operationSummary[0].movedRecords).toBeUndefined();
    });

    test('gives up after 3 rejections, leaving the records behind as they were but the moving record moved', async () => {
      mockState.applySaves = true;
      mockState.rejectTransactions = 3;
      mockState.match = withScores(() => ({
        ...matchTo('D', 'G2', MERGE)(),
        FHIRConflictsMatches: { entry: [{ resource: _.cloneDeep(mockState.store.A) }] },
      }));
      const { operationSummary } = await resubmit('B');

      expect(mockState.rejected).toHaveLength(3);
      expect(links(mockState.store.B)).toEqual(['Patient/G2']);
      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expect(operationSummary[0].movedRecords).toBeUndefined();
      expect(mockState.metaDeletes).not.toContain('B:conflictMatches');
    });
  });

  describe('a failure in the follow step', () => {
    const POTENTIAL = { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'potentialMatches' };
    const expectMinorFailure = (operationSummary) => {
      expect(operationSummary[0].outcome).toBe('4');
      expect(operationSummary[0].outcomeDesc).toBeTruthy();
    };

    test('isn\'t reported when an attempt that hit it is rejected and the next succeeds', async () => {
      mockState.applySaves = true;
      mockState.rejectTransactions = 1;
      mockState.store.D.meta.tag.push({ ...POTENTIAL });
      memberScores.A = { D: 3 };
      let loadsOfD = 0;
      // loading D fails only the first time
      mockState.failedQueries = { includes: (query) => query === '_id=D' && ++loadsOfD === 1 };
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(mockState.store.A)).toEqual(['Patient/G2']);
      expect(mockState.metaDeletes).toContain('D:potentialMatches');
      expect(operationSummary[0].outcome).toBeUndefined();
    });

    test('doesn\'t replace the description of the moving record\'s own caching failure', async () => {
      mockState.failAllCaching = true;
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(mockState.cacheCalls).toBe(2);
      expect(operationSummary[0].outcome).toBe('8');
      expect(operationSummary[0].outcomeDesc).toBe('An error has occured while caching patient changes into elasticsearch');
    });

    test('loading the records left behind is reported', async () => {
      mockState.failedQueries = ['_id=A,C'];
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(saved('B'))).toEqual(['Patient/G2']);
      expectMinorFailure(operationSummary);
    });

    test('giving up after 3 rejections is reported as a minor failure', async () => {
      mockState.applySaves = true;
      mockState.rejectTransactions = 3;
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expectMinorFailure(operationSummary);
    });

    test('caching the records that followed is reported like caching the moving record', async () => {
      mockState.failCacheCall = 2;
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(operationSummary[0].movedRecords).toEqual(['Patient/A', 'Patient/C']);
      expect(operationSummary[0].outcome).toBe('8');
    });

    test('a record left behind that couldn\'t be matched is reported', async () => {
      memberScores.A = 'error';
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(saved('A')).toBeUndefined();
      expectMinorFailure(operationSummary);
    });

    test('records that couldn\'t be reloaded for a retry are reported', async () => {
      mockState.applySaves = true;
      mockState.rejectTransactions = 1;
      mockState.failedQueries = ['_id=A,C,G2,G1'];
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(mockState.store.A)).toEqual(['Patient/G1']);
      expectMinorFailure(operationSummary);
    });

    test.each([
      ['couldn\'t be loaded', () => { mockState.failedQueries = ['_id=D']; }],
      ['couldn\'t be matched', () => { memberScores.D = 'error'; }],
    ])('a record on the joined golden record that %s is reported', async (description, fail) => {
      mockState.store.D.meta.tag.push({ ...POTENTIAL });
      memberScores.A = { D: 3 };
      fail();
      mockState.match = withScores(matchTo('D', 'G2', MERGE));
      const { operationSummary } = await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(mockState.metaDeletes).not.toContain('D:potentialMatches');
      expectMinorFailure(operationSummary);
    });
  });

  test('the switch can be turned on through the environment, as the string true', async () => {
    config.set('matching:propagateGoldenRecordMoves', 'true');
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    expect(links(saved('A'))).toEqual(['Patient/G2']);
  });

  test('nothing happens when the switch is off', async () => {
    config.set('matching:propagateGoldenRecordMoves', false);
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    expect(saved('A')).toBeUndefined();
    expect(links(saved('G1'))).toEqual(['Patient/A', 'Patient/C']);
  });

  describe('a potential match the merge moved onto the record\'s golden record', () => {
    /** B auto-matches D on G2 with the merge rule, and has potential matches with `potentialIds` */
    const matchWithPotentials = (...potentialIds) => () => ({
      ...matchTo('D', 'G2', MERGE)(),
      FHIRPotentialMatches: { entry: potentialIds.map((id) => ({ resource: _.cloneDeep(mockState.store[id]) })) },
      ESMatches: [{ rule: MERGE, autoMatchResults: [{ _id: 'D' }], potentialMatchResults: potentialIds.map((id) => ({ _id: id })), conflictsMatchResults: [] }],
    });
    const hasPotentialTag = (resource) => resource.meta.tag.some((tag) => tag.code === 'potentialMatches');

    test('becomes an auto match, and the potentialMatches tag is removed', async () => {
      mockState.match = withScores(matchWithPotentials('A'));
      const { operationSummary } = await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(deletedAfterSave('B:potentialMatches')).toBe(true);
      expect(operationSummary[0].FHIRPotentialMatches).toEqual([]);
      expect(operationSummary[0].FHIRAutoMatches.map((entry) => entry.resource.id)).toEqual(['D', 'A']);
      expect(operationSummary[0].ESMatches[0].autoMatchResults.map((hit) => hit._id)).toEqual(['D', 'A']);
    });

    test('keeps the potentialMatches tag while another potential match remains', async () => {
      mockState.store.E = patient('E', 'G3');
      mockState.store.G3 = golden('G3', ['E']);
      mockState.match = withScores(matchWithPotentials('A', 'E'));
      const { operationSummary } = await resubmit('B');

      expect(hasPotentialTag(saved('B'))).toBe(true);
      expect(mockState.metaDeletes).not.toContain('B:potentialMatches');
      expect(operationSummary[0].FHIRPotentialMatches.map((entry) => entry.resource.id)).toEqual(['E']);
    });

    test('stays a potential match when the records left behind are only flagged', async () => {
      mockState.match = withScores(() => ({ ...matchWithPotentials('A')(), matchedRule: FLAG_RULE }));
      await resubmit('B');

      expect(hasPotentialTag(saved('B'))).toBe(true);
      expect(mockState.metaDeletes).not.toContain('B:potentialMatches');
    });
  });

  describe('an auto match the merge moved onto the record\'s golden record', () => {
    // B auto-matches D on G2 best and A, on G1, less well, so A is reported as a conflict
    const matchWithConflictA = () => ({
      ...matchTo('D', 'G2', MERGE)(),
      FHIRConflictsMatches: { entry: [{ resource: _.cloneDeep(mockState.store.A) }] },
      ESMatches: [{ rule: MERGE, autoMatchResults: [{ _id: 'D' }], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'A' }] }],
    });

    test('no longer conflicts, and the conflictMatches tag is removed', async () => {
      mockState.match = withScores(matchWithConflictA);
      const { operationSummary } = await resubmit('B');

      expect(links(saved('A'))).toEqual(['Patient/G2']);
      expect(deletedAfterSave('B:conflictMatches')).toBe(true);
      expect(operationSummary[0].FHIRConflictsMatches).toEqual([]);
      expect(operationSummary[0].ESMatches[0].conflictsMatchResults).toEqual([]);
      expect(operationSummary[0].ESMatches[0].autoMatchResults.map((hit) => hit._id)).toEqual(['D', 'A']);
    });

    test('is listed once when it was also a potential match under another rule', async () => {
      mockState.match = withScores(() => ({
        ...matchWithConflictA(),
        FHIRPotentialMatches: { entry: [{ resource: _.cloneDeep(mockState.store.A) }] },
        ESMatches: [
          { rule: MERGE, autoMatchResults: [{ _id: 'D' }], potentialMatchResults: [{ _id: 'A' }], conflictsMatchResults: [] },
          { rule: {}, autoMatchResults: [], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'A' }] },
        ],
      }));
      const { operationSummary } = await resubmit('B');

      expect(operationSummary[0].FHIRAutoMatches.map((entry) => entry.resource.id)).toEqual(['D', 'A']);
      expect(mockState.metaDeletes).toEqual(expect.arrayContaining(['B:potentialMatches', 'B:conflictMatches']));
    });

    test('keeps the conflictMatches tag on a record with flag reasons', async () => {
      mockState.store.B.extension.push({ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] });
      mockState.match = withScores(matchWithConflictA);
      const resource = _.cloneDeep(mockState.store.B);
      delete resource.link;
      resource.meta = {};
      await submit(resource);

      expect(hasConflictTag(saved('B'))).toBe(true);
      expect(mockState.metaDeletes).not.toContain('B:conflictMatches');
    });
  });

  test('a human-protected record that matches elsewhere moves nobody', async () => {
    mockState.store.A = patient('A', 'G1', ['B']);
    mockState.store.B = patient('B', 'G1', ['A']);
    mockState.match = withScores(matchTo('D', 'G2', MERGE));
    await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G1']);
    expect(saved('A')).toBeUndefined();
    expect(saved('C')).toBeUndefined();
  });
});

describe('the audit event', () => {
  const auditedAs = (operationSummary, name) => matchMixin.createAddPatientAudEvent(operationSummary, { ip: '127.0.0.1' })
    .entry[0].resource.entity.filter((entity) => entity.name === name).map((entity) => entity.what.reference);

  test('records the records left behind that were flagged', async () => {
    mockState.match = matchTo('D', 'G2');
    const { operationSummary } = await resubmit('B');

    expect(auditedAs(operationSummary, 'flaggedRecord')).toEqual(['Patient/A', 'Patient/C']);
  });

  test('records a human-protected record flagged for matching elsewhere', async () => {
    mockState.match = matchTo('D', 'G2');
    const { operationSummary } = await resubmit('A');

    expect(auditedAs(operationSummary, 'flaggedRecord')).toEqual(['Patient/A']);
  });

  test('records no flags when nothing was flagged', async () => {
    mockState.match = matchTo('A', 'G1');
    const { operationSummary } = await resubmit('B');

    expect(auditedAs(operationSummary, 'flaggedRecord')).toEqual([]);
  });
});

describe('a resubmitted record with no match', () => {
  test('moves to a new golden record when its current golden record lists no members', async () => {
    // HAPI drops an empty link array, so a golden record whose members were all removed has no link at all
    mockState.store.E = patient('E', 'G3');
    mockState.store.G3 = golden('G3', []);
    delete mockState.store.G3.link;
    mockState.match = noMatch;
    await resubmit('E');

    expect(links(saved('E'))).toEqual(['Patient/NEWGOLDEN']);
  });
});

describe('when matching fails', () => {
  test('a submission fails without creating a golden record or saving the record', async () => {
    mockState.match = () => ({ ...noMatch(), error: new Error('search engine unavailable') });
    const resource = { resourceType: 'Patient', id: 'N', identifier: [{ system: 'http://clientregistry.org/openmrs', value: 'N' }] };
    const err = await new Promise((resolve) => matchMixin.addPatient('openmrs', { entry: [{ resource }] }, resolve));

    expect(err).toBeTruthy();
    expect(saved('N')).toBeUndefined();
    expect(saved('NEWGOLDEN')).toBeUndefined();
  });
});

describe('a human-protected record', () => {
  test('that auto-matches another golden record keeps its links and is flagged', async () => {
    mockState.match = matchTo('D', 'G2');
    const { headers } = await resubmit('A');

    const a = saved('A');
    expect(links(a)).toEqual(['Patient/G1']);
    expect(hasConflictTag(a)).toBe(true);
    expect(flagFields(a)).toEqual([
      { reason: 'confirmed-record-matches-elsewhere', record: 'Patient/A', from: 'Patient/G1', to: 'Patient/G2' },
    ]);
    expect(saved('G2')).toBeUndefined();
    expect(headers.CRUID).toEqual(['Patient/G1']);
  });

  test('protected by a confirmed match, with no auto match, stays on its golden record without creating a new one', async () => {
    mockState.match = noMatch;
    const { headers } = await resubmit('A');

    expect(links(saved('A'))).toEqual(['Patient/G1']);
    expect(saved('NEWGOLDEN')).toBeUndefined();
    expect(headers.CRUID).toEqual(['Patient/G1']);
  });

  test('protected by the humanAdjudication tag, with no auto match, stays on its golden record without creating a new one', async () => {
    mockState.store.B.meta.tag.push({ ...HUMAN_ADJUDICATION });
    mockState.match = noMatch;
    const { headers } = await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G1']);
    expect(saved('NEWGOLDEN')).toBeUndefined();
    expect(headers.CRUID).toEqual(['Patient/G1']);
  });

  test('with the humanAdjudication tag but no golden record joins the golden record it auto-matches', async () => {
    mockState.store.P = patient('P', null);
    mockState.store.P.meta.tag.push({ ...HUMAN_ADJUDICATION });
    mockState.match = matchTo('D', 'G2');
    await resubmit('P');

    expect(links(saved('P'))).toEqual(['Patient/G2']);
    expect(flagFields(saved('P'))).toEqual([]);
  });

  test('stays flagged when re-matching finds no conflict', async () => {
    mockState.store.A.extension.push({ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] });
    mockState.store.A.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' });
    mockState.match = matchTo('C', 'G1');
    await resubmit('A');

    const a = saved('A');
    expect(a.meta.tag.filter((tag) => tag.code === 'conflictMatches')).toHaveLength(1);
    expect(reasons(a)).toEqual(['golden-record-member-moved']);
    expect(a.extension.filter((ext) => ext.url === CONFIRMED)).toHaveLength(1);
  });
});

describe('a new record', () => {
  test('does not keep confirmed matches or flag reasons sent by its source system', async () => {
    const resource = patient('P', null, ['A']);
    resource.extension.push({ url: FLAG, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] });
    mockState.match = matchTo('A', 'G1');
    await submit(resource);

    const p = saved('P');
    expect(links(p)).toEqual(['Patient/G1']);
    expect(p.extension.filter((ext) => ext.url === CONFIRMED || ext.url === FLAG)).toEqual([]);
    expect(hasConflictTag(p)).toBe(false);
  });
});

describe('registry tags sent by a source system', () => {
  test('are not kept on a new record', async () => {
    const resource = patient('P', null);
    resource.meta.tag.push({ ...HUMAN_ADJUDICATION });
    resource.meta.tag.push({ system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' });
    mockState.match = matchTo('A', 'G1');
    await submit(resource);

    const tags = saved('P').meta.tag.map((tag) => tag.code);
    expect(tags).not.toContain('humanAdjudication');
    expect(tags).not.toContain('conflictMatches');
    expect(tags).toContain('openmrs');
  });

  test.each([
    'http://openclientregistry.org/fhir/clientid',
    'http://openclientregistry.org/fhir/tag/csv',
  ])('do not protect a record on its next submission through a humanAdjudication code under %s', async (system) => {
    const resource = _.cloneDeep(mockState.store.B);
    delete resource.link;
    resource.meta = { tag: [{ system, code: 'humanAdjudication' }] };
    mockState.match = matchTo('A', 'G1');
    await submit(resource);
    mockState.store.B = saved('B');
    mockState.saved = [];

    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G2']);
  });

  test('do not protect a resubmitted record', async () => {
    const resource = _.cloneDeep(mockState.store.B);
    delete resource.link;
    resource.meta = { tag: [{ ...HUMAN_ADJUDICATION }] };
    mockState.match = matchTo('D', 'G2');
    await submit(resource);

    const b = saved('B');
    expect(links(b)).toEqual(['Patient/G2']);
    expect(b.meta.tag.map((tag) => tag.code)).not.toContain('humanAdjudication');
  });

  test('do not remove the registry tags already on a resubmitted record', async () => {
    mockState.store.B.meta.tag.push({ ...HUMAN_ADJUDICATION });
    mockState.match = matchTo('A', 'G1');
    const resource = _.cloneDeep(mockState.store.B);
    delete resource.link;
    resource.meta = { tag: [{ system: 'http://example.org/source-tag', code: 'source' }] };
    await submit(resource);

    expect(saved('B').meta.tag.map((tag) => tag.code)).toEqual(expect.arrayContaining(['source', 'humanAdjudication', 'openmrs']));
  });
});

describe('with autoMatchPatientWithHumanAdjudTag', () => {
  beforeEach(() => {
    config.set('matching:autoMatchPatientWithHumanAdjudTag', true);
  });

  test('a confirmed record that auto-matches elsewhere moves', async () => {
    mockState.match = matchTo('D', 'G2');
    await resubmit('A');

    expect(links(saved('A'))).toEqual(['Patient/G2']);
    expect(links(saved('G1'))).not.toContain('Patient/A');
  });

  test('records left behind are not flagged', async () => {
    mockState.match = matchTo('D', 'G2');
    await resubmit('B');

    expect(links(saved('B'))).toEqual(['Patient/G2']);
    expect(saved('A')).toBeUndefined();
    expect(saved('C')).toBeUndefined();
  });

  test('a confirmed record that splits off is removed from its old golden record', async () => {
    mockState.match = noMatch;
    await resubmit('A');

    expect(links(saved('A'))).toEqual(['Patient/NEWGOLDEN']);
    expect(links(saved('G1'))).not.toContain('Patient/A');
  });
});

describe('removing match issue tags', () => {
  const addPatient = (resource) => new Promise((resolve) => {
    matchMixin.addPatient('openmrs', { entry: [{ resource }] }, (err, bundle, headers, operationSummary) => resolve({ err, operationSummary }));
  });
  const auditOf = (operationSummary) => matchMixin.createAddPatientAudEvent(operationSummary, { ip: '127.0.0.1' }).entry[0].resource;

  test('removes the potential and conflict match tags from a resubmitted record without match issues', async () => {
    mockState.match = noMatch;
    await resubmit('B');
    expect(mockState.metaDeletes).toEqual(['B:potentialMatches', 'B:conflictMatches']);
  });

  test('does not try to remove tags from a new record, which is not stored yet', async () => {
    mockState.match = noMatch;
    await submit(patient('N'));
    expect(mockState.metaDeletes).toEqual([]);
  });

  test('a tag that cannot be removed still saves the record and records a minor failure on its AuditEvent', async () => {
    mockState.match = noMatch;
    mockState.failedMetaDeletes = ['potentialMatches'];
    const resource = _.cloneDeep(mockState.store.B);
    delete resource.link;
    resource.meta = {};
    const { err, operationSummary } = await addPatient(resource);

    expect(err).toBe(false);
    expect(saved('B')).toBeDefined();
    expect(auditOf(operationSummary)).toMatchObject({
      outcome: '4',
      outcomeDesc: 'The potentialMatches tag could not be removed from Patient/B: $meta-delete on Patient/B returned 503',
    });
  });

  test('reprocessing keeps going, leaving the require-reprocess tag for the next run, when it cannot be removed', async () => {
    mockState.match = noMatch;
    mockState.failedMetaDeletes = ['require-reprocess'];
    mockState.store.B.meta.tag.push({ system: 'http://openclientregistry.org/fhir/require-reprocess', code: 'require-reprocess' });
    matchMixin.reprocessPatients();
    await new Promise((settle) => setTimeout(settle, 100));
    expect(mockState.metaDeletes).toContain('B:require-reprocess');
  });
});

describe('reprocessPatients', () => {
  const REPROCESS = { system: 'http://openclientregistry.org/fhir/require-reprocess', code: 'require-reprocess' };
  /** @returns 'resolved', 'rejected', or 'pending' if `promise` hasn't settled within `ms` */
  const outcome = (promise, ms = 1000) => Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    new Promise((settle) => setTimeout(() => settle('pending'), ms)),
  ]);
  const reprocessed = () => mockState.metaDeletes.filter((call) => call.endsWith(':require-reprocess'));

  beforeEach(() => {
    mockState.match = noMatch;
  });

  test('resolves once every tagged patient has been reprocessed', async () => {
    mockState.store.B.meta.tag.push({ ...REPROCESS });
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    expect(reprocessed()).toEqual(['B:require-reprocess']);
  });

  test('a run that finds no tagged patients does not stop the next run', async () => {
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    mockState.store.B.meta.tag.push({ ...REPROCESS });
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    expect(reprocessed()).toEqual(['B:require-reprocess']);
  });

  test('a tagged patient without a source system is skipped and the others are still reprocessed', async () => {
    const orphan = patient('X');
    orphan.meta.tag = [{ ...REPROCESS }];
    mockState.store = { X: orphan, ...mockState.store };
    mockState.store.B.meta.tag.push({ ...REPROCESS });
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    expect(reprocessed()).toEqual(['B:require-reprocess']);

    // and the next run isn't blocked
    mockState.metaDeletes = [];
    mockState.store.D.meta.tag.push({ ...REPROCESS });
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    expect(reprocessed()).toEqual(['B:require-reprocess', 'D:require-reprocess']);
  });

  test('a failed search ends the run without stopping the next one', async () => {
    mockState.failedQueries = ['_tag=require-reprocess'];
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');

    mockState.failedQueries = [];
    mockState.store.B.meta.tag.push({ ...REPROCESS });
    expect(await outcome(matchMixin.reprocessPatients())).toBe('resolved');
    expect(reprocessed()).toEqual(['B:require-reprocess']);
  });
});
