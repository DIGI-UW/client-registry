const express = require("express");
const router = express.Router();
const URI = require('urijs');
const async = require('async');
const fhirWrapper = require('../fhir')();
const fhirAxios = require('../modules/fhirAxios');
const matchMixin = require('../mixins/matchMixin');
const esMatching = require('../esMatching');
const logger = require('../winston');
const config = require('../config');

router.get("/ValueSet/:id/\\$expand", (req, res) => {
  fhirAxios.expand( req.params.id, req.query ).then( (resource) => {
    return res.status(200).json(resource);
  } ).catch( () => {
    return res.status(500).json();
  } );
} );

router.get("/CodeSystem/\\$lookup", (req, res) => {
  fhirAxios.lookup( req.query ).then( (resource) => {
    return res.status(200).json(resource);
  } ).catch( () => {
    return res.status(500).json();
  } );
} );

const operationOutcome = (code, diagnostics) => ({
  resourceType: 'OperationOutcome',
  issue: [{ severity: 'error', code, diagnostics }],
});

/**
 * Implements FHIR's Patient/$match: finds the stored records that match the Patient in the `resource` parameter.
 * `onlyCertainMatches` and `count` are supported.
 *
 * Auto matches are graded `certain`, conflicts (auto matches on another golden record) `probable` and potential
 * matches `possible`, and returned in that order, highest score first. Scores depend on the decision rules rather
 * than falling between 0 and 1, so each is reported in a match-score extension on `entry.search`, not as
 * `search.score`.
 */
router.post('/Patient/\\$match', (req, res) => {
  const parameters = (req.body && req.body.resourceType === 'Parameters' && req.body.parameter) || [];
  const parameter = name => parameters.find(param => param.name === name);
  const patient = parameter('resource') && parameter('resource').resource;
  if (!patient || patient.resourceType !== 'Patient') {
    return res.status(400).json(operationOutcome('invalid', 'Patient/$match needs a Parameters resource with a Patient in the resource parameter'));
  }
  if (config.get('matching:tool') !== 'elasticsearch') {
    // matching:tool "elasticsearch" is the search engine matcher, for Elasticsearch or OpenSearch
    return res.status(501).json(operationOutcome('not-supported', 'Patient/$match is not supported with the mediator matching tool'));
  }
  const onlyCertainMatches = parameter('onlyCertainMatches') && parameter('onlyCertainMatches').valueBoolean === true;
  const count = parameter('count') && parameter('count').valueInteger;

  esMatching.performMatch({
    sourceResource: patient,
    ignoreList: patient.id ? [patient.id] : [],
  }, ({ error, FHIRAutoMatched, FHIRConflictsMatches, FHIRPotentialMatches, ESMatches }) => {
    if (error) {
      logger.error('Patient/$match failed: ' + error);
      return res.status(500).json(operationOutcome('exception', 'Matching failed'));
    }
    const scoreSystem = URI(config.get('systems:CRBaseURI')).segment('StructureDefinition').segment('match-score').toString();
    const graded = (bundle, results, grade) => bundle.entry.map((entry) => {
      // a record can match under several rules; its highest score counts
      const scores = ESMatches.flatMap(esMatch => esMatch[results])
        .filter(hit => hit._id === entry.resource.id)
        .map(hit => parseFloat(hit._score));
      return { resource: entry.resource, grade, score: scores.length ? Math.max(...scores) : undefined };
    }).sort((a, b) => (b.score || 0) - (a.score || 0));

    let matches = graded(FHIRAutoMatched, 'autoMatchResults', 'certain');
    if (!onlyCertainMatches) {
      matches = matches.concat(
        graded(FHIRConflictsMatches, 'conflictsMatchResults', 'probable'),
        graded(FHIRPotentialMatches, 'potentialMatchResults', 'possible'),
      );
    }
    // performMatch can list a record more than once, e.g. as an auto match under one rule and a potential match under
    // another, so each is kept only at its first, strongest grade
    const seen = new Set();
    matches = matches.filter(({ resource }) => !seen.has(resource.id) && seen.add(resource.id));
    if (Number.isInteger(count) && count >= 0) {
      matches = matches.slice(0, count);
    }
    return res.status(200).json({
      resourceType: 'Bundle',
      type: 'searchset',
      total: matches.length,
      entry: matches.map(({ resource, grade, score }) => {
        const extension = [{ url: 'http://hl7.org/fhir/StructureDefinition/match-grade', valueCode: grade }];
        if (score !== undefined) {
          extension.push({ url: scoreSystem, valueDecimal: score });
        }
        return { fullUrl: `Patient/${resource.id}`, resource, search: { mode: 'match', extension } };
      }),
    });
  });
});

