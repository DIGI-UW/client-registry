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

describe('propagateGoldenRecordMove', () => {
  const potential = (score) => ({ auto: false, score, potential: true });
  const auto = (score) => ({ auto: true, score, potential: false });
  const broken = (...ids) => ids.map((id) => ({ url: BROKEN_MATCH, valueReference: { reference: `Patient/${id}` } }));
  const links = (resource) => resource.link.map((link) => `${link.type}:${link.other.reference}`);
  /** @returns Scores for each of `ids` that match only b */
  const matchingB = (...ids) => Object.fromEntries(ids.map((id) => [id, { 'Patient/b': auto(5) }]));
  // b left g1 (a and d remain) and auto-matched e on g2; by default every member matches only b
  const setup = (members = { a: patient('a', 'g1'), d: patient('d', 'g1') }) => ({
    patient: patient('b', 'g2'),
    previousGoldenRecords: [goldenRecord('g1', ...Object.keys(members))],
    members,
    newGolden: goldenRecord('g2', 'e', 'b'),
    scores: matchingB(...Object.keys(members)),
  });

  test('merge moves every remaining member to the new golden record and replaces the old one', () => {
    const args = setup();
    const { changed, moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(moved).toEqual(['Patient/a', 'Patient/d']);
    expect(flagged).toEqual([]);
    expect(links(args.members.a)).toEqual(['refer:Patient/g2']);
    expect(links(args.members.d)).toEqual(['refer:Patient/g2']);
    expect(links(args.newGolden)).toEqual(['seealso:Patient/e', 'seealso:Patient/b', 'seealso:Patient/a', 'seealso:Patient/d']);
    expect(links(args.previousGoldenRecords[0])).toEqual(['replaced-by:Patient/g2']);
    expect(changed.map((resource) => resource.id).sort()).toEqual(['a', 'd', 'g1', 'g2']);
    expect(hasConflictTag(args.members.a)).toBe(false);
  });

  test('merge keeps a member\'s links to other golden records', () => {
    const args = setup({ a: patient('a', 'g1') });
    args.members.a.link.push({ other: { reference: 'Patient/g3' }, type: 'refer' });
    adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(links(args.members.a)).toEqual(['refer:Patient/g3', 'refer:Patient/g2']);
  });

  test('flag flags every remaining member and moves nothing', () => {
    const args = setup();
    const { changed, moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'flag' });

    expect(moved).toEqual([]);
    expect(flagged).toEqual(['Patient/a', 'Patient/d']);
    for (const member of [args.members.a, args.members.d]) {
      expect(hasConflictTag(member)).toBe(true);
      expect(reasonsOf(member)).toEqual([{
        reason: 'golden-record-member-moved', record: 'Patient/b', from: 'Patient/g1', to: 'Patient/g2',
      }]);
      expect(links(member)).toEqual(['refer:Patient/g1']);
    }
    expect(changed.map((resource) => resource.id).sort()).toEqual(['a', 'd']);
  });

  test('anything other than merge flags', () => {
    const args = setup();
    const { moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: undefined });

    expect(moved).toEqual([]);
    expect(flagged).toEqual(['Patient/a', 'Patient/d']);
  });

  test.each([
    ['the moving record', 'b'],
    ['a member of the new golden record', 'e'],
  ])('merge flags, and leaves behind, a member with a broken match with %s', (description, brokenWith) => {
    const args = setup({ a: patient('a', 'g1', broken(brokenWith)), d: patient('d', 'g1') });
    const { moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(moved).toEqual(['Patient/d']);
    expect(flagged).toEqual(['Patient/a']);
    expect(links(args.members.a)).toEqual(['refer:Patient/g1']);
    expect(reasonsOf(args.members.a)).toEqual([{
      reason: 'broken-match-prevents-merge', record: `Patient/${brokenWith}`, from: 'Patient/g1', to: 'Patient/g2',
    }]);
    expect(links(args.previousGoldenRecords[0])).toEqual(['seealso:Patient/a']);
  });

  test('merge holds back and flags followers from different previous golden records with a broken match with each other', () => {
    // b was on g1 (with a) and g3 (with d); a and d have a broken match with each other
    const members = { a: patient('a', 'g1', broken('d')), d: patient('d', 'g3', broken('a')) };
    const args = {
      patient: patient('b', 'g2'),
      previousGoldenRecords: [goldenRecord('g1', 'a'), goldenRecord('g3', 'd')],
      members,
      newGolden: goldenRecord('g2', 'e', 'b'),
      scores: matchingB('a', 'd'),
    };
    const { moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    // nothing says which of them belongs with b, so a person decides
    expect(moved).toEqual([]);
    expect(flagged).toEqual(['Patient/a', 'Patient/d']);
    expect(reasonsOf(members.a)).toEqual([{
      reason: 'broken-match-prevents-merge', record: 'Patient/d', from: 'Patient/g1', to: 'Patient/g2',
    }]);
    expect(reasonsOf(members.d)).toEqual([{
      reason: 'broken-match-prevents-merge', record: 'Patient/a', from: 'Patient/g3', to: 'Patient/g2',
    }]);
  });

  test('lists a member on two previous golden records once', () => {
    const member = patient('m', 'g1');
    member.link.push({ other: { reference: 'Patient/g3' }, type: 'refer' });
    const args = {
      patient: patient('b', 'g2'),
      previousGoldenRecords: [goldenRecord('g1', 'm'), goldenRecord('g3', 'm')],
      members: { m: member },
      newGolden: goldenRecord('g2', 'e', 'b'),
      scores: matchingB('m'),
    };

    expect(adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' }).moved).toEqual(['Patient/m']);
    expect(links(member)).toEqual(['refer:Patient/g2']);
    const flagArgs = { ...args, members: { m: patient('m', 'g1') }, previousGoldenRecords: [goldenRecord('g1', 'm'), goldenRecord('g3', 'm')] };
    expect(adjudicationMixin.propagateGoldenRecordMove({ ...flagArgs, action: 'flag' }).flagged).toEqual(['Patient/m']);
  });

  test('a broken match between members left behind does not stop a merge', () => {
    const args = setup({ a: patient('a', 'g1', broken('d')), d: patient('d', 'g1') });
    const { moved } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(moved).toEqual(['Patient/a', 'Patient/d']);
  });

  test('skips a golden record with a human-protected member', () => {
    const args = setup({ a: patient('a', 'g1', confirmed('d')), d: patient('d', 'g1', confirmed('a')) });
    const { changed, moved, flagged } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect([changed, moved, flagged]).toEqual([[], [], []]);
    expect(links(args.members.a)).toEqual(['refer:Patient/g1']);
  });

  test('moves human-protected members when protection is ignored', () => {
    const args = setup({ a: patient('a', 'g1', [], [{ ...HUMAN_ADJUDICATION }]) });
    const { moved } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge', ignoreProtection: true });

    expect(moved).toEqual(['Patient/a']);
  });

  test('skips a golden record the moving record is still on', () => {
    const args = setup();
    args.patient.link.push({ other: { reference: 'Patient/g1' }, type: 'refer' });
    const { changed } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(changed).toEqual([]);
  });

  describe('who follows', () => {
    const follow = (args, options = {}) => adjudicationMixin.propagateGoldenRecordMove({ action: 'merge', ...args, ...options });

    test('an auto-level match with a moving record beats a higher-scoring potential match with a staying one', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/b': auto(6), 'Patient/f': potential(100) } };

      expect(follow(args).moved).toEqual(['Patient/a']);
    });

    test('a member with only a potential match with the moving records stays', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/b': potential(5) } };

      expect(follow(args).moved).toEqual([]);
    });

    test('reports the members the follow rule was applied to', () => {
      const args = setup();
      args.scores.d = {};

      expect(follow(args).considered).toEqual(['Patient/a', 'Patient/d']);
    });

    test('a member that matches a staying record better than the moving records stays', () => {
      // d matches f, on another golden record, better than b
      const args = setup();
      args.scores.d = { 'Patient/b': auto(4), 'Patient/f': auto(6) };
      const { moved, flagged } = follow(args);

      expect(moved).toEqual(['Patient/a']);
      expect(flagged).toEqual([]);
      expect(links(args.members.d)).toEqual(['refer:Patient/g1']);
      expect(links(args.previousGoldenRecords[0])).toEqual(['seealso:Patient/d']);
    });

    test('a member that no longer matches any moving record stays', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: {} };

      expect(follow(args).moved).toEqual([]);
      expect(links(args.members.a)).toEqual(['refer:Patient/g1']);
    });

    test('a member that could not be matched stays', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: null };

      expect(follow(args).moved).toEqual([]);
    });

    test('a match with a member of the new golden record counts', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/e': auto(5), 'Patient/f': auto(4) } };

      expect(follow(args).moved).toEqual(['Patient/a']);
    });

    test('a member whose best match is another follower follows', () => {
      const args = setup();
      args.scores.d = { 'Patient/a': auto(6), 'Patient/b': auto(2) };

      expect(follow(args).moved).toEqual(['Patient/a', 'Patient/d']);
    });

    test('a member whose best match stays, stays too', () => {
      // a matches f better than b, so it stays; d matches a best, so it stays with a
      const args = setup();
      args.scores = { a: { 'Patient/b': auto(4), 'Patient/f': auto(6) }, d: { 'Patient/a': auto(6), 'Patient/b': auto(4) } };

      expect(follow(args).moved).toEqual([]);
    });

    test('a member that matches a record held back by a broken match better than the moving records stays with it', () => {
      // a has a broken match with e, on g2; d matches a better than b
      const args = setup({ a: patient('a', 'g1', broken('e')), d: patient('d', 'g1') });
      args.scores = { a: { 'Patient/b': auto(5) }, d: { 'Patient/a': auto(6), 'Patient/b': auto(4) } };
      const { moved, flagged } = follow(args);

      expect(moved).toEqual([]);
      expect(flagged).toEqual(['Patient/a']);
      expect(links(args.previousGoldenRecords[0])).toEqual(['seealso:Patient/a', 'seealso:Patient/d']);
    });

    test('a member with a broken match that would not follow anyway is not flagged', () => {
      const args = setup({ a: patient('a', 'g1', broken('e')) });
      args.scores = { a: { 'Patient/b': auto(4), 'Patient/f': auto(6) } };

      expect(follow(args)).toMatchObject({ changed: [], moved: [], flagged: [] });
    });

    test.each([
      [undefined, []],
      ['stay', []],
      ['follow', ['Patient/a']],
      ['flag', []],
    ])('a tie between a moving and a staying record is settled by tieBreak %s', (tieBreak, moved) => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/b': auto(5), 'Patient/f': auto(5) } };

      expect(follow(args, { tieBreak }).moved).toEqual(moved);
    });

    test.each(['merge', 'flag'])('with %s, a tie flagged by tieBreak flag records the moving record it tied with', (action) => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/e': auto(5), 'Patient/f': auto(5) } };
      const { changed, moved, flagged } = follow(args, { action, tieBreak: 'flag' });

      expect([moved, flagged]).toEqual([[], ['Patient/a']]);
      expect(changed).toEqual([args.members.a]);
      expect(links(args.members.a)).toEqual(['refer:Patient/g1']);
      expect(hasConflictTag(args.members.a)).toBe(true);
      expect(reasonsOf(args.members.a)).toEqual([
        { reason: 'golden-record-move-tie', record: 'Patient/e', from: 'Patient/g1', to: 'Patient/g2' },
      ]);
    });

    test.each(['stay', 'follow'])('tieBreak %s flags nothing', (tieBreak) => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/b': auto(5), 'Patient/f': auto(5) } };

      expect(follow(args, { tieBreak }).flagged).toEqual([]);
    });

    test('tieBreak flag doesn\'t flag a member whose tie is broken once another member follows', () => {
      // a ties b with d; d follows, so d no longer counts as staying
      const args = setup();
      args.scores = { a: { 'Patient/b': auto(5), 'Patient/d': auto(5) }, d: { 'Patient/b': auto(8) } };
      const { moved, flagged } = follow(args, { tieBreak: 'flag' });

      expect(moved).toEqual(['Patient/d', 'Patient/a']);
      expect(flagged).toEqual([]);
    });

    test('tieBreak flag doesn\'t flag a member whose only tie is with a potential match', () => {
      const args = setup({ a: patient('a', 'g1') });
      args.scores = { a: { 'Patient/b': potential(5), 'Patient/f': potential(5) } };

      expect(follow(args, { tieBreak: 'flag' }).flagged).toEqual([]);
    });

    test('tieBreak flag flags a member held back by a broken match only for the broken match', () => {
      // a has a broken match with e, so it's held back; d then ties a, which stays, with b
      const args = setup({ a: patient('a', 'g1', broken('e')), d: patient('d', 'g1') });
      args.scores = { a: { 'Patient/b': auto(5) }, d: { 'Patient/a': auto(5), 'Patient/b': auto(5) } };
      const { moved, flagged } = follow(args, { tieBreak: 'flag' });

      expect(moved).toEqual([]);
      expect(flagged).toEqual(['Patient/a', 'Patient/d']);
      expect(reasonsOf(args.members.a).map((r) => r.reason)).toEqual(['broken-match-prevents-merge']);
      expect(reasonsOf(args.members.d)).toEqual([
        { reason: 'golden-record-move-tie', record: 'Patient/b', from: 'Patient/g1', to: 'Patient/g2' },
      ]);
    });

    test.each(['merge', 'flag'])('with %s, members that match only each other stay', (action) => {
      const args = setup();
      args.scores = { a: { 'Patient/d': auto(10) }, d: { 'Patient/a': auto(10) } };

      expect(follow(args, { action })).toMatchObject({ changed: [], moved: [], flagged: [] });
    });

    test('members that match each other better than the moving record stay', () => {
      const args = setup();
      args.scores = {
        a: { 'Patient/d': auto(10), 'Patient/f': auto(9), 'Patient/b': auto(1) },
        d: { 'Patient/a': auto(10), 'Patient/f': auto(9), 'Patient/b': auto(1) },
      };

      expect(follow(args).moved).toEqual([]);
    });

    test.each([false, true])('the outcome doesn\'t depend on the order of the previous golden records (reversed: %s)', (reverse) => {
      // b was on g1 (with a) and g3 (with d); a matches d best, and d matches b best
      const previousGoldenRecords = [goldenRecord('g1', 'a'), goldenRecord('g3', 'd')];
      const args = {
        patient: patient('b', 'g2'),
        previousGoldenRecords: reverse ? previousGoldenRecords.reverse() : previousGoldenRecords,
        members: { a: patient('a', 'g1'), d: patient('d', 'g3') },
        newGolden: goldenRecord('g2', 'e', 'b'),
        scores: { a: { 'Patient/d': auto(10), 'Patient/b': auto(5) }, d: { 'Patient/a': auto(10), 'Patient/b': auto(20) } },
      };

      expect(follow(args).moved.sort()).toEqual(['Patient/a', 'Patient/d']);
    });

    test('flag flags only the members that would follow', () => {
      const args = setup();
      args.scores.d = { 'Patient/b': auto(4), 'Patient/f': auto(6) };

      expect(follow(args, { action: 'flag' }).flagged).toEqual(['Patient/a']);
      expect(hasConflictTag(args.members.d)).toBe(false);
    });
  });

  test('changes nothing when no members remain', () => {
    const args = setup({});
    const { changed } = adjudicationMixin.propagateGoldenRecordMove({ ...args, action: 'merge' });

    expect(changed).toEqual([]);
    expect(args.previousGoldenRecords[0].link).toEqual([]);
  });
});

