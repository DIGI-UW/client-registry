const config = require('../lib/config');
const adjudicationMixin = require('../lib/mixins/adjudicationMixin');

const BROKEN_MATCH = config.get('systems:brokenMatch:uri');
const CONFIRMED_MATCH = 'http://clientregistry.org/confirmedMatch';
const FLAG_REASON_URL = 'http://clientregistry.org/matchFlagReason';
const HUMAN_ADJUDICATION = { system: 'http://openclientregistry.org/fhir/humanAdjudication', code: 'humanAdjudication' };
const CLIENT_TAG = { system: 'http://openclientregistry.org/fhir/clientid', code: 'openmrs' };

describe('mergeSubmittedPatient', () => {
  const stored = () => ({
    resourceType: 'Patient',
    id: 'b',
    meta: { tag: [{ ...CLIENT_TAG }, { ...HUMAN_ADJUDICATION }] },
    extension: [
      { url: BROKEN_MATCH, valueReference: { reference: 'Patient/x' } },
      { url: CONFIRMED_MATCH, valueReference: { reference: 'Patient/a' } },
      { url: FLAG_REASON_URL, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] },
    ],
    gender: 'male',
  });

  test('keeps registry-owned extensions when the source system sends its own', () => {
    const sourceExtension = { url: 'http://example.org/source-extension', valueString: 'value' };
    const merged = adjudicationMixin.mergeSubmittedPatient(stored(), {
      resourceType: 'Patient',
      extension: [sourceExtension],
    });

    expect(merged.extension).toEqual(expect.arrayContaining([
      { url: BROKEN_MATCH, valueReference: { reference: 'Patient/x' } },
      { url: CONFIRMED_MATCH, valueReference: { reference: 'Patient/a' } },
      { url: FLAG_REASON_URL, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] },
      sourceExtension,
    ]));
    expect(merged.extension).toHaveLength(4);
  });

  test('drops registry-owned extensions sent by the source system', () => {
    const merged = adjudicationMixin.mergeSubmittedPatient(stored(), {
      resourceType: 'Patient',
      extension: [
        { url: CONFIRMED_MATCH, valueReference: { reference: 'Patient/z' } },
        { url: FLAG_REASON_URL, extension: [{ url: 'reason', valueCode: 'golden-record-member-split' }] },
      ],
    });

    expect(merged.extension).toEqual(stored().extension);
  });

  test('keeps registry-owned tags when the source system sends its own', () => {
    const sourceTag = { system: 'http://example.org/source-tag', code: 'source' };
    const merged = adjudicationMixin.mergeSubmittedPatient(stored(), {
      resourceType: 'Patient',
      meta: { tag: [sourceTag, { ...CLIENT_TAG }] },
    });

    expect(merged.meta.tag).toEqual(expect.arrayContaining([sourceTag, CLIENT_TAG, HUMAN_ADJUDICATION]));
    expect(merged.meta.tag).toHaveLength(3);
  });

  test('takes each list the source system sends whole, rather than merging it position by position', () => {
    const merged = adjudicationMixin.mergeSubmittedPatient({
      ...stored(),
      identifier: [
        { system: 'http://example.org/emr', value: 'emr-1' },
        { system: 'http://example.org/national', value: 'nat-1' },
        { system: 'http://example.org/biometric', value: 'bio-1' },
        { system: 'http://example.org/source', value: 'src-1' },
      ],
      name: [{ given: ['Old'] }],
    }, {
      resourceType: 'Patient',
      identifier: [
        { system: 'http://example.org/source', value: 'src-1' },
        { system: 'http://example.org/biometric', value: 'bio-1' },
      ],
    });

    expect(merged.identifier).toEqual([
      { system: 'http://example.org/source', value: 'src-1' },
      { system: 'http://example.org/biometric', value: 'bio-1' },
    ]);
    expect(merged.name).toEqual([{ given: ['Old'] }]);
  });

  test('keeps stored fields the source system does not send', () => {
    const merged = adjudicationMixin.mergeSubmittedPatient(stored(), { resourceType: 'Patient', birthDate: '1990-01-01' });

    expect(merged.gender).toBe('male');
    expect(merged.birthDate).toBe('1990-01-01');
    expect(merged.extension).toHaveLength(3);
  });
});