router.get('/:resource?/:id?', (req, res) => {
  logger.info(`Received a request to get data for resource ${req.params.resource}`);
  const id = req.params.id;
  if (id === '$ihe-pix') {
    pixmRequest({
      req
    }, (resourceData, statusCode) => {
      res.status(statusCode).send(resourceData);
    });
  } else {
    getResource({
      req,
      noCaching: true
    }, (resourceData, statusCode) => {
      for (const index in resourceData.link) {
        if (!resourceData.link[index].url) {
          continue;
        }
        const urlArr = resourceData.link[index].url.split('fhir');
        if (urlArr.length === 2) {
          resourceData.link[index].url = '/fhir' + urlArr[1];
        }
      }
      res.status(statusCode).json(resourceData);
    });
  }
});

function getResource({
  req,
  noCaching
}, callback) {
  const resource = req.params.resource;
  const id = req.params.id;
  let url = URI(config.get('fhirServer:baseURL'));
  if (resource) {
    url = url.segment(resource);
  }
  if (id) {
    url = url.segment(id);
  }
  for (const param in req.query) {
    url.addQuery(param, req.query[param]);
  }
  url = url.toString();
  fhirWrapper.getResource({
    url,
    noCaching
  }, (resourceData, statusCode) => {
    return callback(resourceData, statusCode);
  });
}

