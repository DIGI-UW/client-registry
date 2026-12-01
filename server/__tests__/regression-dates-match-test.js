'use strict';
/**
 * Pins the timestamps written on audit events, provenance, CSV document references and submitted patients. They are
 * checked at an evening time, which shows whether the hour is written in 12- or 24-hour form. The clock is fixed by replacing `Date`,
 * and expectations are built in local time, so these pass in any time zone.
 */
const mockClone = (value) => JSON.parse(JSON.stringify(value));
const mockState = { store: {}, saved: [], goldenCounter: 0 };

jest.mock('../lib/fhir', () => () => ({
  getResource({ resource, id, query }, callback) {
    const store = mockState.store;
    if (id) {
      return store[id] ? callback(mockClone(store[id]), 200) : callback({ resourceType: 'OperationOutcome' }, 404);
    }
    if (resource === 'DocumentReference') {
      return callback({ resourceType: 'Bundle', entry: [] }, 200);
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
      return callback({ resourceType: 'Bundle', entry }, 200);
    }
    const ids = query.replace('_id=', '').split('&')[0].split(',').map((ref) => ref.replace('Patient/', ''));
    return callback({
      resourceType: 'Bundle',
      entry: [...new Set(ids)].filter((key) => store[key]).map((key) => ({ resource: mockClone(store[key]), search: { mode: 'match' } })),
    }, 200);
  },
  saveResource({ resourceData }, callback) {
    mockState.saved.push(mockClone(resourceData));
    for (const entry of resourceData.entry) {
      if (entry.resource && entry.resource.resourceType === 'Patient') {
        mockState.store[entry.resource.id] = mockClone(entry.resource);
      }
    }
    callback(null, {
      entry: resourceData.entry.map((entry) => ({ response: { status: '200 OK', location: `${entry.request.url}/_history/1`, etag: '1' } })),
    });
  },
  '$meta-delete': () => Promise.resolve(),
  createGoldenRecord() {
    mockState.goldenCounter++;
    return { id: `golden${mockState.goldenCounter}`, resourceType: 'Patient', meta: { tag: [{ code: '5c827da5-4858-4f3d-a50c-62ece001efea' }] } };
  },
}));
jest.mock('../lib/esMatching', () => ({
  performMatch: (args, callback) => callback({
    error: false,
    FHIRAutoMatched: { entry: [] },
    FHIRPotentialMatches: { entry: [] },
    FHIRConflictsMatches: { entry: [] },
    ESMatches: [],
    matchedGoldenRecords: { entry: [] },
  }),
}));
jest.mock('../lib/tools/cacheFHIR', () => ({
  fhir2ES: (args, callback) => callback(null),
}));

const supertest = require('supertest');
const express = require('express');
const matchMixin = require('../lib/mixins/matchMixin');
const matchRoutes = require('../lib/routes/match');

const app = express();
app.use(express.json());
app.use('/', matchRoutes);

