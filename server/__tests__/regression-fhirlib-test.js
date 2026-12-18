'use strict';
/**
 * Pins what the `fhirpath` and `fhir` packages return for the expressions and resources this server feeds them, and
 * what the matching and Elasticsearch sync code builds from those results.
 */
const mockES = { documents: [] };

jest.mock('axios', () => {
  const axios = jest.fn(() => Promise.resolve({ status: 200, data: {} }));
  axios.put = jest.fn(() => Promise.resolve({ status: 200, data: {} }));
  axios.post = jest.fn((url, record) => {
    mockES.documents.push({ url, record: JSON.parse(JSON.stringify(record)) });
    return Promise.resolve({ status: 201, data: { _shards: { failed: 0 } } });
  });
  axios.get = jest.fn(() => Promise.resolve({ status: 200, data: {} }));
  return axios;
});
jest.mock('../lib/fhir', () => () => ({
  getResource({ resource }, callback) {
    if (resource === 'Basic') {
      return callback(JSON.parse(JSON.stringify(require('../../resources/Relationships/PatientRelationship.json'))));
    }
    return callback({ resourceType: 'Bundle', entry: [] });
  },
}));
jest.mock('../lib/tools/structureDefinition', () => (sd, callback) => callback(null, { _type: 'Patient' }));
jest.mock('../lib/mixins/generalMixin', () => ({
  ...jest.requireActual('../lib/mixins/generalMixin'),
  updateConfigFile: (keyPath, value, callback) => callback(),
}));

const fs = require('fs');
const path = require('path');
const fhirpath = require('fhirpath');
const { Fhir } = require('fhir');
const config = require('../lib/config');
const logger = require('../lib/winston');
const { buildQuery } = require('../lib/esMatching');
const { fhir2ES } = require('../lib/tools/cacheFHIR');
const medMatching = require('../lib/medMatching')();

const PATIENT = {
  resourceType: 'Patient',
  id: 'p1',
  identifier: [
    { system: 'http://clientregistry.org/nationalid', value: 'NID-1' },
    { system: 'http://clientregistry.org/nationalid', value: 'NID-2' },
    { system: 'http://clientregistry.org/artnumber', value: 'ART-9' },
  ],
  name: [
    { use: 'official', given: ['John', 'Paul'], family: 'Doe', text: 'John Paul Doe' },
    { use: 'nickname', given: ['JJ'] },
    { use: 'official', given: ['Jon'], family: 'Doh' },
  ],
  gender: 'male',
  birthDate: '1990-01-02',
  telecom: [{ system: 'phone', value: '111' }, { system: 'email', value: 'a@b.c' }, { system: 'phone', value: '222' }],
  link: [{ other: { reference: 'Patient/g1' }, type: 'refer' }],
};
const BARE = { resourceType: 'Patient', id: 'bare' };

// Expressions from the decision rules, the report relationship and the display page
const EXPECTED = [
  ['gender', ['male'], []],
  ['birthDate', ['1990-01-02'], []],
  ["name.where(use='official').given", ['John', 'Paul', 'Jon'], []],
  ["name.where(use='official').family", ['Doe', 'Doh'], []],
  ["telecom.where(system='phone').value", ['111', '222'], []],
  ["identifier.where(system='http://clientregistry.org/nationalid').value", ['NID-1', 'NID-2'], []],
  ["identifier.where(system='http://clientregistry.org/artnumber').value", ['ART-9'], []],
  ["name.where(use='official').last().given", ['Jon'], []],
  ["name.where(use='official').last().family", ['Doh'], []],
  ["name.where(use='official').last().text", [], []],
  ["identifier.where(system='http://clientregistry.org/nationalid').last().value", ['NID-2'], []],
  ["link.where(type='refer').other.reference", ['Patient/g1'], []],
];

