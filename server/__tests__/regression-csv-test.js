'use strict';
/**
 * Pins the CSV upload listing and the XLSX import report built by routes/csv.js. FHIR is replaced by an in-memory
 * store. The route writes reports to gui/tmp, which loading lib/app.js empties, so that directory is redirected to a
 * private temporary one that other test files cannot touch.
 */
const mockStore = { documentReferences: [], auditEvents: {}, queries: [] };

const mockTmp = { dir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'csv-report-')) };
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const guiTmp = require('path').join(require.resolve('../lib/routes/csv'), '../../../gui/tmp');
  const redirect = (file) => (typeof file === 'string' && require('path').resolve(file).startsWith(guiTmp)
    ? require('path').join(mockTmp.dir, require('path').resolve(file).slice(guiTmp.length))
    : file);
  return {
    ...actual,
    existsSync: (file) => actual.existsSync(redirect(file)),
    mkdirSync: (file) => actual.mkdirSync(redirect(file), { recursive: true }),
    createWriteStream: (file, ...args) => actual.createWriteStream(redirect(file), ...args),
    unlinkSync: (file) => actual.unlinkSync(redirect(file)),
  };
});
jest.mock('../lib/fhir', () => () => ({
  getResource({ resource, id, query }, callback) {
    if (resource === 'DocumentReference') {
      return callback({ resourceType: 'Bundle', entry: mockStore.documentReferences.map((resource) => ({ resource })) });
    }
    if (id) {
      return callback(mockStore.auditEvents[id] || { resourceType: 'OperationOutcome' });
    }
    mockStore.queries.push(query);
    const ids = query.replace('_id=', '').split(',');
    return callback({
      resourceType: 'Bundle',
      entry: ids.filter((key) => mockStore.auditEvents[key]).map((key) => ({ resource: mockStore.auditEvents[key] })),
    });
  },
}));

const fs = require('fs');
const path = require('path');
const supertest = require('supertest');
const express = require('express');
const ExcelJS = require('exceljs');
const csvRoutes = require('../lib/routes/csv');

const app = express();
app.use('/csv', csvRoutes);

const REPORT_EXTENSION = 'http://openclientregistry.org/fhir/extension/csvauditreport';

// The route deletes each report two minutes after sending it; capture that instead of waiting
let cleanups = [];
const realSetTimeout = global.setTimeout;
beforeEach(() => {
  cleanups = [];
  mockStore.queries = [];
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay, ...args) => {
    if (delay === 120000) {
      cleanups.push(fn);
      return 0;
    }
    return realSetTimeout(fn, delay, ...args);
  });
});
afterEach(() => {
  for (const cleanup of cleanups) {
    cleanup();
  }
  jest.restoreAllMocks();
});
afterAll(() => {
  fs.rmSync(mockTmp.dir, { recursive: true, force: true });
});

const entity = (patient, matches, cruid) => ({
  what: { reference: `Patient/${patient.id}` },
  name: 'submittedResource',
  detail: [
    { type: 'submittedPatient', valueString: JSON.stringify(patient) },
    { type: 'match', valueString: JSON.stringify(matches) },
    ...(cruid ? [{ type: 'CRUID', valueString: cruid }] : []),
  ],
});
const SUBMITTED = {
  resourceType: 'Patient',
  id: 'S1',
  meta: {
    lastUpdated: '2021-03-04T09:05:07.123+03:00',
    tag: [{ system: 'http://openclientregistry.org/fhir/clientid', code: 'openmrs' }],
  },
  identifier: [
    { system: 'http://openclientregistry.org/fhir/sourceid', value: 'SRC-1' },
    { system: 'http://clientregistry.org/nationalid', value: 'NID-1' },
  ],
  name: [{ given: ['John', 'Paul'], family: 'Doe' }, { family: 'Smith' }],
  gender: 'male',
  birthDate: '1990-01-02',
  telecom: [{ system: 'phone', value: '111' }, { system: 'phone', value: '222' }, { system: 'email', value: 'a@b.c' }],
  address: [{ type: 'physical', line: ['1 Main St', 'Apt 2'], city: 'Kampala', country: 'UG' }, { text: 'PO Box 5' }],
};
const AUTO = {
  resourceType: 'Patient',
  id: 'M1',
  link: [{ other: { reference: 'Patient/G1' }, type: 'refer' }],
  name: [{ given: ['Jon'], family: 'Doe' }],
  address: [{ city: 'Gulu' }],
};
const POTENTIAL = { resourceType: 'Patient', id: 'P1', gender: 'female', telecom: [{ system: 'phone', value: '333' }] };