const RealDate = Date;
/** Makes `new Date()`, `Date.now()` and anything built on them report `ms`. */
const fixClock = (ms) => {
  global.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) {
        super(ms);
      } else {
        super(...args);
      }
    }

    static now() {
      return ms;
    }
  };
};
const pad = (value) => String(value).padStart(2, '0');
/** @returns the local UTC offset at `ms` as `+HH:MM` */
const offsetAt = (ms) => {
  const minutes = -new RealDate(ms).getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `${minutes >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};
const AFTERNOON = new RealDate(2021, 2, 4, 21, 5, 7, 123).getTime();
// The recorded/date stamps write the hour in 12-hour form without AM/PM, so 21:05 is written as 09:05.
const AFTERNOON_STAMP = `2021-03-04T09:05:07.123${offsetAt(AFTERNOON)}`;

const CSV_TAG_SYSTEM = 'http://openclientregistry.org/fhir/tag/csv';
const CLIENT_TAG_SYSTEM = 'http://openclientregistry.org/fhir/clientid';
const REQ = { ip: '::ffff:10.0.0.7' };

const savedResources = (resourceType) => mockState.saved
  .flatMap((bundle) => bundle.entry)
  .map((entry) => entry.resource)
  .filter((resource) => resource && resource.resourceType === resourceType);
const submit = (resource) => new Promise((resolve) => {
  matchMixin.addPatient('openmrs', { entry: [{ resource }] }, (err) => resolve(err));
});
const newPatient = (id, tags = []) => ({
  resourceType: 'Patient',
  id,
  identifier: [{ system: 'http://clientregistry.org/openmrs', value: id }],
  meta: { tag: tags },
});

beforeEach(() => {
  mockState.store = {};
  mockState.saved = [];
});
afterEach(() => {
  global.Date = RealDate;
});

describe('createAddPatientAudEvent', () => {
  test('stamps recorded with the local date, time to the millisecond and a +HH:MM offset', () => {
    fixClock(AFTERNOON);
    const bundle = matchMixin.createAddPatientAudEvent([{ action: 'create', cruid: [] }], REQ);
    expect(bundle.entry).toHaveLength(1);
    expect(bundle.entry[0].resource.recorded).toBe(AFTERNOON_STAMP);
    expect(bundle.entry[0].resource.agent[0].network.address).toBe('10.0.0.7');
  });
});

describe('addPatient', () => {
  test('sets meta.lastUpdated in local 24-hour time when it tags the submitting client', async () => {
    fixClock(AFTERNOON);
    expect(await submit(newPatient('p1'))).toBe(false);
    const [patient] = savedResources('Patient').filter((resource) => resource.id === 'p1');
    expect(patient.meta.lastUpdated).toBe(`2021-03-04T21:05:07.123${offsetAt(AFTERNOON)}`);
  });

  test('leaves meta.lastUpdated alone when the client tag is already there', async () => {
    fixClock(AFTERNOON);
    const submitted = newPatient('p2', [{ system: CLIENT_TAG_SYSTEM, code: 'openmrs' }]);
    expect(await submit(submitted)).toBe(false);
    const [patient] = savedResources('Patient').filter((resource) => resource.id === 'p2');
    expect(patient.meta.lastUpdated).toBeUndefined();
  });

  test('dates the DocumentReference it creates for a new CSV upload', async () => {
    fixClock(AFTERNOON);
    await submit(newPatient('p3', [{ system: CSV_TAG_SYSTEM, code: 'csv-docref', display: 'upload.csv' }]));
    const [docRef] = savedResources('DocumentReference');
    expect(docRef).toMatchObject({ id: 'csv-docref', description: 'upload.csv', date: AFTERNOON_STAMP });
  });

  test('stamps the Provenance for a new CSV patient', async () => {
    fixClock(AFTERNOON);
    await submit(newPatient('p4', [{ system: CSV_TAG_SYSTEM, code: 'csv-new', display: 'new.csv' }]));
    const provenance = savedResources('Provenance');
    expect(provenance).toHaveLength(1);
    expect(provenance[0]).toMatchObject({ target: 'Patient/p4/_history/1', recorded: AFTERNOON_STAMP });
  });

  test('stamps the Provenance for a resubmitted CSV patient', async () => {
    await submit(newPatient('p5', [{ system: CSV_TAG_SYSTEM, code: 'csv-update', display: 'update.csv' }]));
    mockState.saved = [];
    fixClock(AFTERNOON);
    await submit(newPatient('p5', [{ system: CSV_TAG_SYSTEM, code: 'csv-update', display: 'update.csv' }]));
    const provenance = savedResources('Provenance');
    expect(provenance).toHaveLength(1);
    expect(provenance[0]).toMatchObject({ target: [{ reference: 'Patient/p5/_history/1' }], recorded: AFTERNOON_STAMP });
  });
});

describe('createCSVUploadAudEvent', () => {
  test('stamps recorded on the AuditEvent it creates for a CSV upload', async () => {
    jest.useFakeTimers('legacy');
    try {
      fixClock(AFTERNOON);
      const auditBundle = { resourceType: 'Bundle', type: 'batch', entry: [] };
      await matchMixin.createCSVUploadAudEvent({
        csvCode: 'csv-audit',
        submittedResource: { resourceType: 'Patient', id: 'p6' },
        FHIRAutoMatches: [],
        FHIRPotentialMatches: [],
        FHIRConflictsMatches: [],
        ESMatches: [],
        cruid: [],
      }, auditBundle, REQ);
      expect(auditBundle.entry).toHaveLength(1);
      expect(auditBundle.entry[0].resource.recorded).toBe(AFTERNOON_STAMP);
      // the event is saved on a delay
      jest.runOnlyPendingTimers();
      expect(savedResources('AuditEvent')[0].recorded).toBe(AFTERNOON_STAMP);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('match routes', () => {
  test('break-match stamps recorded on its AuditEvent', async () => {
    mockState.store.A = { resourceType: 'Patient', id: 'A', link: [{ other: { reference: 'Patient/G1' }, type: 'refer' }] };
    mockState.store.B = { resourceType: 'Patient', id: 'B', link: [{ other: { reference: 'Patient/G1' }, type: 'refer' }] };
    mockState.store.G1 = {
      resourceType: 'Patient',
      id: 'G1',
      meta: { tag: [{ code: '5c827da5-4858-4f3d-a50c-62ece001efea' }] },
      link: [{ other: { reference: 'Patient/A' }, type: 'seealso' }, { other: { reference: 'Patient/B' }, type: 'seealso' }],
    };
    fixClock(AFTERNOON);
    const res = await supertest(app).post('/break-match?username=tester').send(['Patient/A']);
    expect(res.statusCode).toBe(200);
    const audits = savedResources('AuditEvent');
    expect(audits.length).toBeGreaterThan(0);
    for (const audit of audits) {
      expect(audit.recorded).toBe(AFTERNOON_STAMP);
    }
  });

  test('unbreak-match stamps recorded on its AuditEvent', async () => {
    fixClock(AFTERNOON);
    const res = await supertest(app).post('/unbreak-match?username=tester').send([{ id1: 'Patient/A' }]);
    expect(res.statusCode).toBe(400);
    const audits = savedResources('AuditEvent');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ recorded: AFTERNOON_STAMP, agent: [{ altId: 'tester' }] });
  });
});
