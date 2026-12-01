'use strict';
/**
 * Tests how `addPatient` re-matches a resubmitted record: human protection, flagging records left behind, and the
 * golden records it saves. FHIR is replaced by an in-memory store and matching by a stubbed result.
 */
const _ = require('lodash');

const mockClone = (value) => JSON.parse(JSON.stringify(value));
const mockState = { store: {}, saved: [], match: null, failedQueries: [], metaDeletes: [], failedMetaDeletes: [] };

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
          entry.push({ resource: mockClone(patient), search: { mode: 'match' } });
          for (const link of patient.link || []) {
            entry.push({ resource: mockClone(store[link.other.reference.split('/')[1]]), search: { mode: 'include' } });
          }
        }
      }
      return callback({ entry }, 200);
    }
    const ids = query.substring(4).split('&')[0].split(',');
    return callback({
      entry: ids.filter((id) => store[id]).map((id) => ({ resource: mockClone(store[id]), search: { mode: 'match' } })),
    }, 200);
  },
  saveResource: ({ resourceData }, callback) => {
    mockState.saved.push(mockClone(resourceData));
    callback(null, {
      entry: resourceData.entry.map((entry) => ({ response: { status: '200 OK', location: `${entry.request.url}/_history/1`, etag: '1' } })),
    });
  },
  '$meta-delete': ({ resourceID, resourceParameters }) => {
    const code = resourceParameters.parameter[0].valueMeta.tag.code;
    mockState.metaDeletes.push(`${resourceID}:${code}`);
    if (mockState.failedMetaDeletes.includes(code)) {
      return Promise.reject(Object.assign(new Error(`$meta-delete on Patient/${resourceID} returned 503`), { statusCode: 503 }));
    }
    return Promise.resolve();
  },
  createGoldenRecord: () => ({ id: 'NEWGOLDEN', resourceType: 'Patient', meta: { tag: [] } }),
}));
jest.mock('../lib/esMatching', () => ({
  performMatch: (args, callback) => callback(mockState.match()),
}));
jest.mock('../lib/tools/cacheFHIR', () => ({
  fhir2ES: (args, callback) => callback(null),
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
const matchTo = (recordId, goldenId) => () => ({
  error: false,
  FHIRAutoMatched: { entry: [{ resource: _.cloneDeep(mockState.store[recordId]) }] },
  FHIRPotentialMatches: { entry: [] },
  FHIRConflictsMatches: { entry: [] },
  ESMatches: [],
  matchedGoldenRecords: { entry: [{ resource: _.cloneDeep(mockState.store[goldenId]) }] },
});

/** Submits `resource` as a source system would and expects it to succeed. */
const submit = async (resource) => {
  const result = await new Promise((resolve) => {
    matchMixin.addPatient('openmrs', { entry: [{ resource }] }, (err, bundle, headers) => resolve({ err, headers }));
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
  config.set('matching:autoMatchPatientWithHumanAdjudTag', false);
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