const FLAG_REASON = 'http://clientregistry.org/matchFlagReason';
const confirmed = (...ids) => ids.map((id) => ({ url: CONFIRMED_MATCH, valueReference: { reference: `Patient/${id}` } }));
const patient = (id, goldenId, extension = [], tag = []) => ({
  resourceType: 'Patient',
  id,
  meta: { tag },
  extension,
  link: goldenId ? [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }] : [],
});
const goldenRecord = (id, ...memberIds) => ({
  resourceType: 'Patient',
  id,
  link: memberIds.map((memberId) => ({ other: { reference: `Patient/${memberId}` }, type: 'seealso' })),
});
const reasonsOf = (resource) => (resource.extension || [])
  .filter((ext) => ext.url === FLAG_REASON)
  .map((ext) => ext.extension.filter((f) => f.url !== 'date').reduce((fields, f) => {
    fields[f.url] = f.valueCode || f.valueReference.reference;
    return fields;
  }, {}));
const hasConflictTag = (resource) => resource.meta.tag.some((tag) => tag.code === 'conflictMatches');

describe('isHumanProtected', () => {
  test('is true for a record with a confirmed match on its golden record', () => {
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', confirmed('a')), ['Patient/a', 'Patient/b'])).toBe(true);
  });

  test('is false when the confirmed partner is on a different golden record', () => {
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', confirmed('a')), ['Patient/b', 'Patient/c'])).toBe(false);
  });

  test('is true for a record with the humanAdjudication tag', () => {
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', [], [{ ...HUMAN_ADJUDICATION }]), ['Patient/b'])).toBe(true);
  });

  test('is false for a record that was only auto matched', () => {
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1'), ['Patient/a', 'Patient/b'])).toBe(false);
  });

  test('is false for a humanAdjudication code under any other system', () => {
    for (const system of [
      'http://openclientregistry.org/fhir/clientid',
      'http://openclientregistry.org/fhir/tag/csv',
      'http://example.org/source-tag',
    ]) {
      const tag = { system, code: 'humanAdjudication' };
      expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', [], [tag]), ['Patient/b'])).toBe(false);
    }
  });

  test('recognizes the humanAdjudication tag under both the configured and the default base URI', () => {
    const configured = config.get('systems:CRBaseURI');
    config.set('systems:CRBaseURI', 'http://example.org/cr');
    try {
      const custom = { system: 'http://example.org/cr/humanAdjudication', code: 'humanAdjudication' };
      expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', [], [custom]), ['Patient/b'])).toBe(true);
      expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', [], [{ ...HUMAN_ADJUDICATION }]), ['Patient/b'])).toBe(true);
    } finally {
      config.set('systems:CRBaseURI', configured);
    }
  });

  test('is false for a reference to a member in an extension other than a confirmed match', () => {
    const other = [{ url: 'http://example.org/related', valueReference: { reference: 'Patient/a' } }];
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', other), ['Patient/a', 'Patient/b'])).toBe(false);
  });

  test('is false for a record confirmed only with itself', () => {
    expect(adjudicationMixin.isHumanProtected(patient('b', 'g1', confirmed('b')), ['Patient/a', 'Patient/b'])).toBe(false);
  });
});

describe('confirmed matches', () => {
  test('are recorded only once per partner', () => {
    const resource = patient('a', 'g1');
    expect(adjudicationMixin.addConfirmedMatch(resource, 'Patient/b')).toBe(true);
    expect(adjudicationMixin.addConfirmedMatch(resource, 'Patient/b')).toBe(false);
    expect(adjudicationMixin.getConfirmedMatches(resource)).toEqual(['Patient/b']);
  });
});

describe('goldenRecordMembers', () => {
  test('excludes replaced-by links', () => {
    const golden = goldenRecord('g1', 'a', 'b');
    golden.link.push({ other: { reference: 'Patient/g0' }, type: 'replaced-by' });
    expect(adjudicationMixin.goldenRecordMembers(golden)).toEqual(['Patient/a', 'Patient/b']);
  });
});

describe('removeRegistryExtensions', () => {
  test('removes only the registry-owned extensions', () => {
    const sourceExtension = { url: 'http://example.org/source-extension', valueString: 'value' };
    const resource = {
      resourceType: 'Patient',
      extension: [
        sourceExtension,
        { url: BROKEN_MATCH, valueReference: { reference: 'Patient/x' } },
        { url: CONFIRMED_MATCH, valueReference: { reference: 'Patient/a' } },
        { url: FLAG_REASON_URL, extension: [{ url: 'reason', valueCode: 'golden-record-member-moved' }] },
      ],
    };
    adjudicationMixin.removeRegistryExtensions(resource);

    expect(resource.extension).toEqual([sourceExtension]);
  });
});