describe('fhirpath.evaluate', () => {
  test.each(EXPECTED)('%s', (expression, full, bare) => {
    expect(fhirpath.evaluate(PATIENT, expression)).toEqual(full);
    expect(fhirpath.evaluate(BARE, expression)).toEqual(bare);
  });

  test('returns whole elements for a path to a complex type', () => {
    expect(fhirpath.evaluate(PATIENT, "name.where(use='nickname')")).toEqual([{ use: 'nickname', given: ['JJ'] }]);
  });
});

describe('Fhir.evaluate', () => {
  const fhir = new Fhir();

  // medMatching treats any falsy result as a mismatch, so the scalar, undefined and [undefined] cases matter
  test.each([
    ['gender', 'male', undefined],
    ['birthDate', '1990-01-02', undefined],
    ["name.where(use='official').given", ['John', 'Paul', 'Jon'], [undefined]],
    ["name.where(use='official').family", ['Doe', 'Doh'], [undefined]],
    ["telecom.where(system='phone').value", ['111', '222'], [undefined]],
    ["identifier.where(system='http://clientregistry.org/artnumber').value", ['ART-9'], [undefined]],
    ["name.where(use='official').last().given", ['Jon'], [undefined]],
    ["name.where(use='official').last().text", [undefined], [undefined]],
  ])('%s', (expression, full, bare) => {
    expect(fhir.evaluate(PATIENT, expression)).toEqual(full);
    expect(fhir.evaluate(BARE, expression)).toEqual(bare);
  });
});

describe('Fhir XML conversion', () => {
  const fhir = new Fhir();

  test('objToXml writes an extension-bearing Basic resource', () => {
    expect(fhir.objToXml({ resourceType: 'Basic', id: 'x', extension: [{ url: 'http://a', valueString: 'b' }] })).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Basic xmlns="http://hl7.org/fhir"><id value="x"/>' +
      '<extension url="http://a"><valueString value="b"/></extension></Basic>');
  });

  test('the report relationship survives a round trip through XML', () => {
    const relationship = require('../../resources/Relationships/PatientRelationship.json');
    expect(fhir.xmlToObj(fhir.objToXml(relationship))).toEqual(relationship);
  });

  const xmlDir = path.join(__dirname, '../../resources/StructureDefinition');
  const xmlFiles = fs.readdirSync(xmlDir).filter((file) => file.endsWith('.xml'));

  test('the shipped XML resources are all found', () => {
    expect(xmlFiles.length).toBeGreaterThan(0);
  });

  test.each(xmlFiles)('reads and round trips %s', (file) => {
    const xml = fs.readFileSync(path.join(xmlDir, file));
    const obj = fhir.xmlToObj(xml);
    expect(obj.resourceType).toBe('StructureDefinition');
    expect(obj.id).toBe(/<id value="([^"]+)"/.exec(xml.toString())[1]);
    expect(obj.url).toBe(/<url value="([^"]+)"/.exec(xml.toString())[1]);
    expect(typeof obj.abstract).toBe('boolean');
    expect(fhir.xmlToObj(fhir.objToXml(obj))).toEqual(obj);
  });

  test('reads element definitions and their types from a shipped extension', () => {
    const obj = fhir.xmlToObj(fs.readFileSync(path.join(xmlDir, 'CRMatchFlagReason.StructureDefinition.xml')));
    expect(obj.context).toEqual([{ type: 'element', expression: 'Patient' }]);
    expect(Array.isArray(obj.differential.element)).toBe(true);
    for (const element of obj.differential.element) {
      expect(typeof element.path).toBe('string');
      if (element.type) {
        expect(Array.isArray(element.type)).toBe(true);
      }
    }
  });
});

