'use strict';
const URI = require('urijs');
const async = require('async');
const uuid4 = require('uuid/v4');
const uuid5 = require('uuid/v5');
const _ = require('lodash');
const { format } = require('date-fns');
const NodeCache = require( "node-cache" );
const crCache = new NodeCache();
const lodash = require('lodash');
const fhirWrapper = require('../fhir')();
const medMatching = require('../medMatching')();
const esMatching = require('../esMatching');
const cacheFHIR = require('../tools/cacheFHIR');
const adjudicationMixin = require('./adjudicationMixin');
const logger = require('../winston');
const config = require('../config');
// lib/routes/match.js also reads and writes the match issue and automatch tags, so both must build these systems the
// same way.
const matchAutoURI = URI("http://openclientregistry.org/fhir").segment('automatch').toString();
const matchIssuesURI = URI(config.get("systems:CRBaseURI")).segment('matchIssues').toString();
const reprocessingURI = URI("http://openclientregistry.org/fhir").segment('require-reprocess').toString();
const processingPatients = [];
let reprocessing_running = false;

function closeCSVAuditEvent(event) {
  let eventCopy = lodash.cloneDeep(event);
  event.entity = [];
  if(!event.extension) {
    event.extension = [];
  }
  if(Array.isArray(eventCopy.extension)) {
    for(let extInd in eventCopy.extension) {
      if(eventCopy.extension[extInd].url === 'http://openclientregistry.org/fhir/extension/csvauditreport' ) {
        eventCopy.extension.splice(extInd, 1);
        break;
      }
    }
  }
  eventCopy.id = uuid4();
  event.extension.push({
    url: 'http://openclientregistry.org/fhir/extension/csvauditreport',
    valueReference: {
      reference: `AuditEvent/${eventCopy.id}`
    }
  });
  let bundle = {
    resourceType: 'Bundle',
    type: 'batch',
    entry: [{
      resource: event,
      request: {
        method: 'PUT',
        url: `AuditEvent/${event.id}`
      }
    }, {
      resource: eventCopy,
      request: {
        method: 'PUT',
        url: `AuditEvent/${eventCopy.id}`
      }
    }]
  };
  fhirWrapper.saveResource({
    resourceData: bundle
  }, () => {});
}
function createCSVUploadAudEvent(operSummary, auditBundle, req) {
  let processing = crCache.get(`processingCSVReport_${operSummary.csvCode}`);
  let saving = crCache.get(`savingCSVReport_${operSummary.csvCode}`);
  if(processing || saving) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        createCSVUploadAudEvent(operSummary, auditBundle, req).then(() => {
          resolve();
        }).catch((err) => {
          reject(err);
        });
      }, 3000);
    });
  } else {
    crCache.set(`processingCSVReport_${operSummary.csvCode}`, true);
    return new Promise((resolve, reject) => {
      if(!operSummary.csvCode) {
        crCache.del(`processingCSVReport_${operSummary.csvCode}`);
        return reject();
      }
      if(!operSummary.submittedResource) {
        crCache.del(`processingCSVReport_${operSummary.csvCode}`);
        return reject();
      }

      //populate scores of automatches
      for(let autoIndex in operSummary.FHIRAutoMatches) {
        for(let esmatch of operSummary.ESMatches) {
          for(let esauto of esmatch.autoMatchResults) {
            if(esauto._id === operSummary.FHIRAutoMatches[autoIndex].resource.id) {
              operSummary.FHIRAutoMatches[autoIndex].score = esauto._score;
              operSummary.FHIRAutoMatches[autoIndex].threshold = esmatch.rule.autoMatchThreshold;
            }
          }
        }
      }

      //populate scores of potential matches
      for(let autoIndex in operSummary.FHIRPotentialMatches) {
        for(let esmatch of operSummary.ESMatches) {
          for(let esauto of esmatch.potentialMatchResults) {
            if(esauto._id === operSummary.FHIRPotentialMatches[autoIndex].resource.id) {
              operSummary.FHIRPotentialMatches[autoIndex].score = esauto._score;
              operSummary.FHIRPotentialMatches[autoIndex].threshold = esmatch.rule.potentialMatchThreshold;
            }
          }
        }
      }
      let matches = {
        autoMatches: operSummary.FHIRAutoMatches,
        potentialMatches: operSummary.FHIRPotentialMatches,
        FHIRConflictsMatches: operSummary.FHIRConflictsMatches
      };
      let event;
      let eventIndexInBundle;
      async.series([
        (callback) => {
          eventIndexInBundle = auditBundle.entry.findIndex((entry) => {
            return entry.resource.id === uuid5(operSummary.csvCode.toString(), '00b3ffab-450c-4407-9e59-05034a271da7');
          });
          if(eventIndexInBundle !== -1) {
            event = auditBundle.entry[eventIndexInBundle].resource;
          }
          return callback(null);
        },
        (callback) => {
          if(event) {
            return callback(null);
          }
          event = crCache.get(`csvreport_${operSummary.csvCode}`);
          if(event) {
            try {
              event = JSON.parse(event);
            } catch (error) {
              logger.error(error);
            }
          }
          return callback(null);
        },
        (callback) => {
          if(event) {
            return callback(null);
          }
          fhirWrapper.getResource({
            resource: 'AuditEvent',
            id: uuid5(operSummary.csvCode.toString(), '00b3ffab-450c-4407-9e59-05034a271da7'),
            noCaching: true
          }, (audit) => {
            if(audit && audit.resourceType !== 'OperationOutcome') {
              event = audit;
            }
            return callback(null);
          });
        }
      ], () => {
        if(!event) {
          event = {
            id: uuid5(operSummary.csvCode.toString(), '00b3ffab-450c-4407-9e59-05034a271da7'),
            resourceType: 'AuditEvent',
            meta: {
              tag: [{
                system : 'http://openclientregistry.org/tag/csv',
                code: operSummary.csvCode,
                display: 'CSV Upload'
              }]
            },
            recorded: format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx"),
            agent: [{
              requestor: true,
              network: {
                address: req.ip.split(':').pop(),
                type: '2'
              }
            }],
            source: {
              type: {
                system: 'http://terminology.hl7.org/CodeSystem/security-source-type',
                code: '4'
              }
            },
            entity: [{
              what: {
                reference: `${operSummary.submittedResource.resourceType}/${operSummary.submittedResource.id}`
              },
              name: 'submittedResource',
              detail: [{
                type: 'submittedPatient',
                valueString: JSON.stringify(operSummary.submittedResource)
              }, {
                type: 'match',
                valueString: JSON.stringify(matches)
              }]
            }]
          };
          if(operSummary.cruid.length > 0) {
            event.entity[0].detail.push({
              type: 'CRUID',
              valueString: operSummary.cruid[0]
            });
          }
          crCache.set(`csvreport_${operSummary.csvCode}`, JSON.stringify(event), 300);
          auditBundle.entry.push({
            resource: event,
            request: {
              method: 'PUT',
              url: `AuditEvent/${event.id}`
            }
          });
          crCache.del(`processingCSVReport_${operSummary.csvCode}`);
          saveCSVUploadAudiEvent(operSummary.csvCode);
          return resolve();
        }
        if(event.entity && event.entity.length >= 500) {
          closeCSVAuditEvent(event);
        }

        //check if matches of this uploaded CSV are among the processed patients from this same CSV and add this patient to those matches
        let entity = {
          what: {
            reference: `${operSummary.submittedResource.resourceType}/${operSummary.submittedResource.id}`
          },
          name: 'submittedResource',
          detail: [{
            type: 'submittedPatient',
            valueString: JSON.stringify(operSummary.submittedResource)
          }, {
            type: 'match',
            valueString: JSON.stringify(matches)
          }]
        };
        if(operSummary.cruid.length > 0) {
          entity.detail.push({
            type: 'CRUID',
            valueString: operSummary.cruid[0]
          });
        }
        event.entity.push(entity);
        for(let auto of operSummary.FHIRAutoMatches) {
          let csvTag = getCSVTag(auto.resource);
          if(csvTag && csvTag.code === operSummary.csvCode) {
            for(let index in event.entity) {
              let entity = event.entity[index];
              if(entity.what.reference === `Patient/${auto.resource.id}`) {
                let detIndex = entity.detail.findIndex((det) => {
                  return det.type === 'match';
                });
                if(detIndex === -1) {
                  continue;
                }
                let details = entity.detail[detIndex].valueString;
                try {
                  details = JSON.parse(details);
                } catch (error) {
                  logger.error(error);
                }
                let exist = details.autoMatches && details.autoMatches.find((mtch) => {
                  return mtch.resource.id === operSummary.submittedResource.id;
                });
                if(exist) {
                  continue;
                }
                details.autoMatches.push({
                  resource: operSummary.submittedResource,
                  score: auto.score,
                  threshold: auto.threshold
                });
                event.entity[index].detail[detIndex].valueString = JSON.stringify(details);
              }
            }
          }
        }

        for(let potential of operSummary.FHIRPotentialMatches) {0;
          let csvTag = getCSVTag(potential.resource);
          if(csvTag && csvTag.code === operSummary.csvCode) {
            for(let index in event.entity) {
              let entity = event.entity[index];
              if(entity.what.reference === `Patient/${potential.resource.id}`) {
                let detIndex = entity.detail.findIndex((det) => {
                  return det.type === 'match';
                });
                if(detIndex === -1) {
                  continue;
                }
                let details = entity.detail[detIndex].valueString;
                try {
                  details = JSON.parse(details);
                } catch (error) {
                  logger.error(error);
                }
                let exist = details.potentialMatches && details.potentialMatches.find((mtch) => {
                  return mtch.resource.id === operSummary.submittedResource.id;
                });
                if(exist) {
                  continue;
                }
                details.potentialMatches.push({
                  resource: operSummary.submittedResource,
                  score: potential.score,
                  threshold: potential.threshold
                });
                event.entity[index].detail[detIndex].valueString = JSON.stringify(details);
              }
            }
          }
        }
        crCache.set(`csvreport_${operSummary.csvCode}`, JSON.stringify(event), 300);
        if(eventIndexInBundle !== -1) {
          auditBundle.entry[eventIndexInBundle].resource = event;
        } else {
          auditBundle.entry.push({
            resource: event,
            request: {
              method: 'PUT',
              url: `AuditEvent/${event.id}`
            }
          });
        }
        crCache.del(`processingCSVReport_${operSummary.csvCode}`);
        saveCSVUploadAudiEvent(operSummary.csvCode);
        return resolve();
      });
    });
  }
}

