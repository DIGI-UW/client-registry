'use strict';
/**
 * Pins the date handling in the log retention, Elasticsearch sync and match flag code so it survives replacing
 * `moment`. The clock is fixed by replacing `Date`, and expectations are built in local time, so these pass in any
 * time zone.
 */
const mockSync = { historyQueries: [], searchQueries: [] };

jest.mock('../lib/fhir', () => () => ({
  getResource({ resource, extraPath = [], query }, callback) {
    if (resource === 'Basic') {
      return callback(JSON.parse(JSON.stringify(require('../../resources/Relationships/PatientRelationship.json'))));
    }
    if (extraPath.includes('_history')) {
      mockSync.historyQueries.push(query);
      return callback({ resourceType: 'Bundle', entry: [] }, 200);
    }
    mockSync.searchQueries.push(query);
    return callback({ resourceType: 'Bundle', entry: [] }, 200);
  },
}));
jest.mock('../lib/tools/structureDefinition', () => (sd, callback) => callback(null, { _type: 'Patient' }));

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
const pad = (value, length = 2) => String(value).padStart(length, '0');
/** @returns the local UTC offset at `ms` as `+HH:MM` */
const offsetAt = (ms) => {
  const minutes = -new RealDate(ms).getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `${minutes >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};
// An afternoon time, so 12 and 24 hour formats differ
const AFTERNOON = new RealDate(2021, 2, 4, 21, 5, 7, 123).getTime();

afterEach(() => {
  global.Date = RealDate;
});

describe('log retention', () => {
  const PREFIX = 'openclientregistry-';
  /** Loads the logger against a /var/log containing `files` and resolves with the files it deleted. */
  // Retention runs when the logger is first loaded, so each run loads a fresh copy against a fake /var/log
  const runRetention = (files) => new Promise((resolve, reject) => {
    const unlinked = [];
    jest.resetModules();
    jest.doMock('fs', () => ({
      ...jest.requireActual('fs'),
      readdir: (dir, callback) => {
        try {
          expect(dir).toBe('/var/log');
          callback(null, files);
          resolve(unlinked.sort());
        } catch (err) {
          reject(err);
        }
      },
      unlinkSync: (file) => unlinked.push(file),
    }));
    require('../lib/winston');
    jest.dontMock('fs');
  });
  const hourly = (count) => Array.from({ length: count }, (_, hour) => `${PREFIX}2021-03-04-${pad(hour)}.log`);

  test('keeps up to 10 log files', async () => {
    expect(await runRetention([...hourly(10), 'syslog', '.abc-audit.json'])).toEqual([]);
  });

  test('deletes all but the 10 newest log files, whatever order they are listed in', async () => {
    const files = hourly(13);
    const listed = [files[5], files[12], files[0], files[9], files[2], files[11], files[1], files[3], files[4], files[6],
      files[7], files[8], files[10]];
    expect(await runRetention(listed)).toEqual([
      `/var/log/${PREFIX}2021-03-04-00.log`,
      `/var/log/${PREFIX}2021-03-04-01.log`,
      `/var/log/${PREFIX}2021-03-04-02.log`,
    ]);
  });

  test('compares dates across days and treats archived logs like plain ones', async () => {
    const files = [
      `${PREFIX}2021-03-05-00.log`,
      `${PREFIX}2021-02-28-23.log.gz`,
      ...hourly(9).map((file) => `${file}.gz`),
      `${PREFIX}2021-03-04-23.log`,
      `${PREFIX}2020-12-31-12.log.gz`,
    ];
    expect(await runRetention(files)).toEqual([
      `/var/log/${PREFIX}2020-12-31-12.log.gz`,
      `/var/log/${PREFIX}2021-02-28-23.log.gz`,
      `/var/log/${PREFIX}2021-03-04-00.log.gz`,
    ]);
  });

  test('ignores files without the log prefix when counting and deleting', async () => {
    const others = Array.from({ length: 5 }, (_, i) => `other-2020-01-0${i + 1}-00.log`);
    expect(await runRetention([...others, ...hourly(11)])).toEqual([`/var/log/${PREFIX}2021-03-04-00.log`]);
  });
});

describe('fhir2ES lastSync', () => {
  const { fhir2ES } = require('../lib/tools/cacheFHIR');
  const axios = require('axios');
  /** The sync times recorded on the index, from the PUTs to its mapping that carry `_meta`. */
  const recordedSyncTimes = (put) => put.mock.calls.filter(([url, body]) => url.endsWith('/_mapping') && body._meta)
    .map(([, body]) => body._meta.opencr.lastFHIR2ESSync);
  afterEach(() => jest.restoreAllMocks());
  const sync = (lastSync) => new Promise((resolve) => {
    mockSync.historyQueries = [];
    mockSync.searchQueries = [];
    fhir2ES({ lastSync }, (err) => resolve(err));
  });

  test.each([
    ['2020-12-14T09:43:20'],
    ['2020-12-14T21:43:20'],
    ['2020-12-14T09:43:20Z'],
    ['2020-12-14T09:43:20+03:00'],
    ['2020-12-14'],
  ])('passes a parseable lastSync %p to _history unchanged', async (lastSync) => {
    await sync(lastSync);
    expect(mockSync.historyQueries).toEqual([`_since=${lastSync}`]);
  });

  test.each([
    [undefined],
    [null],
    [''],
    ['garbage'],
    ['2020-13-45T99:99:99'],
    ['2020-02-30T00:00:00'],
    ['20201214'],
  ])('reads every patient by search when lastSync is %p', async (lastSync) => {
    await sync(lastSync);
    expect(mockSync.historyQueries).toEqual([]);
    expect(mockSync.searchQueries).toEqual(['_count=200']);
  });

  test('records the sync start as local time without an offset', async () => {
    fixClock(AFTERNOON);
    const put = jest.spyOn(axios, 'put');
    const err = await sync('2020-12-14T09:43:20');
    expect(err).toBeUndefined();
    expect(recordedSyncTimes(put)).toEqual(['2021-03-04T21:05:07']);
  });

  test('does not record a sync time when syncing a submitted bundle', async () => {
    const put = jest.spyOn(axios, 'put');
    await new Promise((resolve) => fhir2ES({
      lastSync: '2020-12-14T09:43:20',
      patientsBundle: { entry: [{ resource: { resourceType: 'Patient', id: 'p1', link: [] } }] },
    }, resolve));
    expect(recordedSyncTimes(put)).toEqual([]);
  });
});

describe('flagForReview date', () => {
  const { flagForReview } = require('../lib/mixins/adjudicationMixin');

  test('stamps the flag with local 24-hour time to the second and a +HH:MM offset', () => {
    fixClock(AFTERNOON);
    const resource = { resourceType: 'Patient', id: 'A' };
    flagForReview(resource, { reason: 'golden-record-member-moved', record: 'Patient/B', from: 'Patient/G1' });
    const date = resource.extension[0].extension.find((field) => field.url === 'date');
    expect(date).toEqual({ url: 'date', valueDateTime: `2021-03-04T21:05:07${offsetAt(AFTERNOON)}` });
  });
});
