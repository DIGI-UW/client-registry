'use strict';
/**
 * Helpers for the client registry's record of human match decisions.
 *
 * A confirmed match records that a person reviewed two records and decided they belong to the same golden record.
 * Like a broken match, it is stored as an extension on both records of the pair, with a `valueReference` pointing at
 * the other record. Records with a confirmed partner on their golden record, or with the `humanAdjudication` tag
 * that the resolve page adds, are "human-protected": auto matching must not move them, only flag them for re-review.
 *
 * Flags raised for re-review carry a reason extension recording what changed, since re-running matching may no
 * longer show it.
 */
const _ = require('lodash');
const URI = require('urijs');
const { format } = require('date-fns');
const config = require('../config');

const DEFAULT_CR_BASE_URI = 'http://openclientregistry.org/fhir';

const crBaseURI = () => config.get('systems:CRBaseURI') || DEFAULT_CR_BASE_URI;
const confirmedMatchURI = () => config.get('systems:confirmedMatch:uri') || 'http://clientregistry.org/confirmedMatch';
const flagReasonURI = () => config.get('systems:matchFlagReason:uri') || 'http://clientregistry.org/matchFlagReason';
const brokenMatchURI = () => config.get('systems:brokenMatch:uri');
const matchIssuesURI = () => URI(crBaseURI()).segment('matchIssues').toString();

/** Reasons recorded when a record is flagged for re-review. */
const FLAG_REASONS = {
  /** A human-protected record auto-matched a record on a different golden record. */
  CONFIRMED_RECORD_MATCHES_ELSEWHERE: 'confirmed-record-matches-elsewhere',
  /** A record left this record's golden record for another existing golden record. */
  GOLDEN_RECORD_MEMBER_MOVED: 'golden-record-member-moved',
  /** A record left this record's golden record for a new one because it no longer matched anything. */
  GOLDEN_RECORD_MEMBER_SPLIT: 'golden-record-member-split',
};

const isRegistryExtension = (extension) => {
  return !!extension && [brokenMatchURI(), confirmedMatchURI(), flagReasonURI()].includes(extension.url);
};

const isRegistryTag = (tag) => {
  return !!tag && typeof tag.system === 'string' &&
    (tag.system.startsWith(crBaseURI()) || tag.system.startsWith(DEFAULT_CR_BASE_URI));
};

const sameTag = (tag1, tag2) => tag1.system === tag2.system && tag1.code === tag2.code;

/** Removes the registry's own extensions from a Patient sent by a source system, which can't make those decisions. */
const removeRegistryExtensions = (resource) => {
  if (resource.extension) {
    resource.extension = resource.extension.filter((ext) => !isRegistryExtension(ext));
  }
};

/**
 * Removes the registry's own tags from a Patient sent by a source system, so a source can't mark its records as
 * human-adjudicated or flagged. The submitting system (`clientid`) and CSV upload (`tag/csv`) tags are kept, since
 * sources send those.
 */
const removeRegistryTags = (resource) => {
  if (!resource.meta || !resource.meta.tag) {
    return;
  }
  const sourceTagSystems = [];
  for (const base of [crBaseURI(), DEFAULT_CR_BASE_URI]) {
    sourceTagSystems.push(URI(base).segment('clientid').toString(), URI(base).segment('tag').segment('csv').toString());
  }
  resource.meta.tag = resource.meta.tag.filter((tag) => !isRegistryTag(tag) || sourceTagSystems.includes(tag.system));
};

/**
 * Combines a resubmitted Patient with the version already stored in the client registry. Fields in `submitted`
 * overwrite those in `stored`; fields the submitting system doesn't send are kept. A list the submitting system sends,
 * such as `identifier` or `name`, replaces the stored one whole.
 *
 * The registry's own extensions (broken matches, confirmed matches and flag reasons) and tags are always kept, since
 * source systems don't know about them. When the source system sends `extension` or `meta.tag`, its list replaces
 * whatever it sent before rather than being merged position by position.
 *
 * @param stored The Patient currently stored in the client registry. It is modified in place.
 * @param submitted The Patient as resubmitted by the source system
 * @returns The merged Patient
 */