function saveCSVUploadAudiEvent(csvCode) {
  return new Promise((resolve, reject) => {
    let scheduled = crCache.get(`scheduledSavingCSVReport_${csvCode}`);
    if(scheduled) {
      return resolve();
    } else {
      crCache.set(`scheduledSavingCSVReport_${csvCode}`, true);
      setTimeout(() => {
        crCache.del(`scheduledSavingCSVReport_${csvCode}`);
        crCache.set(`savingCSVReport_${csvCode}`, true);
        let event = crCache.get(`csvreport_${csvCode}`);
        try {
          event = JSON.parse(event);
        } catch (error) {
          logger.error(error);
        }
        let csvUploadAuditBundle = {
          resourceType: 'Bundle',
          type: 'batch',
          entry: [{
            resource: event,
            request: {
              method: 'PUT',
              url: `AuditEvent/${event.id}`
            }
          }]
        };
        fhirWrapper.saveResource({
          resourceData: csvUploadAuditBundle
        }, (err) => {
          crCache.del(`savingCSVReport_${csvCode}`);
          if(err) {
            return reject();
          }
          resolve();
        });
      }, 3000);
    }
  });
}
function createAddPatientAudEvent(operationSummary, req) {
  const auditBundle = {};
  auditBundle.type = 'batch';
  auditBundle.resourceType = 'Bundle';
  auditBundle.entry = [];
  for (const operSummary of operationSummary) {
    let action;
    if (operSummary.action === 'create') {
      action = 'C';
    } else if (operSummary.action === 'update') {
      action = 'U';
    }
    const ipAddress = req.ip.split(':').pop();
    const auditEvent = {
      id: uuid4(),
      resourceType: 'AuditEvent',
      type: {
        system: 'http://dicom.nema.org/resources/ontology/DCM',
        code: '110110'
      },
      subtype: [{
        system: 'http://hl7.org/fhir/restful-interaction',
        code: operSummary.action,
      }],
      action,
      recorded: format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx"),
      agent: [{
        requestor: true,
        network: {
          address: ipAddress,
          type: '2'
        }
      }],
      source: {
        type: {
          system: 'http://terminology.hl7.org/CodeSystem/security-source-type',
          code: '4'
        }
      }
    };
    if (operSummary.outcome) {
      auditEvent.outcome = operSummary.outcome;
      auditEvent.outcomeDesc = operSummary.outcomeDesc;
    } else {
      auditEvent.outcome = '0';
      auditEvent.outcomeDesc = 'Success';
    }
    auditEvent.entity = [];
    if (operSummary.cruid && operSummary.cruid.length > 0) {
      for (const cruid of operSummary.cruid) {
        auditEvent.entity.push({
          name: 'CRUID',
          what: {
            reference: cruid
          }
        });
      }
    }
    if (operSummary.FHIRAutoMatches && operSummary.FHIRAutoMatches.length > 0) {
      for (const match of operSummary.FHIRAutoMatches) {
        auditEvent.entity.push({
          name: 'match',
          what: {
            reference: match.resource.resourceType + '/' + match.resource.id
          }
        });
      }
    }
    // records moved or flagged for re-review because of the submission (see handleMembersLeftBehind)
    for (const reference of operSummary.movedRecords || []) {
      auditEvent.entity.push({ name: 'movedRecord', what: { reference } });
    }
    for (const reference of operSummary.flaggedRecords || []) {
      auditEvent.entity.push({ name: 'flaggedRecord', what: { reference } });
    }

    if (operSummary.submittedResource) {
      const submRes = {
        name: 'submittedResource',
        what: {
          reference: operSummary.submittedResource.resourceType + '/' + operSummary.submittedResource.id
        },
        detail: [{
          type: 'resource',
          valueString: JSON.stringify(operSummary.submittedResource)
        }]
      };
      if (operSummary.ESMatches && Array.isArray(operSummary.ESMatches)) {
        for (const esmatch of operSummary.ESMatches) {
          let match = {
            rule: esmatch.rule,
            potentialMatches: esmatch.potentialMatchResults,
            autoMatches: esmatch.autoMatchResults,
            conflictMatches: esmatch.conflictsMatchResults,
            query: esmatch.query
          };
          match = JSON.stringify(match);
          submRes.detail.push({
            type: 'match',
            valueBase64Binary: Buffer.from(match).toString('base64')
          });
        }
      }
      auditEvent.entity.push(submRes);
    }
    auditBundle.entry.push({
      resource: auditEvent,
      request: {
        method: 'PUT',
        url: `AuditEvent/${auditEvent.id}`,
      }
    });
  }
  return auditBundle;
}

