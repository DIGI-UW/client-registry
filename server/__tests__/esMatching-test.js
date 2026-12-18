jest.mock('../lib/modules/httpRequest');
jest.mock('axios');
const URI = require('urijs');
const request = require('../lib/modules/httpRequest');
const axios = require('axios');
const config = require('../lib/config');
const { buildQuery, performMatch } = require('../lib/esMatching');

const FHIR_BASE_URL = URI(config.get('fhirServer:baseURL')).toString();
const ES_SEARCH_URL = URI(config.get('elastic:server'))
  .segment(config.get('elastic:index'))
  .segment('_search')
  .addQuery('scroll', '1m')
  .addQuery('size', 1000)
  .toString();

const field = (espath, fhirpath) => ({
  algorithm: 'jaro-winkler-similarity',
  threshold: 1,
  fhirpath,
  espath,
  null_handling: 'conservative',
  null_handling_both: 'conservative',
});

// A single-field rule whose scores top out at 2, followed by a five-field rule whose potential
// matches can score up to 4, so raw scores from the second rule can exceed auto matches from the first.
const RULES = [{
  matchingType: 'deterministic',
  fields: {
    biometric: field('biometric', "identifier.where(system='http://example.org/biometric').value"),
  },
  autoMatchThreshold: 2,
}, {
  matchingType: 'deterministic',
  fields: {
    given: field('given', "name.where(use='official').given"),
    family: field('family', "name.where(use='official').family"),
    birthDate: field('birthDate', 'birthDate'),
    gender: field('gender', 'gender'),
    phone: field('phone', "telecom.where(system='phone').value"),
  },
  potentialMatchThreshold: 2,
  autoMatchThreshold: 5,
}];

const SOURCE = {
  resourceType: 'Patient',
  id: 'source',
  identifier: [{ system: 'http://example.org/biometric', value: 'bio-1' }],
  name: [{ use: 'official', given: ['John'], family: 'Doe' }],
  birthDate: '1990-01-02',
  gender: 'male',
  telecom: [{ system: 'phone', value: '222' }],
};

const patient = (id, goldenId) => ({
  resourceType: 'Patient',
  id,
  link: [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }],
});
const golden = (id, memberId) => ({
  resourceType: 'Patient',
  id,
  link: [{ other: { reference: `Patient/${memberId}` }, type: 'seealso' }],
});

/** Stubs the Elasticsearch response for one decision rule with the given [id, score] hits. */
function setRuleHits(rule, hits) {
  axios.__setFhirResults(ES_SEARCH_URL, buildQuery(SOURCE, rule), {
    hits: {
      total: { value: hits.length },
      hits: hits.map(([id, score]) => ({ _id: id, _score: score })),
    },
  });
}

/** Stubs a FHIR search, matching how fhir.getResource builds its URL. */
function setFhirSearch(query, entries) {
  request.__setFhirResults(`${FHIR_BASE_URL}/Patient?${query}`, null, JSON.stringify({
    resourceType: 'Bundle',
    entry: entries,
  }));
}

const match = (resource) => ({ resource, search: { mode: 'match' } });
const include = (resource) => ({ resource, search: { mode: 'include' } });

const runMatch = () => new Promise((resolve) => {
  performMatch({ sourceResource: SOURCE, ignoreList: [SOURCE.id], currentGoldenLink: '' }, resolve);
});
const ids = (bundle) => bundle.entry.map((entry) => entry.resource.id);