const mergeSubmittedPatient = (stored, submitted) => {
  const registryExtensions = _.cloneDeep((stored.extension || []).filter(isRegistryExtension));
  const registryTags = _.cloneDeep(((stored.meta && stored.meta.tag) || []).filter(isRegistryTag));
  const submittedExtensions = submitted.extension;
  const submittedTags = submitted.meta && submitted.meta.tag;

  // _.merge would pair list entries by position, so a shorter list would overwrite the first few stored entries and
  // leave the rest
  const merged = _.mergeWith(stored, _.omit(submitted, ['extension', 'meta.tag']), (storedValue, submittedValue) => {
    if (Array.isArray(submittedValue)) {
      return submittedValue;
    }
  });
  if (submittedExtensions) {
    merged.extension = _.cloneDeep(submittedExtensions.filter((ext) => !isRegistryExtension(ext))).concat(registryExtensions);
  }
  if (submittedTags) {
    const tags = _.cloneDeep(submittedTags);
    for (const tag of registryTags) {
      if (!tags.find((existing) => sameTag(existing, tag))) {
        tags.push(tag);
      }
    }
    merged.meta = merged.meta || {};
    merged.meta.tag = tags;
  }
  return merged;
};

/** @returns The references (e.g. `Patient/123`) of every record confirmed as a match for `resource` */
const getConfirmedMatches = (resource) => {
  return (resource.extension || [])
    .filter((ext) => ext.url === confirmedMatchURI() && ext.valueReference && ext.valueReference.reference)
    .map((ext) => ext.valueReference.reference);
};

/**
 * Records that `resource` was confirmed as a match for `reference`. Only changes this side of the pair; callers must
 * also update the other record.
 *
 * @returns true if `resource` was changed
 */
const addConfirmedMatch = (resource, reference) => {
  if (getConfirmedMatches(resource).includes(reference)) {
    return false;
  }
  resource.extension = resource.extension || [];
  resource.extension.push({ url: confirmedMatchURI(), valueReference: { reference } });
  return true;
};

/**
 * Removes any confirmed match between `resource` and `reference`. Only changes this side of the pair.
 *
 * @returns true if `resource` was changed
 */
const removeConfirmedMatch = (resource, reference) => {
  if (!resource.extension) {
    return false;
  }
  const before = resource.extension.length;
  resource.extension = resource.extension.filter((ext) => {
    return !(ext.url === confirmedMatchURI() && ext.valueReference && ext.valueReference.reference === reference);
  });
  return resource.extension.length !== before;
};

const hasHumanAdjudicationTag = (resource) => {
  const systems = [crBaseURI(), DEFAULT_CR_BASE_URI].map((base) => URI(base).segment('humanAdjudication').toString());
  return !!(resource.meta && resource.meta.tag && resource.meta.tag.find((tag) => {
    return tag.code === 'humanAdjudication' && systems.includes(tag.system);
  }));
};

/**
 * Decides whether `resource` is human-protected, in which case auto matching must not move it off its golden record.
 *
 * @param resource The record being matched
 * @param goldenRecordMembers References (e.g. `Patient/123`) of every record on the golden record(s) `resource` is
 *  currently linked to
 * @returns true if `resource` has the `humanAdjudication` tag or a confirmed match with another member
 */
const isHumanProtected = (resource, goldenRecordMembers) => {
  if (hasHumanAdjudicationTag(resource)) {
    return true;
  }
  const self = `Patient/${resource.id}`;
  return getConfirmedMatches(resource).some((reference) => reference !== self && goldenRecordMembers.includes(reference));
};