const addPatient = (clientID, patientsBundle, callback) => {
  let autoMatchPatientWithHumanAdjudTag = config.get("matching:autoMatchPatientWithHumanAdjudTag");
  const responseBundle = {
    resourceType: 'Bundle',
    entry: []
  };
  const responseHeaders = {
    CRUID: [],
    patientID: []
  };
  const operationSummary = [];
  if (!clientID) {
    const operSummary = {};
    operSummary.outcome = '4';
    operSummary.outcomeDesc = 'Request didnt include POS/client ID';
    operationSummary.push(operSummary);
    logger.error('No client ID found, cant add patient');
    return callback(true, responseBundle, operationSummary);
  }
  let clientName = '';
  let clients = config.get('clients');
  let clientDetails = clients.find((client) => {
    return client.id === clientID;
  });
  if (clientDetails) {
    clientName = clientDetails.displayName;
  }
  logger.info('Running match for system ' + clientID);

  const addLinks = (patient, goldenRecord) => {
    if (!patient.link || !Array.isArray(patient.link)) {
      patient.link = [];
    }
    let linkExist = patient.link.find((link) => {
      return link.other.reference === 'Patient/' + goldenRecord.id;
    });
    if (!linkExist) {
      patient.link.push({
        other: {
          reference: 'Patient/' + goldenRecord.id
        },
        type: 'refer'
      });
    }

    if (!goldenRecord.link || !Array.isArray(goldenRecord.link)) {
      goldenRecord.link = [];
    }
    linkExist = goldenRecord.link.find((link) => {
      return link.other.reference === 'Patient/' + patient.id;
    });
    if (!linkExist) {
      goldenRecord.link.push({
        other: {
          reference: 'Patient/' + patient.id
        },
        type: 'seealso'
      });
    }
  };

  /**
   * Logs a failure in the follow step and records it in the operation summary, and so in the AuditEvent, as a minor
   * failure: the submitted record was still saved. An outcome already recorded is kept.
   */
  const recordFollowFailure = (operSummary, description) => {
    logger.error(description);
    if (!operSummary.outcome) {
      operSummary.outcome = '4';
      operSummary.outcomeDesc = description;
    }
  };

  /**
   * A batch is answered with 200 even when some of its entries fail, so each entry's own status says whether it was
   * saved.
   *
   * @returns The request URLs (e.g. `Patient/123`) of the entries in `bundle` that `body`, the response to saving it,
   *  reports as not saved
   */
  const failedBatchEntries = (bundle, body) => {
    const responses = (body && body.entry) || [];
    return bundle.entry
      .filter((entry, index) => {
        const status = parseInt(responses[index] && responses[index].response && responses[index].response.status);
        return !(status >= 200 && status <= 299);
      })
      .map((entry) => entry.request.url);
  };

  /** Records in the operation summary, and so in the AuditEvent, that `reference` was flagged for re-review. */
  const recordFlagged = (operSummary, reference) => {
    operSummary.flaggedRecords = operSummary.flaggedRecords || [];
    if (!operSummary.flaggedRecords.includes(reference)) {
      operSummary.flaggedRecords.push(reference);
    }
  };

  /**
   * After a merge moved records onto `patient`'s golden record, they no longer conflict with it and are no longer
   * potential matches for it. Like matches already on the golden record it joined, they count as auto matches. The
   * `potentialMatches` and `conflictMatches` tags are removed once `patient` has no other match of that kind; a record
   * with flag reasons keeps `conflictMatches` until a reviewer resolves it.
   *
   * @param moved References of the records the merge moved
   */
  const promoteMovedMatches = async (patient, moved, operSummary) => {
    const isMoved = (id) => moved.includes(`Patient/${id}`);
    const kinds = [
      { fhir: 'FHIRPotentialMatches', es: 'potentialMatchResults', code: 'potentialMatches', display: 'Potential Matches' },
      { fhir: 'FHIRConflictsMatches', es: 'conflictsMatchResults', code: 'conflictMatches', display: 'Conflict On Match' },
    ];
    for (const kind of kinds) {
      const promoted = (operSummary[kind.fhir] || []).filter((entry) => isMoved(entry.resource.id));
      if (promoted.length === 0) {
        continue;
      }
      operSummary[kind.fhir] = operSummary[kind.fhir].filter((entry) => !isMoved(entry.resource.id));
      // a record can be both a potential match under one rule and a conflict under another
      const autoMatches = operSummary.FHIRAutoMatches || [];
      operSummary.FHIRAutoMatches = autoMatches.concat(promoted.filter((entry) => {
        return !autoMatches.some((auto) => auto.resource.id === entry.resource.id);
      }));
      for (const esmatch of operSummary.ESMatches || []) {
        const hits = esmatch[kind.es].filter((hit) => isMoved(hit['_id']));
        esmatch[kind.es] = esmatch[kind.es].filter((hit) => !isMoved(hit['_id']));
        esmatch.autoMatchResults = esmatch.autoMatchResults.concat(hits);
      }
      if (operSummary[kind.fhir].length === 0) {
        await removeMatchIssueTag(patient, kind.code, kind.display, operSummary);
      }
    }
  };

  /**
   * Removes a match-issue tag from `patient`, both in memory and from the stored record, since a PUT keeps the tags
   * already stored. A record with flag reasons keeps `conflictMatches` until a reviewer resolves it.
   */
  const removeMatchIssueTag = async (patient, code, display, operSummary) => {
    if (code === 'conflictMatches' && adjudicationMixin.hasFlagReasons(patient)) {
      return;
    }
    const tag = { system: matchIssuesURI, code, display };
    const tags = (patient.meta && patient.meta.tag) || [];
    if (!tags.some((existing) => existing.system === tag.system && existing.code === tag.code)) {
      return;
    }
    patient.meta.tag = tags.filter((existing) => !(existing.system === tag.system && existing.code === tag.code));
    await fhirWrapper["$meta-delete"]({
      resourceParameters: { resourceType: 'Parameters', parameter: [{ name: 'meta', valueMeta: { tag } }] },
      resourceType: 'Patient',
      resourceID: patient.id
    }).catch((err) => recordTagRemovalFailure(operSummary, patient, code, err));
  };

  /**
   * Works out a record's `potentialMatches` and `conflictMatches` tags from fresh match results, as resubmitting it
   * would: an auto-level match with a record outside its golden records means `conflictMatches`, and a potential match
   * means `potentialMatches` unless the record also auto-matches someone on its golden records, which makes potential
   * matches there auto matches too. No such match means no tag.
   *
   * Tags to add are added to `member` in memory; tags to remove are returned, to be removed once `member` is saved.
   *
   * @param memberScores The record's strongest matches (see `adjudicationMixin.bestMatchScores`)
   * @param together References of every record on its golden records
   * @param codes The tags to work out
   * @returns `added`: true if a tag was added, so the record needs saving; `remove`: the tags to remove
   */
  const planMatchIssueTags = (member, memberScores, together, codes = ['potentialMatches', 'conflictMatches']) => {
    const matches = Object.entries(memberScores);
    const elsewhere = matches.filter(([reference]) => !together.includes(reference));
    const autoAtHome = matches.some(([reference, match]) => match.auto && together.includes(reference));
    const potentialIssues = autoAtHome ? elsewhere : matches;
    const kinds = [
      { code: 'potentialMatches', display: 'Potential Matches', present: potentialIssues.some(([, match]) => match.potential) },
      { code: 'conflictMatches', display: 'Conflict On Match', present: elsewhere.some(([, match]) => match.auto) },
    ].filter((kind) => codes.includes(kind.code));
    let added = false;
    const remove = [];
    for (const kind of kinds) {
      if (!kind.present) {
        remove.push(kind);
        continue;
      }
      member.meta = member.meta || {};
      member.meta.tag = member.meta.tag || [];
      if (!member.meta.tag.some((tag) => tag.system === matchIssuesURI && tag.code === kind.code)) {
        member.meta.tag.push({ system: matchIssuesURI, code: kind.code, display: kind.display });
        added = true;
      }
    }
    return { added, remove };
  };

  /** @returns Map from id to resource for the Patients with `ids`, or null if they couldn't be loaded */
  const fetchPatients = (ids) => new Promise((resolve) => {
    fhirWrapper.getResource({ resource: 'Patient', query: `_id=${ids.join(',')}`, noCaching: true }, (data, statusCode) => {
      if (statusCode < 200 || statusCode > 299) {
        return resolve(null);
      }
      resolve(Object.fromEntries((data.entry || []).map((entry) => [entry.resource.id, entry.resource])));
    });
  });

  /** @returns Map from `Patient/<id>` to the version a batch or transaction response says it was saved as */
  const savedVersions = (body) => {
    const versions = {};
    for (const entry of (body && body.entry) || []) {
      const found = entry.response && entry.response.location && entry.response.location.match(/(Patient\/[^/]+)\/_history\/([^/]+)/);
      if (found && (!versions[found[1]] || parseInt(found[2]) > parseInt(versions[found[1]]))) {
        versions[found[1]] = found[2];
      }
    }
    return versions;
  };

  /**
   * Moves or flags the records that follow `patient` (see `adjudicationMixin.propagateGoldenRecordMove`), once
   * `patient`'s own changes are saved.
   *
   * The changes are saved as one transaction in which every record is written only if it hasn't changed since it was
   * read, so a record its source system updated meanwhile is never overwritten with old data. If the transaction is
   * rejected, the records are read again: any that changed since they were scored stay as they are, since their own
   * reprocessing matches them again, and the move is worked out again without them. After 3 rejected attempts the
   * records left behind are left as they were; `patient`'s own move stands either way.
   *
   * @param move What `handleMembersLeftBehind` found: `patient`, its previous and new golden records, the records left
   *  behind as read before scoring, their scores, the action and the operation summary
   * @param savedBody The response to saving `patient`'s changes, for the golden records' new versions
   */
  const applyGoldenRecordMove = async (move, savedBody) => {
    const { patient, operSummary, scores, action } = move;
    const memberIds = Object.keys(move.members);
    const scoredVersions = Object.fromEntries(memberIds.map((id) => [id, move.members[id].meta && move.members[id].meta.versionId]));
    const versions = savedVersions(savedBody);
    let goldens = [move.newGoldenRecord, ...move.previousGoldenRecords].map((golden) => {
      const copy = _.cloneDeep(golden);
      copy.meta = copy.meta || {};
      copy.meta.versionId = versions[`Patient/${copy.id}`] || copy.meta.versionId;
      return copy;
    });
    let members = _.cloneDeep(move.members);
    // members that changed since they were scored: they stay as they are, but still count for human protection
    let fixed = [];
    // records already on the new golden record that matched a follower, matched again once: id to scores and version
    const joinedScores = {};
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        const fresh = await fetchPatients(memberIds.concat(goldens.map((golden) => golden.id)));
        if (!fresh) {
          recordFollowFailure(operSummary, `Unable to reload the records left behind by Patient/${patient.id}, so they stay as they were`);
          return;
        }
        members = {};
        fixed = [];
        for (const id of memberIds) {
          if (fresh[id]) {
            members[id] = fresh[id];
          }
          if (!fresh[id] || !fresh[id].meta || fresh[id].meta.versionId !== scoredVersions[id]) {
            fixed.push(id);
            logger.info(`Patient/${id} changed while Patient/${patient.id} moved, so it stays as it is`);
          }
        }
        goldens = goldens.map((golden) => fresh[golden.id]);
        if (goldens.some((golden) => !golden)) {
          recordFollowFailure(operSummary, `A golden record left by Patient/${patient.id} is gone, so the records left behind stay as they were`);
          return;
        }
        if (!adjudicationMixin.goldenRecordMembers(goldens[0]).includes(`Patient/${patient.id}`)) {
          logger.info(`Patient/${patient.id} has left Patient/${goldens[0].id} since, so the records left behind stay as they were`);
          return;
        }
      }
      const [newGolden, ...previousGoldenRecords] = goldens;
      const { changed, moved, flagged, considered } = adjudicationMixin.propagateGoldenRecordMove({
        patient,
        previousGoldenRecords,
        members,
        newGolden,
        action,
        scores,
        tieBreak: config.get('matching:goldenRecordMoveTieBreak'),
        ignoreProtection: autoMatchPatientWithHumanAdjudTag,
        fixed,
      });
      const toSave = new Set(changed);
      const removals = [];
      const retag = (record, recordScores, together, codes) => {
        const { added, remove } = planMatchIssueTags(record, recordScores, together, codes);
        const removable = remove.filter((kind) => {
          const tagged = ((record.meta && record.meta.tag) || []).some((tag) => tag.system === matchIssuesURI && tag.code === kind.code);
          return tagged && !(kind.code === 'conflictMatches' && adjudicationMixin.hasFlagReasons(record));
        });
        // a record losing a tag is written too, so the transaction checks it hasn't changed since it was scored
        if (added || removable.length > 0) {
          toSave.add(record);
        }
        removable.forEach((kind) => removals.push({ member: record, kind }));
      };
      // `patient` leaving, and records following it, can create or settle match issues for every record re-matched here
      for (const reference of considered) {
        const member = members[reference.split('/')[1]];
        if (!scores[member.id]) {
          continue;
        }
        const together = (member.link || [])
          .map((link) => goldens.find((golden) => `Patient/${golden.id}` === link.other.reference))
          .filter(Boolean)
          .flatMap((golden) => adjudicationMixin.goldenRecordMembers(golden));
        retag(member, scores[member.id], together);
      }
      const together = adjudicationMixin.goldenRecordMembers(newGolden);
      // a follower that auto-matches someone it joined is an auto match, unless a person confirmed a link with them
      for (const reference of moved) {
        const follower = members[reference.split('/')[1]];
        const autoMatched = Object.entries(scores[follower.id] || {})
          .some(([other, match]) => match.auto && together.includes(other));
        const confirmed = adjudicationMixin.getConfirmedMatches(follower).some((other) => together.includes(other));
        const tagged = ((follower.meta && follower.meta.tag) || []).some((tag) => tag.system === matchAutoURI && tag.code === 'autoMatches');
        if (autoMatched && !confirmed && !tagged) {
          follower.meta = follower.meta || {};
          follower.meta.tag = follower.meta.tag || [];
          follower.meta.tag.push({ system: matchAutoURI, code: 'autoMatches', display: 'Auto Matches' });
          toSave.add(follower);
        }
      }
      // a record already on the new golden record may have had a match issue with a follower, which joining it settles
      const joinedIds = Array.from(new Set(moved.flatMap((reference) => Object.keys(scores[reference.split('/')[1]] || {}))))
        .filter((reference) => together.includes(reference) && !moved.includes(reference) && reference !== `Patient/${patient.id}`)
        .map((reference) => reference.split('/')[1])
        // a record also left behind is already re-tagged above, with all its golden records
        .filter((id) => !memberIds.includes(id));
      // failures in an attempt that's rejected are left to the next attempt to find again
      const attemptFailures = [];
      const joined = joinedIds.length > 0 ? await fetchPatients(joinedIds) : {};
      if (!joined) {
        attemptFailures.push(`Unable to load the records on Patient/${newGolden.id} that matched a follower, so their match issues weren't updated`);
      }
      for (const id of joinedIds) {
        const record = joined && joined[id];
        if (!record) {
          continue;
        }
        if (!joinedScores[id]) {
          joinedScores[id] = { scores: await matchScores(record), version: record.meta && record.meta.versionId };
        }
        if (!joinedScores[id].scores) {
          attemptFailures.push(`Patient/${id} couldn't be matched, so its match issues weren't updated`);
        }
        // a record changed since it was scored is left to its own reprocessing
        if (!joinedScores[id].scores || joinedScores[id].version !== (record.meta && record.meta.versionId)) {
          continue;
        }
        retag(record, joinedScores[id].scores, together);
      }
      const transaction = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: Array.from(toSave).map((resource) => ({
          resource,
          request: { method: 'PUT', url: `Patient/${resource.id}`, ifMatch: `W/"${resource.meta.versionId}"` },
        })),
      };
      if (transaction.entry.length > 0) {
        const saved = await new Promise((resolve) => {
          fhirWrapper.saveResource({ resourceData: transaction }, (err, body) => resolve(err ? null : body));
        });
        if (!saved) {
          logger.warn(`Saving the records that follow Patient/${patient.id} was rejected (attempt ${attempt}), trying again`);
          continue;
        }
      }
      attemptFailures.forEach((description) => recordFollowFailure(operSummary, description));
      if (moved.length > 0 || flagged.length > 0) {
        logger.info(`Patient/${patient.id} moved to Patient/${newGolden.id} (${action}): moved ${moved.join(', ') || 'none'}; flagged ${flagged.join(', ') || 'none'}`);
        operSummary.movedRecords = moved;
        flagged.forEach((reference) => recordFlagged(operSummary, reference));
      }
      await promoteMovedMatches(patient, moved, operSummary);
      for (const { member, kind } of removals) {
        await removeMatchIssueTag(member, kind.code, kind.display, operSummary);
      }
      if (transaction.entry.length > 0) {
        await new Promise((resolve) => {
          cacheFHIR.fhir2ES({ patientsBundle: transaction }, (err) => {
            if (err) {
              logger.error('An error has occured while caching the records that followed Patient/' + patient.id);
              // a serious failure already recorded, such as caching the moving record, keeps its description
              if (operSummary.outcome !== '8') {
                operSummary.outcome = '8';
                operSummary.outcomeDesc = 'An error has occured while caching the records that followed Patient/' + patient.id + ' into elasticsearch';
              }
            }
            resolve();
          });
        });
      }
      return;
    }
    recordFollowFailure(operSummary, `Saving the records that follow Patient/${patient.id} was rejected 3 times, so they stay as they were`);
  };

  /**
   * Matches each record left behind by `patient` again, so the follow rule can compare its matches (see
   * `adjudicationMixin.propagateGoldenRecordMove`). The search index still has `patient`'s previous data, so each
   * record's score against `patient` is taken from `patient`'s own matching results instead.
   *
   * @param patientESMatches `patient`'s matching results, as `performMatch` reports them
   * @returns Map from member id to its scores, or null for a member that couldn't be matched
   */
  const scoreMembersLeftBehind = async (patient, members, patientESMatches, operSummary) => {
    const self = `Patient/${patient.id}`;
    const patientScores = adjudicationMixin.bestMatchScores(patientESMatches);
    const scores = {};
    for (const member of members) {
      scores[member.id] = await matchScores(member, [patient.id]);
      if (!scores[member.id]) {
        recordFollowFailure(operSummary, `Patient/${member.id} couldn't be matched, so it stays where it is`);
      }
      if (scores[member.id] && patientScores[`Patient/${member.id}`] !== undefined) {
        scores[member.id][self] = patientScores[`Patient/${member.id}`];
      }
    }
    return scores;
  };

  /**
   * Matches `record` against the search index.
   *
   * @param ignoreIds Ids of other records to leave out, besides `record` itself
   * @returns Its strongest matches with records FHIR returned (see `adjudicationMixin.bestMatchScores`), or null if
   *  matching failed
   */
  const matchScores = async (record, ignoreIds = []) => {
    const result = await new Promise((resolve) => {
      esMatching.performMatch({ sourceResource: record, ignoreList: [record.id, ...ignoreIds], currentGoldenLink: '' }, resolve);
    });
    if (result.error) {
      logger.error(`Unable to match Patient/${record.id}: ${result.error}`);
      return null;
    }
    const knownIds = [result.FHIRAutoMatched, result.FHIRPotentialMatches, result.FHIRConflictsMatches]
      .flatMap((bundle) => (bundle && bundle.entry) || [])
      .map((entry) => entry.resource.id);
    return adjudicationMixin.bestMatchScores(result.ESMatches, knownIds);
  };

  /**
   * Handles the records left behind when `patient` moves off its golden records:
   *
   * - unless `autoMatchPatientWithHumanAdjudTag` is set, a golden record that still contains a human-protected member
   *   has every remaining member flagged for re-review;
   * - when `matching.propagateGoldenRecordMoves` is on and `patient` auto-matched an existing golden record, the other
   *   golden records' members that match it better than what stays behind follow it or are flagged, as
   *   `matchedRule.onGoldenRecordMove` says. Only the search engine matcher reports `matchedRule`, so this never
   *   happens with the mediator.
   *
   * Records flagged for a human-protected member are added to `bundle`. Moving or flagging followers waits until
   * `bundle` is saved, so it's added to `afterSave` (see `applyGoldenRecordMove`). Calls `callback(false)` once done;
   * lookup failures are logged and leave the records left behind unchanged rather than failing the submission.
   */
  const handleMembersLeftBehind = ({
    patient,
    previousGoldenRecords,
    movedToExistingGoldenRecord,
    newGoldenRecord,
    matchedRule,
    bundle,
    afterSave,
    operSummary
  }, callback) => {
    // a value set through the environment arrives as a string
    const propagate = [true, 'true'].includes(config.get('matching:propagateGoldenRecordMoves')) &&
      movedToExistingGoldenRecord && !!newGoldenRecord && !!matchedRule;
    if (autoMatchPatientWithHumanAdjudTag && !propagate) {
      return callback(false);
    }
    const self = `Patient/${patient.id}`;
    const newGoldenRefs = (patient.link || []).map((link) => link.other.reference);
    let memberIds = [];
    for (const golden of previousGoldenRecords) {
      if (newGoldenRefs.includes(`Patient/${golden.resource.id}`)) {
        continue;
      }
      const ids = adjudicationMixin.goldenRecordMembers(golden.resource)
        .filter((reference) => reference !== self)
        .map((reference) => reference.split('/')[1]);
      memberIds = memberIds.concat(ids.filter((id) => !memberIds.includes(id)));
    }
    if (memberIds.length === 0) {
      return callback(false);
    }
    fhirWrapper.getResource({
      resource: 'Patient',
      query: `_id=${memberIds.join(',')}`,
      noCaching: true
    }, (membersData, statusCode) => {
      if (statusCode < 200 || statusCode > 299) {
        const description = `Unable to load the records left behind by Patient/${patient.id}, they were not checked for re-review`;
        if (propagate) {
          recordFollowFailure(operSummary, description + ' or moved with it');
        } else {
          logger.error(description);
        }
        return callback(false);
      }
      const members = {};
      for (const entry of membersData.entry || []) {
        members[entry.resource.id] = entry.resource;
      }
      if (!autoMatchPatientWithHumanAdjudTag) {
        const flagged = adjudicationMixin.flagRecordsLeftBehind(
          patient,
          previousGoldenRecords.map((golden) => golden.resource),
          members,
          movedToExistingGoldenRecord
        );
        for (const member of flagged) {
          logger.info(`Flagging Patient/${member.id} for re-review after Patient/${patient.id} left its golden record`);
          recordFlagged(operSummary, `Patient/${member.id}`);
          bundle.entry.push({
            resource: member,
            request: {
              method: 'PUT',
              url: `Patient/${member.id}`,
            },
          });
        }
      }
      if (!propagate) {
        return callback(false);
      }
      // copied before scoring, so the move works from the records as they were read
      const readMembers = _.cloneDeep(members);
      const candidates = Array.from(adjudicationMixin.followCandidates({
        patient,
        previousGoldenRecords: previousGoldenRecords.map((golden) => golden.resource),
        members,
        ignoreProtection: autoMatchPatientWithHumanAdjudTag,
      }).keys());
      scoreMembersLeftBehind(patient, candidates, operSummary.ESMatches, operSummary).then((scores) => {
        afterSave.push((savedBody) => applyGoldenRecordMove({
          patient,
          previousGoldenRecords: previousGoldenRecords.map((golden) => golden.resource),
          newGoldenRecord,
          members: readMembers,
          scores,
          action: matchedRule.onGoldenRecordMove || adjudicationMixin.GOLDEN_RECORD_MOVE_ACTIONS.FLAG,
          operSummary,
        }, savedBody));
        callback(false);
      });
    });
  };

  const findMatches = ({
    patient,
    currentLinks = [],
    newPatient = true,
    bundle,
    hasHumanAdjudTag = false,
    afterSave = [],
    operSummary
  }, callback) => {
    const patientEntry = {};
    patientEntry.entry = [{
      resource: patient,
    }];
    let matchingTool;
    if (config.get("matching:tool") === "mediator") {
      matchingTool = medMatching;
    } else if (config.get("matching:tool") === "elasticsearch") {
      matchingTool = esMatching;
    }
    let currentGoldenLink = '';
    if(currentLinks.length > 0) {
      currentGoldenLink = currentLinks[0].resource.id;
    }
    let movedToExistingGoldenRecord = false;
    let newGoldenRecord;
    let matchedRule;
    /**
     * Finishes matching `patient`. When an update moves a record that isn't human-protected off its golden record, the
     * members left behind are handled too (see `handleMembersLeftBehind`).
     */
    const done = (err, ...rest) => {
      if (err || newPatient || hasHumanAdjudTag) {
        return callback(err, ...rest);
      }
      handleMembersLeftBehind({
        patient,
        previousGoldenRecords: currentLinks,
        movedToExistingGoldenRecord,
        newGoldenRecord,
        matchedRule,
        bundle,
        afterSave,
        operSummary
      }, callback);
    };
    matchingTool.performMatch({
      sourceResource: patient,
      ignoreList: [patient.id],
      currentGoldenLink
    }, async ({
      error,
      FHIRAutoMatched,
      FHIRPotentialMatches,
      FHIRConflictsMatches,
      ESMatches,
      matchedGoldenRecords,
      matchedRule: rule
    }) => {
      matchedRule = rule;
      if (error) {
        operSummary.outcome = '8';
        operSummary.outcomeDesc = 'An error occured while finding matches';
        return done(error, responseBundle, operationSummary);
      }
      operSummary.FHIRAutoMatches = FHIRAutoMatched.entry;
      operSummary.FHIRPotentialMatches = FHIRPotentialMatches.entry;
      operSummary.FHIRConflictsMatches = FHIRConflictsMatches.entry;
      operSummary.ESMatches = ESMatches;


      // if there is auto matches  then add a tag
      let existsAutoMatches = false;
      for(const auto of FHIRAutoMatched.entry) {
        let isCurrentLink = currentLinks.find((currentLink) => {
          return auto.resource.link.find((link) => {
            return link.other.reference === currentLink.resource.resourceType + "/" + currentLink.resource.id;
          });
        });
        // if this auto match is currently linked to this patient and patient has human adjudication tag then this will be kept as a link, dont count as auto
        if(isCurrentLink && hasHumanAdjudTag && !autoMatchPatientWithHumanAdjudTag) {
          continue;
        } else {
          existsAutoMatches = true;
        }
      }
      if(existsAutoMatches) {
        if(!patient.meta) {
          patient.meta = {};
        }
        if(!patient.meta.tag) {
          patient.meta.tag = [];
        }
        let tagExist = patient.meta.tag.find((tag) => {
          return tag.system === matchAutoURI && tag.code === 'autoMatches';
        });
        if(!tagExist) {
          patient.meta.tag.push({
            system: matchAutoURI,
            code: 'autoMatches',
            display: 'Auto Matches'
          });
        }
      }

      // if there is potential matches or conflict matches then add a tag
      let existsPotentialMatches = false;
      for(const potential of FHIRPotentialMatches.entry) {
        let isCurrentLink = currentLinks.find((currentLink) => {
          return potential.resource.link.find((link) => {
            return link.other.reference === currentLink.resource.resourceType + "/" + currentLink.resource.id;
          });
        });
        // if this potential match is currently linked to this patient and patient has human adjudication tag then this will be kept as a link, dont count as potential
        if(isCurrentLink && hasHumanAdjudTag && !autoMatchPatientWithHumanAdjudTag) {
          continue;
        } else {
          existsPotentialMatches = true;
        }
      }
      if(existsPotentialMatches) {
        if(!patient.meta) {
          patient.meta = {};
        }
        if(!patient.meta.tag) {
          patient.meta.tag = [];
        }
        let tagExist = patient.meta.tag.find((tag) => {
          return tag.system === matchIssuesURI && tag.code === 'potentialMatches';
        });
        if(!tagExist) {
          patient.meta.tag.push({
            system: matchIssuesURI,
            code: 'potentialMatches',
            display: 'Potential Matches'
          });
        }
      } else {
        // remove the potential match tag
        for(let tagIndex in patient.meta.tag) {
          let tag = patient.meta.tag[tagIndex];
          if(tag.system === matchIssuesURI && tag.code === 'potentialMatches') {
            patient.meta.tag.splice(tagIndex, 1);
          }
        }

        // a new patient isn't stored yet, so it has no tags to remove
        if (!newPatient) {
          let parameters = {
            resourceType: 'Parameters',
            parameter: [{
              name: 'meta',
              valueMeta: {
                tag: {
                  system: matchIssuesURI,
                  code: 'potentialMatches',
                  display: 'Potential Matches'
                }
              }
            }]
          };
          await fhirWrapper["$meta-delete"]({
            resourceParameters: parameters,
            resourceType: 'Patient',
            resourceID: patient.id
          }).catch((err) => recordTagRemovalFailure(operSummary, patient, 'potentialMatches', err));
        }
      }
      let existsConflictMatches = false;
      for(const conflict of FHIRConflictsMatches.entry) {
        let isCurrentLink = currentLinks.find((currentLink) => {
          return conflict.resource.link.find((link) => {
            return link.other.reference === currentLink.resource.resourceType + "/" + currentLink.resource.id;
          });
        });
        // if this conflict match is currently linked to this patient and patient has human adjudication tag then this will be kept as a link, dont count as conflict
        if(isCurrentLink && hasHumanAdjudTag && !autoMatchPatientWithHumanAdjudTag) {
          continue;
        } else {
          existsConflictMatches = true;
        }
      }
      // a record flagged for re-review stays flagged until a reviewer resolves it, even if it no longer conflicts
      if(existsConflictMatches || adjudicationMixin.hasFlagReasons(patient)) {
        if(!patient.meta) {
          patient.meta = {};
        }
        if(!patient.meta.tag) {
          patient.meta.tag = [];
        }
        let tagExist = patient.meta.tag.find((tag) => {
          return tag.system === matchIssuesURI && tag.code === 'conflictMatches';
        });
        if(!tagExist) {
          patient.meta.tag.push({
            system: matchIssuesURI,
            code: 'conflictMatches',
            display: 'Conflict On Match'
          });
        }
      } else {
        // remove the conflict match tag
        for(let tagIndex in patient.meta.tag) {
          let tag = patient.meta.tag[tagIndex];
          if(tag.system === matchIssuesURI && tag.code === 'conflictMatches') {
            patient.meta.tag.splice(tagIndex, 1);
          }
        }

        // a new patient isn't stored yet, so it has no tags to remove
        if (!newPatient) {
          let parameters = {
            resourceType: 'Parameters',
            parameter: [{
              name: 'meta',
              valueMeta: {
                tag: {
                  system: matchIssuesURI,
                  code: 'conflictMatches',
                  display: 'Conflict On Match'
                }
              }
            }]
          };
          await fhirWrapper["$meta-delete"]({
            resourceParameters: parameters,
            resourceType: 'Patient',
            resourceID: patient.id
          }).catch((err) => recordTagRemovalFailure(operSummary, patient, 'conflictMatches', err));
        }
      }
      // end of tagging match issues
      if (matchedGoldenRecords.entry && matchedGoldenRecords.entry.length === 0 && hasHumanAdjudTag && !autoMatchPatientWithHumanAdjudTag) {
        // a human-protected record keeps the golden record(s) it already has
        for (const currentLink of currentLinks) {
          operSummary.cruid.push(currentLink.resource.resourceType + '/' + currentLink.resource.id);
          responseHeaders.CRUID.push(currentLink.resource.resourceType + '/' + currentLink.resource.id);
          responseHeaders.patientID.push(`Patient/${patient.id}`);
        }
        return done(false);
      } else if (matchedGoldenRecords.entry && matchedGoldenRecords.entry.length === 0) {
        let goldenRecord;
        // check if this patient had a golden record and that golden record has one link which is this patient, then reuse
        const existLinkPromise = new Promise((resolve) => {
          if (currentLinks.length > 0) {
            for (const entry of currentLinks) {
              const exist = entry.resource.link?.find((link) => {
                return link.other.reference === 'Patient/' + patient.id;
              });
              if (entry.resource.link && entry.resource.link.length === 1 && exist) {
                goldenRecord = entry.resource;
              }
            }
            resolve();
          } else {
            resolve();
          }
        });
        existLinkPromise.then(() => {
          if (!goldenRecord) {
            goldenRecord = fhirWrapper.createGoldenRecord();
          }
          responseHeaders.CRUID.push(goldenRecord.resourceType + '/' + goldenRecord.id);
          responseHeaders.patientID.push(`Patient/${patient.id}`);

          // if both patient and golden record doesnt exist then add them to avoid error when adding links
          const promise = new Promise((resolve, reject) => {
            if (newPatient) {
              let tmpBundle = {};
              tmpBundle.type = 'batch';
              tmpBundle.resourceType = 'Bundle';
              tmpBundle.entry = [{
                resource: patient,
                request: {
                  method: 'PUT',
                  url: `Patient/${patient.id}`,
                },
              }, {
                resource: goldenRecord,
                request: {
                  method: 'PUT',
                  url: `Patient/${goldenRecord.id}`,
                },
              }];
              fhirWrapper.saveResource({
                resourceData: tmpBundle
              }, (err, body) => {
                responseBundle.entry = responseBundle.entry.concat(body.entry);
                let csvTag = getCSVTag(patient);
                if(csvTag && csvTag.code && body && body.entry) {
                  let patientHistory;
                  let latestHistory = 0;
                  for(let entry of body.entry) {
                    if(parseInt(entry.response.etag) > latestHistory && entry.response.location.startsWith(`Patient/${patient.id}/_history`)) {
                      patientHistory = entry.response.location;
                    }
                  }
                  if(patientHistory) {
                    let provenance = {
                      resourceType: 'Provenance',
                      id: uuid4(),
                      target: patientHistory,
                      recorded: format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx"),
                      agent: [
                        {
                          type: {
                            coding: [
                              {
                                system: 'http://terminology.hl7.org/CodeSystem/provenance-participant-type',
                                code: 'assembler'
                              }
                            ]
                          },
                          who: {reference: 'Device/mediator' }
                        }
                      ],
                      entity: [
                        {
                          role: 'source',
                          what: `DocumentReference/${csvTag.code}`
                        }
                      ]
                    };
                    bundle.entry.push({
                      resource: provenance,
                      request: {
                        method: 'PUT',
                        url: `Provenance/${provenance.id}`
                      }
                    });
                  }
                }
                if (err) {
                  operSummary.outcome = '8';
                  operSummary.outcomeDesc = 'An error occured while saving patient and golden record';
                  return reject('Error saving patient');
                }
                return resolve();
              });
            } else {
              resolve();
            }
          });
          promise.then((resp, err) => {
            if (err) {
              logger.error('An error occured while saving patient and golden record');
              return done(err);
            }
            // if has human adjudication tag then already has golden record
            if(!hasHumanAdjudTag || (hasHumanAdjudTag && autoMatchPatientWithHumanAdjudTag)) {
              addLinks(patient, goldenRecord);
            }
            const patientResource = {
              resource: patient,
              request: {
                method: 'PUT',
                url: `Patient/${patient.id}`,
              },
            };
            const goldenRecordResource = {
              resource: goldenRecord,
              request: {
                method: 'PUT',
                url: `Patient/${goldenRecord.id}`,
              },
            };
            bundle.entry.push(goldenRecordResource);
            bundle.entry.push(patientResource);
            operSummary.cruid.push(goldenRecord.resourceType + '/' + goldenRecord.id);
            return done(false);
          }).catch((err) => {
            if (!operSummary.outcome) {
              operSummary.outcome = '8';
              operSummary.outcomeDesc = 'Unknown Error Occured';
            }
            return done(err);
          });
        });
      } else if (matchedGoldenRecords.entry && matchedGoldenRecords.entry.length > 0) {
        if(hasHumanAdjudTag && !autoMatchPatientWithHumanAdjudTag) {
          for (const currentLink of currentLinks) {
            operSummary.cruid.push(currentLink.resource.resourceType + '/' + currentLink.resource.id);
            responseHeaders.CRUID.push(currentLink.resource.resourceType + '/' + currentLink.resource.id);
            responseHeaders.patientID.push(`Patient/${patient.id}`);
          }
          for (const goldenRecord of matchedGoldenRecords.entry) {
            let isSame = currentLinks.find((currLink) => {
              return currLink.resource.id === goldenRecord.resource.id;
            });
            // if matched golden record is different from the existing golden record then this is a conflict
            if(!isSame) {
              const flagged = adjudicationMixin.flagForReview(patient, {
                reason: adjudicationMixin.FLAG_REASONS.CONFIRMED_RECORD_MATCHES_ELSEWHERE,
                record: `Patient/${patient.id}`,
                from: currentLinks.length > 0 ? `Patient/${currentLinks[0].resource.id}` : undefined,
                to: `Patient/${goldenRecord.resource.id}`,
              });
              recordFlagged(operSummary, `Patient/${patient.id}`);
              if(flagged) {
                bundle.entry.push({
                  resource: patient,
                  request: {
                    method: 'PUT',
                    url: `Patient/${patient.id}`,
                  },
                });
              }
            }
          }
        } else {
          movedToExistingGoldenRecord = true;
          newGoldenRecord = matchedGoldenRecords.entry[0].resource;
          if (currentLinks.length > 0) {
            /**
             * The purpose for this piece of code is to remove this patient from existing golden links
             * if the existing golden link has just one link which is this patient, then link this golden link to new golden link of a patient
             * otherwise just remove the patient from this exisitng golden link
             * It also remove the exisitng golden link from the patient
             */
            for (const currentLink of currentLinks) {
              const exist = currentLink.resource.link && currentLink.resource.link.find((link) => {
                return link.other.reference === 'Patient/' + patient.id;
              });
              let replacedByNewGolden = false;
              if (currentLink.resource.link && currentLink.resource.link.length === 1 && exist) {
                const inNewMatches = matchedGoldenRecords.entry.find((entry) => {
                  return entry.resource.id === currentLink.resource.id;
                });
                if (!inNewMatches) {
                  replacedByNewGolden = true;
                }
              }
              for (const index in currentLink.resource.link) {
                if (currentLink.resource.link[index].other.reference === 'Patient/' + patient.id) {
                  // remove patient from golden link
                  if (replacedByNewGolden) {
                    currentLink.resource.link[index].other.reference = 'Patient/' + matchedGoldenRecords.entry[0].resource.id;
                    currentLink.resource.link[index].type = 'replaced-by';
                  } else {
                    currentLink.resource.link.splice(index, 1);
                  }
                  // remove golden link from patient
                  for (const index in patient.link) {
                    if (patient.link[index].other.reference === 'Patient/' + currentLink.resource.id) {
                      patient.link.splice(index, 1);
                    }
                  }
                  bundle.entry.push({
                    resource: currentLink.resource,
                    request: {
                      method: 'PUT',
                      url: `Patient/${currentLink.resource.id}`,
                    },
                  });
                }
              }
            }
          }
          // adding new links now to the patient
          for (const goldenRecord of matchedGoldenRecords.entry) {
            operSummary.cruid.push(goldenRecord.resource.resourceType + '/' + goldenRecord.resource.id);
            responseHeaders.CRUID.push(goldenRecord.resource.resourceType + '/' + goldenRecord.resource.id);
            responseHeaders.patientID.push(`Patient/${patient.id}`);
            addLinks(patient, goldenRecord.resource);
            bundle.entry.push({
              resource: patient,
              request: {
                method: 'PUT',
                url: `Patient/${patient.id}`,
              },
            }, {
              resource: goldenRecord.resource,
              request: {
                method: 'PUT',
                url: `Patient/${goldenRecord.resource.id}`,
              },
            });
          }
        }
        operSummary.FHIRAutoMatches = FHIRAutoMatched.entry;
        operSummary.FHIRPotentialMatches = FHIRPotentialMatches.entry;
        operSummary.FHIRConflictsMatches = FHIRConflictsMatches.entry;
        operSummary.ESMatches = ESMatches;
        return done(false);
      } else {
        operSummary.outcome = '8';
        operSummary.outcomeDesc = 'Invalid response returned when attempted to get matches';
        logger.error('Invalid response returned when attempted to get matches');
        return done(true);
      }
    });
  };

  logger.info('Searching to check if the patient exists');
  const processIndex = (processID) => {
    return processingPatients.findIndex((pr) => {
      return pr === processID;
    });
  };
  const deleteProcess = (processID) => {
    let index = processIndex(processID);
    if(index !== -1) {
      processingPatients.splice(index, 1);
    }
  };
  async.eachSeries(patientsBundle.entry, (newPatient, nxtPatient) => {
    let markForReprocessing = false;
    const processID = uuid4();
    processingPatients.push(processID);
    if(processingPatients.length > 1) {
      markForReprocessing = true;
    }
    adjudicationMixin.removeRegistryTags(newPatient.resource);
    processCSVTag(newPatient.resource);
    let csvCode = getCSVTag(newPatient.resource);
    const operSummary = {};
    if(csvCode) {
      operSummary.csvCode = csvCode.code;
    }
    operSummary.cruid = [];
    const bundle = {};
    bundle.type = 'batch';
    bundle.resourceType = 'Bundle';
    bundle.entry = [];

    // Tag this patient with an ID of the system that submitted
    const tagExist = newPatient.resource.meta && newPatient.resource.meta.tag && newPatient.resource.meta.tag.find((tag) => {
      return tag.system === "http://openclientregistry.org/fhir/clientid";
    });
    if (!tagExist) {
      if (!newPatient.resource.meta) {
        newPatient.resource.meta = {
          tag: []
        };
      }
      if (!newPatient.resource.meta.tag) {
        newPatient.resource.meta.tag = [];
      }
      newPatient.resource.meta.lastUpdated = format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx");
      newPatient.resource.meta.tag.push({
        system: URI(config.get("systems:CRBaseURI")).segment('clientid').toString(),
        code: clientID,
        display: clientName
      });
    }
    const internalIdURI = config.get("systems:internalid:uri");
    if (!internalIdURI || internalIdURI.length === 0) {
      operSummary.outcome = '8';
      operSummary.outcomeDesc = 'URI for internal id is not defined on configuration files';
      logger.error('URI for internal id is not defined on configuration files, stop processing patient');
      operationSummary.push(operSummary);
      deleteProcess(processID);
      return nxtPatient();
    }

    const validSystem = newPatient.resource.identifier && newPatient.resource.identifier.find(identifier => {
      return internalIdURI.includes(identifier.system) && identifier.value;
    });
    if (!validSystem) {
      operSummary.outcome = '4';
      operSummary.outcomeDesc = 'Patient resource has no identifier for internalid registered by client registry';
      operationSummary.push(operSummary);
      logger.error('Patient resource has no identifier for internalid registered by client registry, stop processing');
      deleteProcess(processID);
      return nxtPatient();
    }

    const query = `identifier=${validSystem.system}|${validSystem.value}&_include=Patient:link`;
    fhirWrapper.getResource({
      resource: 'Patient',
      query,
      noCaching: true,
    }, patientData => {
      const goldenRecords = patientData.entry.filter((entry) => {
        return entry.search.mode === 'include';
      });
      const existingPatients = patientData.entry.filter((entry) => {
        return entry.search.mode === 'match';
      });
      if (existingPatients.length === 0) {
        operSummary.action = 'create';
        delete newPatient.resource.link;
        adjudicationMixin.removeRegistryExtensions(newPatient.resource);
        if(!newPatient.resource.id) {
          newPatient.resource.id = uuid4();
        }
        if(markForReprocessing) {
          if(!newPatient.resource.meta) {
            newPatient.resource.meta = {};
          }
          if(!newPatient.resource.meta.tag) {
            newPatient.resource.meta.tag = [];
          }
          let exist = newPatient.resource.meta.tag.find((tag) => {
            return tag.code === 'require-reprocess';
          });
          if(!exist) {
            newPatient.resource.meta.tag.push({
              system: reprocessingURI,
              code: 'require-reprocess',
              display: 'Reprocess Patient'
            });
          }
        }
        operSummary.submittedResource = newPatient.resource;
        findMatches({
          patient: newPatient.resource,
          newPatient: true,
          bundle,
          operSummary
        }, (err) => {
          if (err) {
            operationSummary.push(operSummary);
            deleteProcess(processID);
            return nxtPatient();
          }
          fhirWrapper.saveResource({
            resourceData: bundle,
          }, (err, body) => {
            if (err) {
              operSummary.outcome = '8';
              operSummary.outcomeDesc = 'An error occured while saving a bundle that contians matches of a submitted resource and the submitted resource itself';
              operationSummary.push(operSummary);
              deleteProcess(processID);
              return nxtPatient();
            }
            responseBundle.entry = responseBundle.entry.concat(body.entry);
            operSummary.what = newPatient.resource.resourceType + '/' + newPatient.resource.id;
            if (config.get("matching:tool") === "elasticsearch") {
              cacheFHIR.fhir2ES({
                "patientsBundle": bundle
              }, (err) => {
                if (err) {
                  operSummary.outcome = '8';
                  operSummary.outcomeDesc = 'An error has occured while caching patient changes into elasticsearch';
                }
                operationSummary.push(operSummary);
                deleteProcess(processID);
                return nxtPatient();
              });
            } else {
              operationSummary.push(operSummary);
              deleteProcess(processID);
              return nxtPatient();
            }
          });
        });
      } else if (existingPatients.length > 0) {
        operSummary.action = 'update';
        let existingLinks = [];
        const existingPatient = existingPatients[0];
        operSummary.submittedResource = existingPatient.resource;
        operSummary.what = existingPatient.resource.resourceType + '/' + existingPatient.resource.id;
        logger.info(`Patient ${JSON.stringify(newPatient.resource.identifier)} exists, updating database records`);

        if(markForReprocessing) {
          if(!existingPatient.resource.meta) {
            existingPatient.resource.meta = {};
          }
          if(!existingPatient.resource.meta.tag) {
            existingPatient.resource.meta.tag = [];
          }
          let exist = existingPatient.resource.meta.tag.find((tag) => {
            return tag.code === 'require-reprocess';
          });
          if(!exist) {
            existingPatient.resource.meta.tag.push({
              system: reprocessingURI,
              code: 'require-reprocess',
              display: 'Reprocess Patient'
            });
          }
        }
        let goldenRecordMembers = [];
        for (const goldenRecord of goldenRecords) {
          goldenRecordMembers = goldenRecordMembers.concat((goldenRecord.resource.link || []).map((link) => link.other.reference));
        }
        // human-protected records keep their links when re-matched; a different match only flags them for re-review.
        // autoMatchPatientWithHumanAdjudTag turns that protection off, so auto matching can move any record. A record
        // with no golden record has nothing to keep, so it is matched like any other.
        let adjudTag = !autoMatchPatientWithHumanAdjudTag && goldenRecords.length > 0 &&
          adjudicationMixin.isHumanProtected(existingPatient.resource, goldenRecordMembers);
        async.series([
          /**
           * overwrite with this new Patient to existing CR patient who has same identifier as the new patient
           * This will also break all links, links will be added after matching is done again due to updates
           */
          callback => {
            const id = existingPatient.resource.id;
            if (goldenRecords.length > 0) {
              existingLinks = _.cloneDeep(goldenRecords);
            }
            delete newPatient.resource.link;
            // human-protected records keep their links whatever the new matches are
            if(!adjudTag) {
              delete existingPatient.resource.link;
            }
            existingPatient.resource = adjudicationMixin.mergeSubmittedPatient(existingPatient.resource, newPatient.resource);
            existingPatient.resource.id = id;
            bundle.entry.push({
              resource: existingPatient.resource,
              request: {
                method: 'PUT',
                url: `Patient/${existingPatient.resource.id}`,
              },
            });
            return callback(null);
          },
          /**
           * Remove link of this submitted patient from the golden record
           */
          callback => {
            if(adjudTag) {
              return callback(null);
            }
            const link = `Patient/${existingPatient.resource.id}`;
            for (const goldenRecord of goldenRecords) {
              for (const index in goldenRecord.resource.link) {
                if (goldenRecord.resource.link[index].other.reference === link) {
                  goldenRecord.resource.link.splice(index, 1);
                  bundle.entry.push({
                    resource: goldenRecord.resource,
                    request: {
                      method: 'PUT',
                      url: `Patient/${goldenRecord.resource.id}`,
                    },
                  });
                }
              }
            }
            return callback(null);
          },
        ], () => {
          // steps that need this submission's changes saved first
          const afterSave = [];
          findMatches({
            patient: existingPatient.resource,
            currentLinks: existingLinks,
            newPatient: false,
            bundle,
            hasHumanAdjudTag: adjudTag,
            afterSave,
            operSummary
          }, (err) => {
            if (err) {
              operationSummary.push(operSummary);
              deleteProcess(processID);
              return nxtPatient();
            }
            fhirWrapper.saveResource({
              resourceData: bundle,
            }, (err, body) => {
              responseBundle.entry = responseBundle.entry.concat(body.entry);
              //create the Provenance resource
              let provenanceBundle = {};
              provenanceBundle.type = 'batch';
              provenanceBundle.resourceType = 'Bundle';
              provenanceBundle.entry = [];
              let csvTag = getCSVTag(existingPatient.resource);
              if(csvTag && csvTag.code && body && body.entry) {
                let patientHistory;
                let latestHistory = 0;
                for(let entry of body.entry) {
                  if(parseInt(entry.response.etag) > latestHistory && entry.response.location.startsWith(`Patient/${existingPatient.resource.id}/_history`)) {
                    patientHistory = entry.response.location;
                  }
                }
                if(patientHistory) {
                  let provenance = {
                    resourceType: 'Provenance',
                    id: uuid4(),
                    target: [{
                      reference: patientHistory
                    }],
                    recorded: format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx"),
                    agent: [
                      {
                        type: {
                          coding: [
                            {
                              system: 'http://terminology.hl7.org/CodeSystem/provenance-participant-type',
                              code: 'assembler'
                            }
                          ]
                        },
                        who: {reference: 'Device/mediator' }
                      }
                    ],
                    entity: [
                      {
                        role: 'source',
                        what: { reference: `DocumentReference/${csvTag.code}`}
                      }
                    ]
                  };
                  provenanceBundle.entry.push({
                    resource: provenance,
                    request: {
                      method: 'PUT',
                      url: `Provenance/${provenance.id}`
                    }
                  });
                  fhirWrapper.saveResource({
                    resourceData: provenanceBundle
                  }, () => {});
                }
              }
              const failed = err ? [] : failedBatchEntries(bundle, body);
              if (failed.length > 0) {
                const description = `Unable to save ${failed.join(', ')}` + (afterSave.length > 0
                  ? `, so the follow step for Patient/${existingPatient.resource.id} was skipped` : '');
                logger.error(description);
                if (operSummary.outcome !== '8') {
                  operSummary.outcome = '8';
                  operSummary.outcomeDesc = description;
                }
              }
              const saveError = err || failed.length > 0;
              if (config.get("matching:tool") === "elasticsearch") {
                cacheFHIR.fhir2ES({
                  "patientsBundle": bundle
                }, async (err) => {
                  if (err) {
                    logger.error('An error has occured while caching patient changes into elasticsearch');
                    operSummary.outcome = '8';
                    operSummary.outcomeDesc = 'An error has occured while caching patient changes into elasticsearch';
                  }
                  if (!saveError) {
                    for (const step of afterSave) {
                      await step(body);
                    }
                  }
                  operationSummary.push(operSummary);
                  deleteProcess(processID);
                  return nxtPatient();
                });
              } else {
                operationSummary.push(operSummary);
                deleteProcess(processID);
                return nxtPatient();
              }
            });
          });
        });
      }
    });
  }, () => {
    if (responseBundle.entry.length === 0) {
      logger.error('An error has occured while adding patient');
      return callback(true, responseBundle, responseHeaders, operationSummary);
    }
    logger.info('Done adding patient');
    return callback(false, responseBundle, responseHeaders, operationSummary);
  });
};