describe('removeRegistryTags', () => {
  test('removes registry tags except the submitting system and CSV upload tags', () => {
    const sourceTag = { system: 'http://example.org/source-tag', code: 'source' };
    const csvTag = { system: 'http://openclientregistry.org/fhir/tag/csv', code: 'upload-1' };
    const resource = {
      resourceType: 'Patient',
      meta: {
        tag: [
          sourceTag,
          { ...CLIENT_TAG },
          csvTag,
          { ...HUMAN_ADJUDICATION },
          { system: 'http://openclientregistry.org/fhir/matchIssues', code: 'conflictMatches' },
          { system: 'http://openclientregistry.org/fhir/automatch', code: 'autoMatches' },
        ],
      },
    };
    adjudicationMixin.removeRegistryTags(resource);

    expect(resource.meta.tag).toEqual([sourceTag, CLIENT_TAG, csvTag]);
  });
});

describe('applyReviewConfirmations', () => {
  test('confirms both sides of each pair with the record being resolved, including unchanged saves', () => {
    const resources = { a: patient('a', 'g1'), b: patient('b', 'g1'), c: patient('c', 'g2') };
    const changed = adjudicationMixin.applyReviewConfirmations([
      { id: 'a', uid: 'g1', ouid: 'g1' },
      { id: 'b', uid: 'g1', ouid: 'g1' },
      { id: 'c', uid: 'g2', ouid: 'g2' },
    ], resources, 'a');

    expect(changed.sort()).toEqual(['a', 'b']);
    expect(adjudicationMixin.getConfirmedMatches(resources.a)).toEqual(['Patient/b']);
    expect(adjudicationMixin.getConfirmedMatches(resources.b)).toEqual(['Patient/a']);
    expect(adjudicationMixin.getConfirmedMatches(resources.c)).toEqual([]);
  });

  test('only confirms pairs that include the record being resolved or a record the reviewer moved', () => {
    const resources = { a: patient('a', 'g1'), b: patient('b', 'g1'), c: patient('c', 'g1'), d: patient('d', 'g2') };
    adjudicationMixin.applyReviewConfirmations([
      { id: 'a', uid: 'g1', ouid: 'g1' },
      { id: 'b', uid: 'g1', ouid: 'g1' },
      { id: 'c', uid: 'g1', ouid: 'g1' },
      { id: 'd', uid: 'g1', ouid: 'g2' },
    ], resources, 'a');

    expect(adjudicationMixin.getConfirmedMatches(resources.a).sort()).toEqual(['Patient/b', 'Patient/c', 'Patient/d']);
    expect(adjudicationMixin.getConfirmedMatches(resources.b).sort()).toEqual(['Patient/a', 'Patient/d']);
    expect(adjudicationMixin.getConfirmedMatches(resources.c).sort()).toEqual(['Patient/a', 'Patient/d']);
  });

  test('confirms records the reviewer moved together onto a new golden record', () => {
    const resources = { a: patient('a', 'g1'), b: patient('b', 'g2') };
    adjudicationMixin.applyReviewConfirmations([
      { id: 'a', uid: 'New CR ID 1', ouid: 'g1' },
      { id: 'b', uid: 'New CR ID 1', ouid: 'g2' },
    ], resources);

    expect(adjudicationMixin.getConfirmedMatches(resources.a)).toEqual(['Patient/b']);
    expect(adjudicationMixin.getConfirmedMatches(resources.b)).toEqual(['Patient/a']);
  });

  test('does not confirm a record with itself when it appears twice on the page', () => {
    const resources = { a: patient('a', 'g1') };
    adjudicationMixin.applyReviewConfirmations([
      { id: 'a', uid: 'g1', ouid: 'g1' },
      { id: 'a', uid: 'g1', ouid: 'g1' },
    ], resources, 'a');

    expect(adjudicationMixin.getConfirmedMatches(resources.a)).toEqual([]);
  });

  test('removes confirmations between reviewed records that were separated', () => {
    const resources = { a: patient('a', 'g1', confirmed('b')), b: patient('b', 'g1', confirmed('a')) };
    adjudicationMixin.applyReviewConfirmations([
      { id: 'a', uid: 'g1', ouid: 'g1' },
      { id: 'b', uid: 'g2', ouid: 'g1' },
    ], resources);

    expect(adjudicationMixin.getConfirmedMatches(resources.a)).toEqual([]);
    expect(adjudicationMixin.getConfirmedMatches(resources.b)).toEqual([]);
  });

  test('removes a moved record\'s confirmations with records it was not shown, unless they are on its new golden record', () => {
    const resources = {
      b: patient('b', 'g1', confirmed('d', 'e')),
      d: patient('d', 'g1', confirmed('b')),
      e: patient('e', 'g2', confirmed('b')),
    };
    adjudicationMixin.applyReviewConfirmations([{ id: 'b', uid: 'g2', ouid: 'g1' }], resources);

    expect(adjudicationMixin.getConfirmedMatches(resources.b)).toEqual(['Patient/e']);
    expect(adjudicationMixin.getConfirmedMatches(resources.d)).toEqual([]);
    expect(adjudicationMixin.getConfirmedMatches(resources.e)).toEqual(['Patient/b']);
  });
});