/**
 * Works out how confirmed matches change when a reviewer saves the resolve page.
 *
 * A pair of records that ends up on the same golden record is confirmed only if one of them is `resolvingFrom` or was
 * moved by the reviewer, since those are the decisions the reviewer actually made; other records on the page are
 * left as they were. Every pair on the page that ends up on different golden records loses any confirmation. A record
 * that moved to another golden record also loses its confirmations with records not on the page, unless they're on
 * the golden record it moved to.
 *
 * @param resolves The resolve page payload: one `{id, uid, ouid}` per record on the page, where `uid` is the golden
 *  record id it ends up on and `ouid` the one it started on
 * @param resources Map from Patient id to the current resource, covering every record on the page and every record
 *  confirmed with a record that moved. Resources are modified in place.
 * @param resolvingFrom Id of the record the resolve page was opened for
 * @returns The ids of the resources that were changed
 */
const applyReviewConfirmations = (resolves, resources, resolvingFrom) => {
  const changed = new Set();
  const update = (id, change) => {
    if (resources[id] && change(resources[id])) {
      changed.add(id);
    }
  };
  const goldenOf = {};
  const decided = new Set([resolvingFrom]);
  for (const resolve of resolves) {
    goldenOf[resolve.id] = resolve.uid;
    if (resolve.uid !== resolve.ouid) {
      decided.add(resolve.id);
    }
  }

  for (let i = 0; i < resolves.length; i++) {
    for (let j = i + 1; j < resolves.length; j++) {
      const a = resolves[i].id;
      const b = resolves[j].id;
      if (a === b) {
        continue;
      }
      if (goldenOf[a] !== goldenOf[b]) {
        update(a, (res) => removeConfirmedMatch(res, `Patient/${b}`));
        update(b, (res) => removeConfirmedMatch(res, `Patient/${a}`));
      } else if (decided.has(a) || decided.has(b)) {
        update(a, (res) => addConfirmedMatch(res, `Patient/${b}`));
        update(b, (res) => addConfirmedMatch(res, `Patient/${a}`));
      }
    }
  }

  for (const resolve of resolves) {
    if (resolve.uid === resolve.ouid || !resources[resolve.id]) {
      continue;
    }
    for (const partnerRef of getConfirmedMatches(resources[resolve.id])) {
      const partnerId = partnerRef.split('/')[1];
      if (Object.hasOwn(goldenOf, partnerId)) {
        continue;
      }
      const partner = resources[partnerId];
      const partnerGolden = partner && partner.link && partner.link[0] && partner.link[0].other.reference.split('/')[1];
      if (partnerGolden === resolve.uid) {
        continue;
      }
      update(resolve.id, (res) => removeConfirmedMatch(res, partnerRef));
      update(partnerId, (res) => removeConfirmedMatch(res, `Patient/${resolve.id}`));
    }
  }
  return Array.from(changed);
};

const flagReasonField = (extension, field) => {
  const sub = extension.extension && extension.extension.find((ext) => ext.url === field);
  if (!sub) {
    return undefined;
  }
  return sub.valueCode || (sub.valueReference && sub.valueReference.reference);
};

/**
 * Flags `resource` for re-review: adds the `conflictMatches` match-issue tag, so it appears on the Review screen,
 * and a reason extension describing what happened. A reason identical to one already recorded is not added again.
 *
 * @param resource The record to flag. It is modified in place.
 * @param reason One of `FLAG_REASONS`
 * @param record Reference of the record that matched elsewhere or left the golden record
 * @param from Reference of the golden record involved
 * @param to Optional reference of the golden record `record` matched or moved to
 * @returns true if `resource` was changed
 */