describe('bestMatchScores', () => {
  test('gives each record its strongest match under any rule, an auto-level match beating any potential match', () => {
    const scores = adjudicationMixin.bestMatchScores([
      { autoMatchResults: [{ _id: 'a', _score: 6 }], potentialMatchResults: [{ _id: 'b', _score: 3 }], conflictsMatchResults: [] },
      { autoMatchResults: [], potentialMatchResults: [{ _id: 'a', _score: 9 }, { _id: 'c', _score: '4' }], conflictsMatchResults: [{ _id: 'b', _score: 2 }] },
    ]);

    expect(scores).toEqual({
      'Patient/a': { auto: true, score: 6, potential: true },
      'Patient/b': { auto: true, score: 2, potential: true },
      'Patient/c': { auto: false, score: 4, potential: true },
    });
  });

  test('says whether a record was only an auto-level match', () => {
    const scores = adjudicationMixin.bestMatchScores([
      { autoMatchResults: [{ _id: 'a', _score: 6 }], potentialMatchResults: [], conflictsMatchResults: [{ _id: 'b', _score: 2 }] },
    ]);

    expect(scores).toEqual({ 'Patient/a': { auto: true, score: 6, potential: false }, 'Patient/b': { auto: true, score: 2, potential: false } });
  });

  test('decides from each rule\'s auto-match threshold whether a hit reached it, whatever list it is in', () => {
    // matching lists a potential match on the best auto match's golden record as an auto match
    const scores = adjudicationMixin.bestMatchScores([
      { rule: { autoMatchThreshold: 5 }, autoMatchResults: [{ _id: 'a', _score: 6 }, { _id: 'b', _score: 3 }], potentialMatchResults: [], conflictsMatchResults: [] },
    ]);

    expect(scores).toEqual({
      'Patient/a': { auto: true, score: 6, potential: false },
      'Patient/b': { auto: false, score: 3, potential: true },
    });
  });

  test('ignores records FHIR did not return', () => {
    const scores = adjudicationMixin.bestMatchScores([
      { autoMatchResults: [{ _id: 'gone', _score: 9 }], potentialMatchResults: [{ _id: 'a', _score: 3 }], conflictsMatchResults: [] },
    ], ['a']);

    expect(scores).toEqual({ 'Patient/a': { auto: false, score: 3, potential: true } });
  });

  test('is empty without results', () => {
    expect(adjudicationMixin.bestMatchScores(undefined)).toEqual({});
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