/**
 * Re-runs matching for every patient tagged require-reprocess and removes the tag from each one that succeeds. Only
 * one run happens at a time: a call made during a run resolves straight away. A patient without a source system
 * (clientid) tag is skipped and keeps its tag. Always resolves, once the run is over.
 */
const reprocessPatients = () => {
  return new Promise((resolve) => {
    if(reprocessing_running) {
      return resolve();
    }
    reprocessing_running = true;
    const finish = () => {
      reprocessing_running = false;
      resolve();
    };
    fhirWrapper.getResource({
      resource: 'Patient',
      query: '_tag=require-reprocess'
    }, (patients, statusCode) => {
      if(statusCode < 200 || statusCode > 299 || !patients || !Array.isArray(patients.entry)) {
        logger.error(`Could not search for patients to reprocess, FHIR returned ${statusCode}`);
        return finish();
      }
      async.eachSeries(patients.entry, (patient, nxtPatient) => {
        let client = patient.resource.meta && patient.resource.meta.tag && patient.resource.meta.tag.find((tag) => {
          return tag.system === 'http://openclientregistry.org/fhir/clientid';
        });
        if(!client) {
          logger.warn(`Skipping Patient/${patient.resource.id} when reprocessing, as it has no source system (clientid) tag`);
          return nxtPatient();
        }
        addPatient(client.code, {entry: [patient]}, (err) => {
          if(!err) {
            let parameters = {
              resourceType: 'Parameters',
              parameter: [{
                name: 'meta',
                valueMeta: {
                  tag: {
                    system: reprocessingURI,
                    code: 'require-reprocess',
                    display: 'Reprocess Patient'
                  }
                }
              }]
            };
            fhirWrapper["$meta-delete"]({
              resourceParameters: parameters,
              resourceType: 'Patient',
              resourceID: patient.resource.id
            }).catch((err) => {
              logger.warn(`Could not remove the require-reprocess tag from Patient/${patient.resource.id}, so it will be reprocessed again: ${err.message}`);
            });
          }
          return nxtPatient();
        });
      }, finish);
    });
  });
};