function pixmRequest({
  req
}, callback) {
  const {
    sourceIdentifier,
    targetSystem,
    ...otherQueries
  } = req.query;
  const outcome = {
    "resourceType": "OperationOutcome",
    "issue": []
  };
  if (Object.keys(otherQueries).length > 0) {
    const unknownQueries = [];
    for (const qr in otherQueries) {
      unknownQueries.push(qr);
    }
    outcome.issue.push({
      "severity": "error",
      "code": "processing",
      "diagnostics": "Unknown search parameter '" + unknownQueries.join('&') + "'. Value search parameters for this search are: [sourceIdentifier, targetSystem]"
    });
  }
  if (!sourceIdentifier) {
    outcome.issue.push({
      "severity": "error",
      "code": "processing",
      "diagnostics": "Missing search parameter 'sourceIdentifier'"
    });
  } else {
    const srcId = sourceIdentifier.split('|');
    if (srcId.length !== 2 || !srcId[0] || !srcId[1]) {
      outcome.issue.push({
        "severity": "error",
        "code": "processing",
        "diagnostics": "Invalid value for parameter 'sourceIdentifier', the value must include both the Patient Identity Domain (i.e., Assigning Authority) and the identifier value, separated by a '|' i.e nationalid|123."
      });
    } else if (/[&=]/.test(sourceIdentifier)) {
      outcome.issue.push({
        "severity": "error",
        "code": "processing",
        "diagnostics": "Invalid value for parameter 'sourceIdentifier', '&' and '=' are not supported"
      });
    }
  }
  if (outcome.issue.length > 0) {
    return callback(outcome, 400);
  }
  // targetSystem may be repeated, which arrives as an array
  const targetSystems = [].concat(targetSystem || []);
  const [sourceSystem, sourceValue] = sourceIdentifier.split('|');
  // Built before the search: once the client has gone, req.ip can be undefined
  const auditEvent = pixmQueryAuditEvent(req, sourceSystem, sourceValue);
  // FHIR search escaping, so that a ',' is searched for rather than read as OR
  const escape = text => text.replace(/\\/g, '\\\\').replace(/,/g, '\\,');
  const query = `identifier=${escape(sourceSystem)}|${escape(sourceValue)}&_include:recurse=Patient:link`;
  fhirWrapper.getResource({
    resource: 'Patient',
    query
  }, (resourceData, statusCode) => {
    if (statusCode < 200 || statusCode >= 300) {
      return callback(operationOutcome('exception', 'Searching for the sourceIdentifier failed'), statusCode);
    }
    const found = resourceData.entry && resourceData.entry.length > 0;
    if (!found) {
      return callback(operationOutcome('not-found', 'sourceIdentifier Patient Identifier not found'), 404);
    }
    const parameters = {
      resourceType: 'Parameters',
      parameter: []
    };
    for (const entry of resourceData.entry) {
      const isGoldenRec = entry.resource.meta.tag && entry.resource.meta.tag.find((tag) => {
        return tag.code === config.get('codes:goldenRecord');
      });
      if (isGoldenRec) {
        continue;
      }
      // With targetSystem, only records with an identifier in one of those systems are returned
      const identifiers = (entry.resource.identifier || [])
        .filter((identifier) => identifier.system !== sourceSystem || identifier.value !== sourceValue)
        .filter((identifier) => targetSystems.length === 0 || targetSystems.includes(identifier.system));
      if (targetSystems.length > 0 && identifiers.length === 0) {
        continue;
      }
      parameters.parameter.push({
        name: 'targetId',
        valueReference: { reference: `Patient/${entry.resource.id}` }
      });
      for (const identifier of identifiers) {
        parameters.parameter.push(populateId(identifier));
      }
    }
    callback(parameters, statusCode);
    fhirWrapper.create(auditEvent, (code, err) => {
      if (err) {
        logger.error(`Failed to save the PIXm query audit event: ${err.message}`);
      } else if (code < 200 || code >= 300) {
        logger.error(`Failed to save the PIXm query audit event, the FHIR server returned ${code}`);
      }
    });
  });

  const populateId = (identifier) => {
    const parameter = {};
    parameter.name = 'targetIdentifier';
    parameter.valueIdentifier = {};
    if (identifier.system) {
      parameter.valueIdentifier.system = identifier.system;
    }
    if (identifier.value) {
      parameter.valueIdentifier.value = identifier.value;
    }
    return parameter;
  };
}

/**
 * Builds the AuditEvent a Patient Identifier Cross-reference Manager records for an ITI-83 query, per
 * https://profiles.ihe.net/ITI/PIXm/StructureDefinition-IHE.PIXm.Query.Audit.Manager.html
 */