describe('performMatch across multiple decision rules', () => {
  beforeEach(() => {
    config.set('rules', RULES);
  });

  test('a higher-scoring potential match from a later rule does not displace an earlier auto match', async () => {
    setRuleHits(RULES[0], [['auto-c', 2]]);
    setRuleHits(RULES[1], [['potential-a', 4]]);
    setFhirSearch('_id=auto-c&_include=Patient:link', [match(patient('auto-c', 'golden-c')), include(golden('golden-c', 'auto-c'))]);
    setFhirSearch('_id=potential-a', [match(patient('potential-a', 'golden-a'))]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-c']);
    expect(ids(result.FHIRConflictsMatches)).toEqual([]);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['potential-a']);
    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-c']);
  });

  test('the highest-scoring auto match across rules decides the golden record', async () => {
    setRuleHits(RULES[0], [['auto-c', 2]]);
    setRuleHits(RULES[1], [['auto-a', 6]]);
    setFhirSearch('_id=auto-c,auto-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(patient('auto-a', 'golden-a')),
      include(golden('golden-c', 'auto-c')),
      include(golden('golden-a', 'auto-a')),
    ]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-a']);
    expect(ids(result.FHIRConflictsMatches)).toEqual(['auto-c']);
    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-a']);
  });

  test('an earlier rule\'s higher auto match beats a later rule\'s lower one', async () => {
    setRuleHits(RULES[0], [['auto-c', 7]]);
    setRuleHits(RULES[1], [['auto-a', 6]]);
    setFhirSearch('_id=auto-c,auto-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(patient('auto-a', 'golden-a')),
      include(golden('golden-c', 'auto-c')),
      include(golden('golden-a', 'auto-a')),
    ]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-c']);
    expect(ids(result.FHIRConflictsMatches)).toEqual(['auto-a']);
    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-c']);
  });

  test('an earlier rule\'s auto match wins a tie with a later rule\'s', async () => {
    setRuleHits(RULES[0], [['auto-c', 6]]);
    setRuleHits(RULES[1], [['auto-a', 6]]);
    setFhirSearch('_id=auto-c,auto-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(patient('auto-a', 'golden-a')),
      include(golden('golden-c', 'auto-c')),
      include(golden('golden-a', 'auto-a')),
    ]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-c']);
    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-c']);
  });

  test('potential matches are reported when there is no auto match', async () => {
    setRuleHits(RULES[0], []);
    setRuleHits(RULES[1], [['potential-a', 4]]);
    setFhirSearch('_id=potential-a', [match(patient('potential-a', 'golden-a'))]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual([]);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['potential-a']);
    expect(ids(result.matchedGoldenRecords)).toEqual([]);
  });
});

describe('performMatch with a blocking field the patient has no value for', () => {
  const NO_GENDER = { ...SOURCE, gender: undefined };
  const blocked = (onNull) => ({ ...RULES[0], filters: { gender: { fhirpath: 'gender', espath: 'gender', onNull } } });
  const stubHits = (rule, hits) => axios.__setFhirResults(ES_SEARCH_URL, buildQuery(NO_GENDER, rule), {
    hits: { total: { value: hits.length }, hits: hits.map(([id, score]) => ({ _id: id, _score: score })) },
  });

  test('skipRule reports nothing from that rule and still runs the next one', async () => {
    const skipped = blocked('skipRule');
    config.set('rules', [skipped, RULES[1]]);
    stubHits(blocked('match'), [['empty-gender', 2]]);
    stubHits(RULES[1], [['potential-a', 4]]);
    setFhirSearch('_id=empty-gender&_include=Patient:link', [match(patient('empty-gender', 'golden-e')), include(golden('golden-e', 'empty-gender'))]);
    setFhirSearch('_id=potential-a', [match(patient('potential-a', 'golden-a'))]);

    const result = await new Promise((resolve) => {
      performMatch({ sourceResource: NO_GENDER, ignoreList: [NO_GENDER.id], currentGoldenLink: '' }, resolve);
    });

    expect(result.error).toBeFalsy();
    expect(ids(result.FHIRAutoMatched)).toEqual([]);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['potential-a']);
    expect(result.ESMatches.map(({ rule }) => rule)).toEqual([RULES[1]]);
  });
});