/**
 * Records that a match-issue tag couldn't be removed from `patient`. The patient is still matched and saved, so the
 * operation's AuditEvent gets a minor failure ('4') unless it already has an outcome.
 */
function recordTagRemovalFailure(operSummary, patient, code, err) {
  logger.error(`Could not remove the ${code} tag from Patient/${patient.id}: ${err.message}`);
  if (!operSummary.outcome) {
    operSummary.outcome = '4';
    operSummary.outcomeDesc = `The ${code} tag could not be removed from Patient/${patient.id}: ${err.message}`;
  }
}

const getCSVTag = (patient) => {
  let csvTag = patient.meta && patient.meta.tag && patient.meta.tag.find((tag) => {
    return tag.system === URI(config.get("systems:CRBaseURI")).segment('tag').segment('csv').toString();
  });
  return csvTag;
};
const processCSVTag = (patient) => {
  return new Promise((resolve) => {
    let csvTag = getCSVTag(patient);
    if(!csvTag || (csvTag && !csvTag.code)) {
      return resolve();
    }
    let docRef = crCache.get(`docRef_${csvTag.code}`);
    if(docRef) {
      try {
        docRef = JSON.parse(docRef);
      } catch (error) {
        logger.error(error);
      }
      return resolve(docRef);
    }
    fhirWrapper.getResource({
      resource: 'DocumentReference',
      query: `_id=${csvTag.code}`
    }, (docRefBundle) => {
      let docRef;
      if(docRefBundle.entry.length > 0) {
        docRef = docRefBundle.entry[0].resource;
      } else {
        docRef = {
          resourceType: 'DocumentReference',
          id: csvTag.code,
          status: 'current',
          type: {
            coding: [{
              system: URI(config.get("systems:CRBaseURI")).segment('CodeSystem').segment('doc-types').toString(),
              code: 'csv_upload'
            }],
            text: 'CSV Upload'
          },
          date: format(new Date(), "yyyy-MM-dd'T'HH:mm:ss.SSSxxx"),
          description: csvTag.display,
          content: [
            {
              attachment: {
                contentType: 'text/csv',
                title: csvTag.display
              }
            }
          ]
        };
        let bundle = {
          resourceType: 'Bundle',
          type: 'batch',
          entry: [{
            resource: docRef,
            request: {
              method: 'PUT',
              url: `DocumentReference/${docRef.id}`,
            }
          }]
        };
        fhirWrapper.saveResource({
          resourceData: bundle
        }, () => {});
      }
      crCache.set(`docRef_${csvTag.code}`, JSON.stringify(docRef));
      return resolve(docRef);
    });
  });
};

module.exports = {
  addPatient,
  reprocessPatients,
  createAddPatientAudEvent,
  createCSVUploadAudEvent,
  saveCSVUploadAudiEvent
};