describe('esMatching.buildQuery', () => {
  const [rule] = require('../config/decisionRules.json').rules;
  const matchers = (query) => query.query.function_score.functions[0].script_score.script.params.matchers
    .map(({ field, value }) => ({ field, value }));
  const filters = (query) => query.query.function_score.query.bool.filter;

  test('joins every value an expression finds with spaces', () => {
    const query = buildQuery(PATIENT, rule);
    expect(matchers(query)).toEqual([
      { field: 'given', value: 'John Paul Jon' },
      { field: 'family', value: 'Doe Doh' },
      { field: 'birthDate', value: '1990-01-02' },
      { field: 'phone', value: '111 222' },
      { field: 'nationalid', value: 'NID-1 NID-2' },
      { field: 'art', value: 'ART-9' },
    ]);
    expect(filters(query)).toEqual([{ term: { gender: 'male' } }]);
  });

  test('joins a value an expression finds more than once only once', () => {
    const repeated = {
      ...PATIENT,
      identifier: [
        { system: 'http://clientregistry.org/nationalid', value: 'NID-1' },
        { system: 'http://clientregistry.org/nationalid', value: 'NID-1' },
      ],
    };
    const nationalid = matchers(buildQuery(repeated, rule)).find(({ field }) => field === 'nationalid');
    expect(nationalid.value).toBe('NID-1');
  });

  test('adds the query score to the decision rule score unless matching:boostMode says otherwise', () => {
    const boostMode = config.get('matching:boostMode');
    try {
      config.set('matching:boostMode', '');
      expect(buildQuery(PATIENT, rule).query.function_score.boost_mode).toBe('sum');
      config.set('matching:boostMode', 'replace');
      expect(buildQuery(PATIENT, rule).query.function_score.boost_mode).toBe('replace');
    } finally {
      config.set('matching:boostMode', boostMode);
    }
  });

  test('uses empty strings when an expression finds nothing', () => {
    const query = buildQuery(BARE, rule);
    expect(matchers(query).map(({ value }) => value)).toEqual(['', '', '', '', '', '']);
    expect(filters(query)).toEqual([{ term: { gender: '' } }]);
  });

  describe('with onNull on a blocking field', () => {
    const blocked = (onNull) => ({
      ...rule,
      filters: { gender: { ...rule.filters.gender, onNull } },
    });
    const EMPTY_GENDER = { ...BARE, gender: '' };

    test('match filters on the empty value', () => {
      expect(filters(buildQuery(BARE, blocked('match')))).toEqual([{ term: { gender: '' } }]);
    });

    test.each([['no', BARE], ['an empty', EMPTY_GENDER]])('skipFilter leaves the filter out when the patient has %s value', (label, patient) => {
      expect(filters(buildQuery(patient, blocked('skipFilter')))).toEqual([{ match_all: {} }]);
    });

    test('skipFilter keeps the rule\'s other blocking fields', () => {
      const twoFilters = {
        ...rule,
        filters: {
          gender: { ...rule.filters.gender, onNull: 'skipFilter' },
          birthDate: { fhirpath: 'birthDate', espath: 'birthDate' },
        },
      };
      expect(filters(buildQuery({ ...PATIENT, gender: undefined }, twoFilters))).toEqual([{ term: { birthDate: '1990-01-02' } }]);
    });

    test.each([['no', BARE], ['an empty', EMPTY_GENDER]])('skipRule gives no query when the patient has %s value', (label, patient) => {
      expect(buildQuery(patient, blocked('skipRule'))).toBeNull();
    });

    test.each(['skipFilter', 'skipRule'])('%s still filters on a value the patient has', (onNull) => {
      expect(filters(buildQuery(PATIENT, blocked(onNull)))).toEqual([{ term: { gender: 'male' } }]);
    });

    test.each([['with', PATIENT], ['without', BARE]])('an unknown value rejects the rule, naming the filter, for a patient %s a value', (label, patient) => {
      const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        expect(buildQuery(patient, blocked('skip_rule'))).toEqual({});
        expect(error).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/gender.*skip_rule/));
      } finally {
        error.mockRestore();
      }
    });
  });
});