describe('flagRecordsLeftBehind', () => {
  test('flags every remaining member when one of them is human-protected', () => {
    // b auto matched elsewhere; a and d were confirmed together on g1
    const moved = patient('b', 'g2');
    const members = { a: patient('a', 'g1', confirmed('d')), d: patient('d', 'g1', confirmed('a')) };

    const flagged = adjudicationMixin.flagRecordsLeftBehind(moved, [goldenRecord('g1', 'a', 'b', 'd')], members, true);

    expect(flagged.map((m) => m.id).sort()).toEqual(['a', 'd']);
    for (const member of flagged) {
      expect(hasConflictTag(member)).toBe(true);
      expect(reasonsOf(member)).toEqual([{
        reason: 'golden-record-member-moved', record: 'Patient/b', from: 'Patient/g1', to: 'Patient/g2',
      }]);
    }
  });

  test('flags members left by a split to a new golden record when a member with the humanAdjudication tag remains', () => {
    const moved = patient('b', 'new');
    const members = { a: patient('a', 'g1', [], [{ ...HUMAN_ADJUDICATION }]) };

    const flagged = adjudicationMixin.flagRecordsLeftBehind(moved, [goldenRecord('g1', 'a', 'b')], members, false);

    expect(flagged.map((m) => m.id)).toEqual(['a']);
    expect(reasonsOf(members.a)[0].reason).toBe('golden-record-member-split');
  });

  test('flags nothing when every remaining member was only auto matched', () => {
    const members = { a: patient('a', 'g1'), d: patient('d', 'g1') };
    const flagged = adjudicationMixin.flagRecordsLeftBehind(patient('b', 'g2'), [goldenRecord('g1', 'a', 'b', 'd')], members, true);

    expect(flagged).toEqual([]);
    expect(hasConflictTag(members.a)).toBe(false);
  });

  test('flags nothing when the record stayed on its golden record', () => {
    const members = { a: patient('a', 'g1', [], [{ ...HUMAN_ADJUDICATION }]) };
    const flagged = adjudicationMixin.flagRecordsLeftBehind(patient('b', 'g1'), [goldenRecord('g1', 'a', 'b')], members, true);

    expect(flagged).toEqual([]);
  });
});

describe('flag reasons', () => {
  const details = { reason: 'golden-record-member-moved', record: 'Patient/b', from: 'Patient/g1', to: 'Patient/g2' };

  test('records the same event only once', () => {
    const resource = patient('a', 'g1');
    expect(adjudicationMixin.flagForReview(resource, details)).toBe(true);
    expect(adjudicationMixin.flagForReview(resource, details)).toBe(false);
    expect(reasonsOf(resource)).toHaveLength(1);
  });

  test('records a different event with the same reason separately', () => {
    const resource = patient('a', 'g1');
    adjudicationMixin.flagForReview(resource, details);
    expect(adjudicationMixin.flagForReview(resource, { ...details, to: 'Patient/g3' })).toBe(true);
    expect(adjudicationMixin.flagForReview(resource, { ...details, record: 'Patient/c' })).toBe(true);
    expect(reasonsOf(resource)).toHaveLength(3);
  });

  test('are cleared once the conflict flag has been resolved, and kept while it is outstanding', () => {
    const resource = patient('a', 'g1');
    adjudicationMixin.flagForReview(resource, details);

    expect(adjudicationMixin.clearResolvedFlagReasons(resource)).toBe(false);
    expect(adjudicationMixin.hasFlagReasons(resource)).toBe(true);

    resource.meta.tag = resource.meta.tag.filter((tag) => tag.code !== 'conflictMatches');
    expect(adjudicationMixin.clearResolvedFlagReasons(resource)).toBe(true);
    expect(adjudicationMixin.hasFlagReasons(resource)).toBe(false);
  });
});