const flagForReview = (resource, { reason, record, from, to }) => {
  let changed = false;
  resource.meta = resource.meta || {};
  resource.meta.tag = resource.meta.tag || [];
  const conflictTag = { system: matchIssuesURI(), code: 'conflictMatches', display: 'Conflict On Match' };
  if (!resource.meta.tag.find((tag) => sameTag(tag, conflictTag))) {
    resource.meta.tag.push(conflictTag);
    changed = true;
  }

  resource.extension = resource.extension || [];
  const exists = resource.extension.find((ext) => {
    return ext.url === flagReasonURI() &&
      flagReasonField(ext, 'reason') === reason &&
      flagReasonField(ext, 'record') === record &&
      flagReasonField(ext, 'from') === from &&
      flagReasonField(ext, 'to') === to;
  });
  if (!exists) {
    const fields = [
      { url: 'reason', valueCode: reason },
      { url: 'record', valueReference: { reference: record } },
      { url: 'from', valueReference: { reference: from } },
    ];
    if (to) {
      fields.push({ url: 'to', valueReference: { reference: to } });
    }
    fields.push({ url: 'date', valueDateTime: format(new Date(), "yyyy-MM-dd'T'HH:mm:ssxxx") });
    resource.extension.push({ url: flagReasonURI(), extension: fields });
    changed = true;
  }
  return changed;
};

/** @returns true if `resource` has been flagged for re-review and not yet resolved */
const hasFlagReasons = (resource) => {
  return !!(resource.extension && resource.extension.find((ext) => ext.url === flagReasonURI()));
};

/**
 * Removes the flag reasons from `resource` once it no longer has the `conflictMatches` tag.
 *
 * @returns true if `resource` was changed
 */
const clearResolvedFlagReasons = (resource) => {
  const flagged = resource.meta && resource.meta.tag && resource.meta.tag.find((tag) => tag.code === 'conflictMatches');
  if (flagged || !resource.extension) {
    return false;
  }
  const before = resource.extension.length;
  resource.extension = resource.extension.filter((ext) => ext.url !== flagReasonURI());
  return resource.extension.length !== before;
};

/** @returns References of the records a golden record links to, excluding `replaced-by` links */
const goldenRecordMembers = (goldenRecord) => {
  return (goldenRecord.link || [])
    .filter((link) => link.type !== 'replaced-by' && link.other && link.other.reference)
    .map((link) => link.other.reference);
};

/**
 * Works out which records to flag when `patient` leaves golden records that still contain a human-protected member.
 *
 * Only call this when `patient` itself was not human-protected, since protected records don't leave.
 *
 * @param patient The re-matched record, with its new links already set
 * @param previousGoldenRecords The golden records `patient` was linked to before re-matching, as they were then
 * @param members Map from Patient id to the current resource of every other record on those golden records
 * @param movedToExisting true if `patient` auto-matched an existing golden record, false if it got a new one
 * @returns The members that were flagged, modified in place, including any that already had the same flag
 */
const flagRecordsLeftBehind = (patient, previousGoldenRecords, members, movedToExisting) => {
  const self = `Patient/${patient.id}`;
  const newGoldenRefs = (patient.link || []).map((link) => link.other.reference);
  const flagged = [];
  for (const golden of previousGoldenRecords) {
    const goldenRef = `Patient/${golden.id}`;
    if (newGoldenRefs.includes(goldenRef)) {
      continue;
    }
    const originalMembers = goldenRecordMembers(golden);
    const remaining = originalMembers
      .filter((reference) => reference !== self)
      .map((reference) => members[reference.split('/')[1]])
      .filter(Boolean);
    if (!remaining.some((member) => isHumanProtected(member, originalMembers))) {
      continue;
    }
    for (const member of remaining) {
      flagForReview(member, {
        reason: movedToExisting ? FLAG_REASONS.GOLDEN_RECORD_MEMBER_MOVED : FLAG_REASONS.GOLDEN_RECORD_MEMBER_SPLIT,
        record: self,
        from: goldenRef,
        to: newGoldenRefs[0],
      });
      if (!flagged.includes(member)) {
        flagged.push(member);
      }
    }
  }
  return flagged;
};

module.exports = {
  FLAG_REASONS,
  goldenRecordMembers,
  flagRecordsLeftBehind,
  mergeSubmittedPatient,
  removeRegistryExtensions,
  removeRegistryTags,
  getConfirmedMatches,
  addConfirmedMatch,
  removeConfirmedMatch,
  isHumanProtected,
  applyReviewConfirmations,
  flagForReview,
  hasFlagReasons,
  clearResolvedFlagReasons,
};