/** @returns each row of `sheet` as an array of cell values, ignoring ExcelJS's unused index 0 */
const rows = (sheet) => {
  const values = [];
  sheet.eachRow({ includeEmpty: true }, (row) => values.push(row.values.slice(1)));
  return values;
};
/** @returns where the report at `url` was actually written */
const reportPath = (url) => path.join(mockTmp.dir, url.replace('/crux/tmp/', ''));
const getReport = async (id) => {
  const res = await supertest(app).get(`/csv/getCSVReport/${id}`);
  expect(res.statusCode).toBe(200);
  expect(res.text).toMatch(new RegExp(`^/crux/tmp/${id}-[A-Za-z0-9_-]{10}\\.xlsx$`));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(reportPath(res.text));
  return { res, workbook };
};

describe('GET /csv/getCSVUpload', () => {
  test('lists each CSV DocumentReference with a name-based UUID v5 for its report', async () => {
    mockStore.documentReferences = [
      { resourceType: 'DocumentReference', id: 'csv-1', description: 'first.csv', date: '2021-03-04T09:05:07.123+03:00' },
      { resourceType: 'DocumentReference', id: 42, description: 'second.csv' },
    ];
    const res = await supertest(app).get('/csv/getCSVUpload');
    expect(res.statusCode).toBe(200);
    // reportId must equal the AuditEvent id matchMixin derives from the same CSV code
    expect(res.body).toEqual([
      { uuid: 'csv-1', reportId: 'c50dba32-5525-52a0-84ab-710053372d84', name: 'first.csv', date: '2021-03-04T09:05:07.123+03:00' },
      { uuid: 42, reportId: '2aa4273a-c701-5b4e-b4f2-817a325488de', name: 'second.csv' },
    ]);
  });
});