function pixmQueryAuditEvent(req, sourceSystem, sourceValue) {
  let clientID;
  if (req.connection && typeof req.connection.getPeerCertificate === 'function') {
    const cert = req.connection.getPeerCertificate();
    const cn = cert && cert.subject && cert.subject.CN;
    clientID = Array.isArray(cn) ? cn[0] : cn;
  } else {
    clientID = req.headers['x-openhim-clientid'];
  }
  const clientAddress = req.ip.replace(/^::ffff:/, '');
  const registry = { identifier: { value: config.get('systems:CRBaseURI') } };
  const dicomRole = code => ({ coding: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', code }] });
  const queryIndex = req.originalUrl.indexOf('?');
  const queryString = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex + 1);
  return {
    resourceType: 'AuditEvent',
    type: { system: 'http://terminology.hl7.org/CodeSystem/audit-event-type', code: 'rest' },
    subtype: [
      { system: 'http://hl7.org/fhir/restful-interaction', code: 'search-type' },
      { system: 'urn:ihe:event-type-code', code: 'ITI-83', display: 'Mobile Patient Identifier Cross-reference Query' }
    ],
    action: 'E',
    recorded: new Date().toISOString(),
    outcome: '0',
    agent: [{
      type: dicomRole('110153'),
      who: clientID ? { identifier: { value: clientID } } : { display: clientAddress },
      requestor: true,
      network: { address: clientAddress, type: '2' }
    }, {
      type: dicomRole('110152'),
      who: registry,
      requestor: false,
      network: { address: req.hostname, type: '1' }
    }],
    source: { observer: registry },
    entity: [{
      type: { system: 'http://terminology.hl7.org/CodeSystem/audit-entity-type', code: '2' },
      role: { system: 'http://terminology.hl7.org/CodeSystem/object-role', code: '24' },
      query: Buffer.from(queryString).toString('base64')
    }, {
      type: { system: 'http://terminology.hl7.org/CodeSystem/audit-entity-type', code: '1', display: 'Person' },
      role: { system: 'http://terminology.hl7.org/CodeSystem/object-role', code: '1', display: 'Patient' },
      what: { identifier: { system: sourceSystem, value: sourceValue } }
    }]
  };
}

router.post('/', (req, res) => {
  logger.info('Received a request to add a bundle of resources');
  const resource = req.body;
  if (!resource.resourceType ||
    (resource.resourceType && resource.resourceType !== 'Bundle') ||
    !resource.entry || (resource.entry && resource.entry.length === 0)) {
    return res.status(400).json({
      resourceType: "OperationOutcome",
      issue: [{
        severity: "error",
        code: "processing",
        diagnostics: "Invalid bundle submitted"
      }],
      response: {
        status: 400
      }
    });
  }
  // Requests without a resource, such as DELETEs, would bypass matching, so they aren't accepted
  if (resource.entry.some((entry) => !entry.resource)) {
    return res.status(400).json(operationOutcome('not-supported', 'Every bundle entry needs a resource; requests without one, such as DELETEs, are not supported'));
  }
  let patients = resource.entry.filter((entry) => {
    return entry.resource && entry.resource.resourceType === "Patient";
  });
  let otherResources = {
    resourceType: resource.resourceType,
    type: resource.type,
    entry: []
  };
  otherResources.entry = resource.entry.filter((entry) => {
    return entry.resource && entry.resource.resourceType !== "Patient";
  });
  async.parallel({
    otherResources: (callback) => {
      if(otherResources.entry.length === 0) {
        return callback(null, {code: 200});
      }
      fhirWrapper.create(otherResources, (code, err, response, body) => {
        return callback(null, {code, err, response, body});
      });
    },
    patients: (callback) => {
      if(patients.length === 0) {
        return callback(null, {});
      }
      let patientsBundle = {
        entry: patients
      };
      let clientID;
      if(req.connection && typeof req.connection.getPeerCertificate === "function") {
        const cert = req.connection.getPeerCertificate();
        clientID = cert.subject.CN;
      } else if(req.headers['x-openhim-clientid']) {
        clientID = req.headers['x-openhim-clientid'];
      }
      // if (config.get('mediator:register')) {
      //   clientID = req.headers['x-openhim-clientid'];
      // } else {
      //   const cert = req.connection.getPeerCertificate();
      //   clientID = cert.subject.CN;
      // }
      matchMixin.addPatient(clientID, patientsBundle, (err, responseBundle, responseHeaders, operationSummary) => {
        if (err) {
          return callback(null, {code: 500, err, responseBundle, responseHeaders, operationSummary});
        }
        return callback(null, {code: 200, err, responseBundle, responseHeaders, operationSummary});
      });
    }
  }, (err, results) => {
    // Without Patients nothing was matched, so the FHIR server's response is the whole answer
    if (patients.length === 0) {
      const { code, err, body } = results.otherResources;
      // The FHIR wrapper rejects some bundles itself, with no response from the FHIR server to pass on
      if (body === undefined && err) {
        return res.status(code).json(operationOutcome('invalid', err.message));
      }
      return res.status(code).send(body);
    }
    let code;
    if(results.patients.code > results.otherResources.code) {
      code = results.patients.code;
    } else {
      code = results.otherResources.code;
    }
    if(!code) {
      code = 500;
    }
    let filteredResponseBundle = [];
    for(let entry of results.patients.responseBundle.entry) {
      let exists = filteredResponseBundle.findIndex((fil) => {
        return fil.response.location.startsWith(entry.response.location.split('/_history')[0]);
      });
      if(exists === -1) {
        filteredResponseBundle.push(entry);
      } else {
        let replaceIndex = filteredResponseBundle.findIndex((fil) => {
          return parseInt(fil.response.etag) > parseInt(entry.response.etag) && fil.response.location.startsWith(entry.response.location.split('/_history')[0]);
        });
        if(replaceIndex !== -1) {
          filteredResponseBundle.splice(replaceIndex, 1);
          filteredResponseBundle.push(entry);
        }
      }
    }
    res.setHeader('Location', JSON.stringify(results.patients.responseHeaders.patientID));
    res.setHeader('LocationCRUID', JSON.stringify(results.patients.responseHeaders.CRUID));
    let type = resource.type + "-response";
    if(!resource.type) {
      type = "batch-response";
    }
    let responseBundle = {
      resourceType: "Bundle",
      type,
      entry: filteredResponseBundle
    };
    res.status(code).json(responseBundle);

    const auditBundle = matchMixin.createAddPatientAudEvent(results.patients.operationSummary, req);
    fhirWrapper.saveResource({
      resourceData: auditBundle
    }, () => {
      logger.info('Audit saved successfully');
    });

    let csvUploadAuditBundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: []
    };
    async.eachSeries(results.patients.operationSummary, (operationSummary, nxtOper) => {
      matchMixin.createCSVUploadAudEvent(operationSummary, csvUploadAuditBundle, req).then(() => {
        return nxtOper();
      }).catch(() => {
        return nxtOper();
      });
    }, () => {
      // matchMixin.saveCSVUploadAudiEvent(csvUploadAuditBundle).then(() => {
      //   csvUploadAuditBundle = {};
      // }).catch(() => {
      //   csvUploadAuditBundle = {};
      // });
    });
  });
});