describe('performMatch matchedRule', () => {
  beforeEach(() => {
    config.set('rules', RULES);
  });

  test('is the rule behind the auto match that chose the golden record', async () => {
    setRuleHits(RULES[0], [['auto-c', 2]]);
    setRuleHits(RULES[1], [['auto-a', 6]]);
    setFhirSearch('_id=auto-c,auto-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(patient('auto-a', 'golden-a')),
      include(golden('golden-c', 'auto-c')),
      include(golden('golden-a', 'auto-a')),
    ]);

    const result = await runMatch();

    expect(result.matchedRule).toBe(RULES[1]);
  });

  test('is the higher-scoring rule when both rules auto-matched the same record', async () => {
    setRuleHits(RULES[0], [['auto-c', 7]]);
    setRuleHits(RULES[1], [['auto-c', 6]]);
    setFhirSearch('_id=auto-c,auto-c&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      include(golden('golden-c', 'auto-c')),
    ]);

    const result = await runMatch();

    expect(result.matchedRule).toBe(RULES[0]);
  });

  test('is the earlier rule when both rules gave the same record the same score', async () => {
    setRuleHits(RULES[0], [['auto-c', 6]]);
    setRuleHits(RULES[1], [['auto-c', 6]]);
    setFhirSearch('_id=auto-c,auto-c&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      include(golden('golden-c', 'auto-c')),
    ]);

    const result = await runMatch();

    expect(result.matchedRule).toBe(RULES[0]);
  });

  test('follows the tie-break that prefers a record on the current golden record', async () => {
    setRuleHits(RULES[0], [['auto-c', 6]]);
    setRuleHits(RULES[1], [['auto-a', 6]]);
    setFhirSearch('_id=auto-c,auto-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(patient('auto-a', 'golden-a')),
      include(golden('golden-c', 'auto-c')),
      include(golden('golden-a', 'auto-a')),
    ]);

    const result = await new Promise((resolve) => {
      performMatch({ sourceResource: SOURCE, ignoreList: [SOURCE.id], currentGoldenLink: 'golden-a' }, resolve);
    });

    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-a']);
    expect(result.matchedRule).toBe(RULES[1]);
  });

  test('is undefined when nothing auto-matched', async () => {
    setRuleHits(RULES[0], []);
    setRuleHits(RULES[1], [['potential-a', 4]]);
    setFhirSearch('_id=potential-a', [match(patient('potential-a', 'golden-a'))]);

    const result = await runMatch();

    expect(result.matchedRule).toBeUndefined();
  });
});

describe('performMatch with a matched record that has no golden record link', () => {
  beforeEach(() => {
    config.set('rules', RULES);
  });
  const unlinked = (id) => ({ resourceType: 'Patient', id });

  test('reports an unlinked potential match as a potential match', async () => {
    setRuleHits(RULES[0], [['auto-c', 2]]);
    setRuleHits(RULES[1], [['unlinked-p', 4]]);
    setFhirSearch('_id=auto-c&_include=Patient:link', [match(patient('auto-c', 'golden-c')), include(golden('golden-c', 'auto-c'))]);
    setFhirSearch('_id=unlinked-p', [match(unlinked('unlinked-p'))]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-c']);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['unlinked-p']);
  });

  test('reports no matched rule when the winning auto match has no golden record', async () => {
    setRuleHits(RULES[0], [['unlinked-a', 2]]);
    setRuleHits(RULES[1], []);
    setFhirSearch('_id=unlinked-a&_include=Patient:link', [match(unlinked('unlinked-a'))]);

    const result = await runMatch();

    expect(ids(result.matchedGoldenRecords)).toEqual([]);
    expect(result.matchedRule).toBeUndefined();
  });

  test('reports an unlinked auto match that didn\'t decide the golden record as a conflict', async () => {
    setRuleHits(RULES[0], [['auto-c', 3], ['unlinked-a', 2]]);
    setRuleHits(RULES[1], []);
    setFhirSearch('_id=auto-c,unlinked-a&_include=Patient:link', [
      match(patient('auto-c', 'golden-c')),
      match(unlinked('unlinked-a')),
      include(golden('golden-c', 'auto-c')),
    ]);

    const result = await runMatch();

    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-c']);
    expect(ids(result.FHIRConflictsMatches)).toEqual(['unlinked-a']);
  });
});