describe('GET /csv/getCSVReport/:id', () => {
  beforeEach(() => {
    mockStore.auditEvents = {
      main: {
        resourceType: 'AuditEvent',
        id: 'main',
        extension: [{ url: REPORT_EXTENSION, valueReference: { reference: 'AuditEvent/child' } }],
        entity: [entity(SUBMITTED, {
          autoMatches: [{ resource: AUTO, score: 0.9, threshold: 0.8 }],
          potentialMatches: [{ resource: POTENTIAL }],
        }, 'Patient/G1')],
      },
      child: {
        resourceType: 'AuditEvent',
        id: 'child',
        entity: [entity({ resourceType: 'Patient', id: 'S2', name: [{ given: ['Ann'] }] }, { autoMatches: [], potentialMatches: [] })],
      },
    };
  });

  test('responds 500 when the AuditEvent does not exist', async () => {
    const res = await supertest(app).get('/csv/getCSVReport/missing');
    expect(res.statusCode).toBe(500);
  });

  test('writes a workbook with summary, matches, potential matches and imported patients sheets', async () => {
    const { workbook } = await getReport('main');
    expect(mockStore.queries).toEqual(['_id=child']);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['Summary', 'Matches', 'Potential Matches', 'Imported Patients']);
  });

  test('summarises totals across the event and the events it links to', async () => {
    const { workbook } = await getReport('main');
    const summary = workbook.getWorksheet('Summary');
    expect(summary.getCell('A1').value).toBe('Import Summary');
    expect(summary.getCell('A1').isMerged).toBe(true);
    expect(summary.getCell('E1').isMerged).toBe(true);
    expect(summary.getCell('A2').value).toBe('Total Imported');
    expect(summary.getCell('B2').value).toBe(2);
    expect([summary.getCell('A4').value, summary.getCell('B4').value]).toEqual(['Total matches', 'Total potential matches']);
    expect([summary.getCell('A5').value, summary.getCell('B5').value]).toEqual([1, 1]);
    expect([summary.getCell('A7').value, summary.getCell('B7').value])
      .toEqual(['Total patients with matches', 'Total patients with potential matches']);
    expect([summary.getCell('A8').value, summary.getCell('B8').value]).toEqual([1, 1]);
  });

  test('flattens each imported patient into one row, linked events first', async () => {
    const { workbook } = await getReport('main');
    expect(rows(workbook.getWorksheet('Imported Patients'))).toEqual([
      ['OpenCR_UID', 'last_modified', 'source_id', 'patient_id', 'names', 'sex', 'dob', 'telecom (phone)', 'telecom (email)',
        'address', 'ids', 'Sum of matches', 'Sum of potential matches'],
      ['', '', '', '', 'Ann', '', '', '', '', '', '', 0, 0],
      ['Patient/G1', '2021-03-04T09:05:07.123+03:00', 'openmrs', 'SRC-1', 'John Paul Doe, Smith', 'male', '1990-01-02',
        '111, 222', 'a@b.c', 'physical, 1 Main St, Apt 2, Kampala, UG | PO Box 5', 'SRC-1, NID-1', 1, 1],
    ]);
  });

  test('pairs each auto match with the submitted patient', async () => {
    const { workbook } = await getReport('main');
    const [header, row] = rows(workbook.getWorksheet('Matches'));
    expect(header).toEqual(['OpenCR_UID', 'last_modified', 'source_id', 'patient_id', 'names', 'sex', 'dob', 'telecom (phone)',
      'telecom (email)', 'address', 'ids', 'threshold', 'score', 'OpenCR_UID', 'last_modified', 'source_id', 'patient_id',
      'names', 'sex', 'dob', 'telecom (phone)', 'telecom (email)', 'address', 'ids']);
    // Existing bug: the submitted patient's address column shows the match's address
    expect(row).toEqual(['Patient/G1', '2021-03-04T09:05:07.123+03:00', 'openmrs', 'SRC-1', 'John Paul Doe, Smith', 'male',
      '1990-01-02', '111, 222', 'a@b.c', 'Gulu', 'SRC-1, NID-1', 0.8, 0.9,
      'Patient/G1', '', '', '', 'Jon Doe', '', '', '', '', 'Gulu', '']);
  });

  test('pairs each potential match with the submitted patient, leaving a missing score blank', async () => {
    const { workbook } = await getReport('main');
    const [, row] = rows(workbook.getWorksheet('Potential Matches'));
    expect(row).toEqual(['Patient/G1', '2021-03-04T09:05:07.123+03:00', 'openmrs', 'SRC-1', 'John Paul Doe, Smith', 'male',
      '1990-01-02', '111, 222', 'a@b.c', 'physical, 1 Main St, Apt 2, Kampala, UG | PO Box 5', 'SRC-1, NID-1', '', '',
      '', '', '', '', '', 'female', '', '333', '', '', '']);
  });

  test('fetches linked events in batches of 10 ids', async () => {
    const children = Array.from({ length: 12 }, (_, i) => `child${i}`);
    for (const child of children) {
      mockStore.auditEvents[child] = { ...mockStore.auditEvents.child, id: child };
    }
    mockStore.auditEvents.main.extension = children.map((child) => ({ url: REPORT_EXTENSION, valueReference: { reference: `AuditEvent/${child}` } }));
    const { workbook } = await getReport('main');
    expect(mockStore.queries).toEqual([`_id=${children.slice(0, 10).join(',')}`, `_id=${children.slice(10).join(',')}`]);
    expect(workbook.getWorksheet('Summary').getCell('B2').value).toBe(13);
  });

  test('removes the report file when the delayed cleanup runs', async () => {
    const { res } = await getReport('main');
    const file = reportPath(res.text);
    expect(fs.existsSync(file)).toBe(true);
    expect(cleanups).toHaveLength(1);
    cleanups.shift()();
    expect(fs.existsSync(file)).toBe(false);
  });
});