router.post('/:resourceType', (req, res) => {
  saveResource(req, res);
});

router.put('/:resourceType/:id', (req, res) => {
  saveResource(req, res);
});

/**
 * Adds the golden record id (CRUID) to a saved Patient as a meta.tag. It is also in the LocationCRUID header, but
 * FHIR clients that only parse the returned resource can't read that.
 */
function tagCruid(resource, responseHeaders) {
  if (!responseHeaders.CRUID || !responseHeaders.CRUID[0]) {
    return;
  }
  const system = 'http://openclientregistry.org/fhir/cruid';
  resource.meta.tag = (resource.meta.tag || []).filter((tag) => tag.system !== system);
  resource.meta.tag.push({
    system,
    code: responseHeaders.CRUID[0].split('/').pop(),
    display: 'Client Registry Unique ID (golden record)'
  });
}

function saveResource(req, res) {
  let resource = req.body;
  let resourceType = req.params.resourceType;
  let id = req.params.id;
  if(id && !resource.id) {
    resource.id = id;
  }
  logger.info('Received a request to add resource type ' + resourceType);
  if(resourceType !== "Patient") {
    fhirWrapper.create(resource, (code, err, response, body) => {
      return res.status(code).send(body);
    });
  } else {
    if(!resource.resourceType || !resource.identifier || (resource.identifier && resource.identifier.length === 0)) {
      return res.status(400).json({
        resourceType: "OperationOutcome",
        issue: [{
          severity: "error",
          code: "processing",
          diagnostics: "Invalid patient resource submitted"
        }],
        response: {
          status: 400
        }
      });
    }
    const patientsBundle = {
      entry: [{
        resource
      }]
    };

    let clientID;
    if(req.connection && typeof req.connection.getPeerCertificate === "function") {
      const cert = req.connection.getPeerCertificate();
      clientID = cert.subject.CN;
    } else if(req.headers['x-openhim-clientid']) {
      clientID = req.headers['x-openhim-clientid'];
    }

    if(!clientID) {
      return res.status(400).json({
        resourceType: "OperationOutcome",
        issue: [{
          severity: "error",
          code: "processing",
          diagnostics: "Client ID not found"
        }],
        response: {
          status: 400
        }
      });
    }
    // if (config.get('mediator:register')) {
    //   clientID = req.headers['x-openhim-clientid'];
    // } else {
    //   const cert = req.connection.getPeerCertificate();
    //   clientID = cert.subject.CN;
    // }
    matchMixin.addPatient(clientID, patientsBundle, (error, responseBundle, responseHeaders, operationSummary) => {
      const auditBundle = matchMixin.createAddPatientAudEvent(operationSummary, req);
      fhirWrapper.saveResource({
        resourceData: auditBundle
      }, () => {
        logger.info('Audit saved successfully');
        let filteredResponseBundle = [];
        logger.debug(JSON.stringify(responseBundle, 0, 2));
        for(let entry of responseBundle.entry) {
          let exists = filteredResponseBundle.findIndex((fil) => {
            return fil.response && entry.response && entry.response.location && fil.response.location.startsWith(entry.response.location.split('/_history')[0]);
          });
          if(exists === -1) {
            filteredResponseBundle.push(entry);
          } else {
            let replaceIndex = filteredResponseBundle.findIndex((fil) => {
              return parseInt(fil.response.etag) > parseInt(entry.response.etag) && fil.response.location.startsWith(entry.response.location.split('/_history')[0]);
            });
            if(replaceIndex !== -1) {
              filteredResponseBundle.splice(replaceIndex, 1);
              filteredResponseBundle.push(entry);
            }
          }
        }
        if (error) {
          res.status(500).json({
            resourceType: "OperationOutcome",
            issue: [{
              severity: "error",
              code: "processing",
              diagnostics: "Error adding patient to the client registry"
            }]
          });
        } else {
          let response = filteredResponseBundle.find((bnd) => {
            return bnd.response.location.startsWith(responseHeaders.patientID[0]);
          })?.response;
          let status = response.status.split(" ")[0];
          resource.id = responseHeaders.patientID[0].split('/').pop();
          if(!resource.meta) {
            resource.meta = {};
          }
          resource.meta.versionId = response.etag;
          resource.meta.lastUpdated = response.lastModified;
          if(status !== 200 && status !== 201) {
            status = 200;
          }
          res.setHeader('Location', responseHeaders.patientID[0]);
          res.setHeader('LocationCRUID', responseHeaders.CRUID[0]);
          tagCruid(resource, responseHeaders);
          res.status(status).json(resource);
        }

        let csvUploadAuditBundle = {
          resourceType: 'Bundle',
          type: 'batch',
          entry: []
        };
        async.eachSeries(operationSummary, (operSummary, nxtOper) => {
          matchMixin.createCSVUploadAudEvent(operSummary, csvUploadAuditBundle, req).then(() => {
            return nxtOper();
          }).catch(() => {
            return nxtOper();
          });
        }, () => {
          // matchMixin.saveCSVUploadAudiEvent(csvUploadAuditBundle).then(() => {
          //   csvUploadAuditBundle = {};
          // }).catch(() => {
          //   csvUploadAuditBundle = {};
          // });
        });

      });
    });
  }
}

module.exports = router;