describe('fhir2ES documents', () => {
  const sync = (resource) => new Promise((resolve) => {
    mockES.documents = [];
    fhir2ES({ lastSync: '2020-12-14T09:43:20', patientsBundle: { entry: [{ resource }] } }, resolve);
  });

  test('writes each report element using its fhirpath, joining multiple values with spaces', async () => {
    await sync(PATIENT);
    expect(mockES.documents).toEqual([{
      url: 'http://localhost:9200/patients/_doc/p1',
      record: {
        gender: 'male',
        birthDate: '1990-01-02',
        given: 'Jon',
        family: 'Doh',
        fullname: '',
        phone: '111 222',
        nationalid: 'NID-2',
        art: 'ART-9',
        patients: 'Patient/p1',
      },
    }]);
  });

  test('writes a value an element finds more than once only once, as buildQuery searches for it', async () => {
    await sync({ ...PATIENT, telecom: [{ system: 'phone', value: '111' }, { system: 'phone', value: '111' }] });
    expect(mockES.documents[0].record.phone).toBe('111');
  });

  test('writes empty strings for elements a record does not have', async () => {
    await sync({ ...BARE, link: [{ other: { reference: 'Patient/g1' }, type: 'refer' }] });
    expect(mockES.documents).toEqual([{
      url: 'http://localhost:9200/patients/_doc/bare',
      record: { gender: '', birthDate: '', given: '', family: '', fullname: '', phone: '', nationalid: '', art: '', patients: 'Patient/bare' },
    }]);
  });

  test('skips records without links', async () => {
    await sync({ ...PATIENT, link: [] });
    expect(mockES.documents).toEqual([]);
  });
});

describe('medMatching.getMatches', () => {
  const originalRules = config.get('rules');
  afterAll(() => config.set('rules', originalRules));

  const target = (id, fields) => ({ resource: { resourceType: 'Patient', id, ...fields } });
  const matchIds = (sourceResource, targets) => new Promise((resolve) => {
    medMatching.getMatches({ sourceResource, targetResources: { entry: targets } }, (err, matches) => {
      resolve(matches.entry.map((entry) => entry.resource.id));
    });
  });

  test('matches only targets where every rule field compares equal', async () => {
    config.set('rules', [{
      matchingType: 'deterministic',
      fields: {
        given: { algorithm: 'exact', fhirpath: "name.where(use='official').given" },
        gender: { algorithm: 'exact', fhirpath: 'gender' },
      },
    }]);
    const source = { resourceType: 'Patient', id: 's', name: [{ use: 'official', given: ['John'] }], gender: 'male' };
    const ids = await matchIds(source, [
      target('same', { name: [{ use: 'official', given: ['john'] }], gender: 'male' }),
      target('noGender', { name: [{ use: 'official', given: ['John'] }] }),
      target('otherName', { name: [{ use: 'official', given: ['Peter'] }], gender: 'male' }),
      target('otherGender', { name: [{ use: 'official', given: ['John'] }], gender: 'female' }),
    ]);
    expect(ids).toEqual(['same']);
  });

  test('a source without the field matches nothing', async () => {
    config.set('rules', [{ matchingType: 'deterministic', fields: { gender: { algorithm: 'exact', fhirpath: 'gender' } } }]);
    expect(await matchIds({ resourceType: 'Patient', id: 's' }, [target('t', { gender: 'male' }), target('u', {})])).toEqual([]);
  });

  // A missing list comes back as [undefined], which is truthy, unlike a missing scalar
  test('a multi-valued field missing on both sides counts as equal', async () => {
    config.set('rules', [{ matchingType: 'deterministic', fields: { phone: { algorithm: 'exact', fhirpath: "telecom.where(system='phone').value" } } }]);
    expect(await matchIds({ resourceType: 'Patient', id: 's' }, [target('t', {}), target('u', { telecom: [{ system: 'phone', value: '1' }] })]))
      .toEqual(['t']);
  });
});
