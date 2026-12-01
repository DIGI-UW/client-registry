'use strict';
/**
 * Tests the responses lib/routes/fhir.js gives to Patient writes and bundle submissions. Matching and the FHIR server
 * are replaced by stubs, so each test sets what `addPatient` reports, and the FHIR server accepts any other resources.
 */
const mockState = { addPatient: null, create: null };

jest.mock('../lib/mixins/matchMixin', () => ({
  addPatient: (clientID, bundle, callback) => mockState.addPatient(clientID, bundle, callback),
  createAddPatientAudEvent: () => ({ resourceType: 'Bundle', type: 'batch', entry: [] }),
  createCSVUploadAudEvent: () => Promise.resolve(),
}));
jest.mock('../lib/fhir', () => () => ({
  saveResource: (args, callback) => callback(null),
  // answers asynchronously, like the real FHIR server, so an error in the route's callback isn't caught by express
  create: (bundle, callback) => (mockState.create
    ? mockState.create(bundle, callback)
    : setImmediate(() => callback(201, null, {}, TRANSACTION_RESPONSE))),
}));
const TRANSACTION_RESPONSE = {
  resourceType: 'Bundle',
  type: 'transaction-response',
  entry: [{ response: { status: '201 Created', location: 'Observation/o1/_history/1' } }],
};

const supertest = require('supertest');
const express = require('express');
const route = require('../lib/routes/fhir');

const app = express();
app.use(express.json());
app.use('/', route);

const PATIENT = { resourceType: 'Patient', identifier: [{ system: 'http://clientregistry.org/openmrs', value: '1' }] };
const savedEntry = (id, version) => ({ response: { status: '201 Created', location: `Patient/${id}/_history/${version}`, etag: `${version}` } });
const saved = ({ id = 'p1', cruid = 'g1' } = {}) => (clientID, bundle, callback) => callback(
  false,
  { entry: [savedEntry(id, 1)] },
  { patientID: [`Patient/${id}`], CRUID: [`Patient/${cruid}`] },
  [],
);

beforeEach(() => {
  mockState.create = null;
  mockState.addPatient = saved();
});

describe('a Patient create or update', () => {
  test('returns the patient with its bare id', async () => {
    const res = await supertest(app).post('/Patient').set('x-openhim-clientid', 'openmrs').send(PATIENT);
    expect(res.body.id).toBe('p1');
    expect(res.headers.location).toBe('Patient/p1');
  });

  test('returns the golden record id as a meta.tag as well as the LocationCRUID header', async () => {
    const res = await supertest(app).put('/Patient/p1').set('x-openhim-clientid', 'openmrs')
      .send({ ...PATIENT, meta: { tag: [{ system: 'http://openclientregistry.org/fhir/cruid', code: 'old' }] } });
    expect(res.headers.locationcruid).toBe('Patient/g1');
    expect(res.body.meta.tag).toEqual([
      { system: 'http://openclientregistry.org/fhir/cruid', code: 'g1', display: 'Client Registry Unique ID (golden record)' },
    ]);
  });

  test('that fails returns an OperationOutcome', async () => {
    mockState.addPatient = (clientID, bundle, callback) => callback(true, { entry: [savedEntry('p1', 1)] }, { patientID: [], CRUID: [] }, []);
    const res = await supertest(app).post('/Patient').set('x-openhim-clientid', 'openmrs').send(PATIENT);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'processing', diagnostics: 'Error adding patient to the client registry' }],
    });
  });
});

describe('a bundle submission', () => {
  const bundle = (...resources) => ({ resourceType: 'Bundle', type: 'transaction', entry: resources.map((resource) => ({ resource })) });

  test('with only Patients returns 200', async () => {
    const res = await supertest(app).post('/').set('x-openhim-clientid', 'openmrs').send(bundle(PATIENT));
    expect(res.status).toBe(200);
    expect(res.body.entry).toEqual([savedEntry('p1', 1)]);
  });

  test('without Patients, that the FHIR wrapper rejects, returns why as an OperationOutcome', async () => {
    // as lib/fhir.js create does for a bundle that isn't a transaction or batch
    mockState.create = (bundle, callback) => callback(400, Object.assign(new Error("Bundles must of type 'transaction' or 'batch'"), { response: { status: 400 } }));
    const res = await supertest(app).post('/').set('x-openhim-clientid', 'openmrs').send(bundle({ resourceType: 'Observation' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ resourceType: 'OperationOutcome', issue: [{ diagnostics: "Bundles must of type 'transaction' or 'batch'" }] });
  });

  test.each([
    ['only requests', []],
    ['Patients and requests', [{ resource: PATIENT }]],
  ])('with entries that have no resource (%s) is rejected before anything is saved', async (label, entries) => {
    let matched = false;
    mockState.addPatient = (...args) => { matched = true; saved()(...args); };
    const res = await supertest(app).post('/').set('x-openhim-clientid', 'openmrs').send({
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [...entries, { request: { method: 'DELETE', url: 'Observation/o1' } }],
    });
    expect(res.status).toBe(400);
    expect(res.body.resourceType).toBe('OperationOutcome');
    expect(matched).toBe(false);
  });

  test('without Patients returns the FHIR server response for its resources', async () => {
    const res = await supertest(app).post('/').set('x-openhim-clientid', 'openmrs').send(bundle({ resourceType: 'Observation' }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual(TRANSACTION_RESPONSE);
  });
});
