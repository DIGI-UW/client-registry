const axios = require('axios');
const async = require('async');
const URI = require('urijs');
const { format, isValid, parseISO } = require('date-fns');
const fhirpath = require('fhirpath');
const fhirWrapper = require('../fhir')();
const structureDefinition = require('./structureDefinition');
const config = require('../config');
const logger = require('../winston');

const fhirToEsDataType = {
  valueString: 'text',
  valueBoolean: 'boolean',
  valueDate: 'date',
  valueDateTime: 'date',
  valueInteger: 'integer',
  valueAge: 'integer',
  valueTime: 'date',
  valueQuantity: 'double',
};
const flattenComplex = extension => {
  const results = {};
  for (const ext of extension) {
    let value = '';
    for (const key of Object.keys(ext)) {
      if (key !== 'url') {
        value = ext[key];
      }
    }
    if (results[ext.url]) {
      if (Array.isArray(results[ext.url])) {
        results[ext.url].push(value);
      } else {
        results[ext.url] = [results[ext.url], value];
      }
    } else {
      if (Array.isArray(value)) {
        results[ext.url] = [value];
      } else {
        results[ext.url] = value;
      }
    }
  }
  return results;
};

/**
 *
 * @param {relativeURL} reference //reference must be a relative url i.e Practioner/10
 */
const getResourceFromReference = reference => {
  return new Promise(resolve => {
    const url = URI(config.get('fhirServer:baseURL'))
      .segment(reference)
      .toString();
    axios
      .get(url, {
        withCredentials: true,
        auth: {
          username: config.get('fhirServer:username'),
          password: config.get('fhirServer:password'),
        },
      })
      .then(response => {
        logger.info('sending back response');
        return resolve(response.data);
      })
      .catch(err => {
        logger.error(err);
        return false;
      });
  }).catch(err => {
    logger.error(err);
  });
};

/**
 *
 * @param {Array} extension
 * @param {String} element
 */
const getElementValFromExtension = (extension, element) => {
  return new Promise(resolve => {
    let elementValue = '';
    async.each(
      extension,
      (ext, nxtExt) => {
        let value;
        for (const key of Object.keys(ext)) {
          if (key !== 'url') {
            value = ext[key];
          }
        }
        if (ext.url === element) {
          elementValue = value;
        }
        (async () => {
          if (Array.isArray(value)) {
            const val = await getElementValFromExtension(value, element);
            if (val) {
              elementValue = val;
            }
            return nxtExt();
          } else {
            return nxtExt();
          }
        })();
      },
      () => {
        resolve(elementValue);
      }
    );
  }).catch(err => {
    logger.error(err);
  });
};

const getImmediateLinks = (orderedResources, links, callback) => {
  if (orderedResources.length - 1 === links.length) {
    return callback(orderedResources);
  }
  const promises = [];
  for (let link of links) {
    promises.push(
      new Promise((resolve) => {
        link = flattenComplex(link.extension);
        const parentOrdered = orderedResources.find(orderedResource => {
          return orderedResource.name === link.linkTo;
        });
        const exists = orderedResources.find(orderedResource => {
          return JSON.stringify(orderedResource) === JSON.stringify(link);
        });
        if (parentOrdered && !exists) {
          orderedResources.push(link);
        }
        resolve();
      })
    );
  }
  Promise.all(promises).then(() => {
    if (orderedResources.length - 1 !== links.length) {
      getImmediateLinks(orderedResources, links, orderedResources => {
        return callback(orderedResources);
      });
    } else {
      return callback(orderedResources);
    }
  });
};

const getFields = (links, reportDetails) => {
  const details =
    reportDetails[
      'http://ihris.org/fhir/StructureDefinition/iHRISReportElement'
    ];
  const fields = [];
  for (const detail of details) {
    const label = detail.find(det => {
      return det.url === 'label';
    });
    if (!label) {
      logger.error('No label found for ' + detail);
      continue;
    }
    populateField(label);
  }

  for (const link of links) {
    const reportElements = link.extension.filter(ln => {
      return (ln.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportElement');
    });
    for (const element of reportElements) {
      const label = element.extension.find(det => {
        return det.url === 'label';
      });
      if (!label) {
        logger.error('No label found for ' + JSON.stringify(element));
        continue;
      }
      populateField(label);
    }
  }
  return fields;

  function populateField(label) {
    const keys = Object.keys(label);
    const urlPos = keys.indexOf('url');
    keys.splice(urlPos, 1);
    if (keys.length !== 1) {
      logger.error(
        'Something is wrong with the report relationship, cant determine data type for ' +
        JSON.stringify(label, 0, 2)
      );
      return;
    }
    const fhirDataType = keys[0];
    let esDataType = fhirToEsDataType[fhirDataType];
    if (!esDataType) {
      esDataType = 'text';
    }
    fields.push({
      name: label[fhirDataType],
      type: esDataType,
    });
  }
};

const updateESCompilationsRate = callback => {
  logger.info('Setting maximum compilation rate');
  const url = URI(config.get('elastic:server'))
    .segment('_cluster')
    .segment('settings')
    .toString();
  const body = {
    transient: {
      'script.max_compilations_rate': config.get(
        'elastic:max_compilations_rate'
      ),
    },
  };
  let auth = {
    username: config.get('elastic:username'),
    password: config.get('elastic:password'),
  };
  axios.put(url, body, { auth }).then(response => {
    if (response.status > 199 && response.status < 299) {
      logger.info('maximum compilation rate updated successfully');
      return callback(false);
    } else {
      logger.error('An error has occured while setting max compilation rate');
      return callback(true);
    }
  }).catch(err => {
    logger.error('An error has occured while setting max compilation rate');
    callback(err);
    throw err;
  });
};

const createESIndex = (name, IDFields, reportFields, callback) => {
  async.series({
    createAnalyzer: callback => {
      logger.info('Creating analyzer into elasticsearch for index ' + name);
      const url = URI(config.get('elastic:server')).segment(name).toString();
      const settings = {
        settings: {
          analysis: {
            analyzer: {
              levenshtein_analyzer: {
                type: 'custom',
                tokenizer: 'keyword',
                filter: ['lowercase'],
              },
              phonetic_analyzer: {
                tokenizer: 'keyword',
                filter: ['lowercase', 'cr_metaphone'],
              },
            },
            filter: {
              cr_metaphone: {
                type: 'phonetic',
                encoder: 'metaphone',
                replace: false,
              },
            },
          },
        },
      };
      let auth = {
        username: config.get('elastic:username'),
        password: config.get('elastic:password'),
      };
      axios.put(url, settings, { auth }).then(response => {
        if (response.status >= 200 && response.status <= 299) {
          logger.info('Analyzer created successfully');
          return callback(null);
        } else {
          logger.error(
            'Something went wrong while creating analyzer into elasticsearch'
          );
          return callback(true);
        }
      }).catch(err => {
        if (
          err.response &&
          err.response.status &&
          (err.response.status === 400 || err.response.status === 403)
        ) {
          logger.info(
            'Analyzer already exist into elasticsearch, not creating'
          );
          return callback(null);
        } else {
          logger.error(err);
          return callback(true);
        }
      });
    },
    createMapping: callback => {
      logger.info('Adding mappings into elasticsearch for index ' + name);
      const url = URI(config.get('elastic:server'))
        .segment(name)
        .segment('_mapping')
        .toString();
      const mapping = {
        properties: {},
      };
      for (const IDField of IDFields) {
        mapping.properties[IDField] = {};
        mapping.properties[IDField].type = 'keyword';
      }
      for (const field of reportFields) {
        mapping.properties[field.name] = {
          type: field.type,
          analyzer: 'levenshtein_analyzer',
          fields: {
            jaro: {
              type: 'keyword'
            },
            phonetic: {
              type: field.type,
              analyzer: 'phonetic_analyzer',
            },
          },
        };
      }
      let auth = {
        username: config.get('elastic:username'),
        password: config.get('elastic:password'),
      };
      axios.put(url, mapping, { auth }).then(response => {
        if (response.status >= 200 && response.status <= 299) {
          logger.info('Mappings added successfully into elasticsearch');
          return callback(null);
        } else {
          logger.error(
            'Something went wrong while adding mappings into elasticsearch'
          );
          return callback(true);
        }
      }).catch(err => {
        if (
          err.response &&
          err.response.status &&
          (err.response.status === 400 || err.response.status === 403)
        ) {
          logger.info(
            'Mappings already exist into elasticsearch, not creating'
          );
          return callback(null);
        } else {
          logger.error(
            'Something went wrong while adding mappings into elasticsearch'
          );
          logger.error(err);
          return callback(true);
        }
      });
    },
  }, err => {
    return callback(err);
  });
};

const updateESDocument = (id, index, record, callback) => {
  const url = URI(config.get('elastic:server'))
    .segment(index)
    .segment('_doc')
    .segment(id)
    .toString();
  let auth = {
    username: config.get('elastic:username'),
    password: config.get('elastic:password')
  };
  // The error handler is the second argument to then() so that it only sees request errors, not errors
  // thrown by the callback (or anything it calls), which would otherwise run the callback a second time.
  axios.post(url, record, { auth }).then(response => {
    logger.info(response.data);
    if (response.data._shards.failed) {
      logger.warn('Transaction failed, rerunning again');
      setTimeout(() => {
        updateESDocument(id, index, record, () => {
          return callback();
        });
      }, 2000);
    } else {
      return callback();
    }
  }, err => {
    if (
      err.response &&
      (err.response.statusText === 'Conflict' || err.response.status === 409)
    ) {
      logger.warn('Conflict occured, rerunning this request');
      setTimeout(() => {
        updateESDocument(id, index, record, () => {
          return callback();
        });
      }, 2000);
    } else {
      logger.error('Error Occured');
      if (err.response && err.response.data) {
        logger.error(err.response.data);
      }
      if (err.error) {
        logger.error(err.error);
      }
      if (!err.response) {
        logger.error(err);
      }
      return callback();
    }
  });
};

const deleteESDocument = (id, index, callback) => {
  logger.info('Deleting ES record with id ' + id);
  const url = URI(config.get('elastic:server'))
    .segment(index)
    .segment('_doc')
    .segment(id)
    .toString();
  axios({
    method: 'DELETE',
    url,
    auth: {
      username: config.get('elastic:username'),
      password: config.get('elastic:password'),
    },
  }).then(response => {
    logger.info(response.data);
    return callback();
  }).catch((err) => {
    logger.error('An error occured while trying to delete ES record with id ' + id);
    logger.error(err);
    return callback();
  });
};

const isOk = status => status >= 200 && status <= 299;

/**
 * Reads the changes to `resource` since `lastSync` from its `_history`, newest first, calling back with an error
 * if either read fails.
 *
 * HAPI 5.x never pages `_history`: it returns one page of the default size with no `next` link, but
 * reports the full count in `total`. When that happens the history is requested again with `total` as
 * the page size. Versions of HAPI that page `_history` give a `next` link, which getResource follows,
 * so this second request never happens and can be removed once those versions are in use.
 */
const getHistorySince = (resource, lastSync, callback) => {
  const query = '_since=' + lastSync;
  fhirWrapper.getResource({ resource, extraPath: ['_history'], query }, (data, status) => {
    if (!isOk(status)) {
      return callback(new Error(`Reading the ${resource} history returned ${status}`));
    }
    const entries = data.entry || [];
    if (typeof data.total !== 'number' || entries.length >= data.total) {
      return callback(null, entries);
    }
    logger.info(`_history returned ${entries.length} of ${data.total} entries, requesting all of them`);
    fhirWrapper.getResource({ resource, extraPath: ['_history'], query: `${query}&_count=${data.total}` }, (all, allStatus) => {
      if (!isOk(allStatus)) {
        return callback(new Error(`Reading the full ${resource} history returned ${allStatus}`));
      }
      return callback(null, all.entry || []);
    });
  });
};

/** Calls back with the ids of every document in the Elasticsearch index `index`, or an error. */
const getESDocumentIds = (index, callback) => {
  const auth = {
    username: config.get('elastic:username'),
    password: config.get('elastic:password'),
  };
  const ids = [];
  let scrollId = null;
  let url = URI(config.get('elastic:server')).segment(index).segment('_search').addQuery('scroll', '1m').toString();
  let body = { size: 1000, _source: false, query: { match_all: {} } };
  const scrollUrl = URI(config.get('elastic:server')).segment('_search').segment('scroll').toString();
  const clearScroll = (err) => {
    if (!scrollId) {
      return callback(err, ids);
    }
    axios.delete(scrollUrl, { data: { scroll_id: [scrollId] }, auth }).catch((clearErr) => {
      logger.warn('Failed to clear ES scroll context: ' + clearErr.message);
    }).then(() => callback(err, ids));
  };
  const nextPage = () => {
    axios.post(url, body, { auth }).then(response => {
      const hits = (response.data.hits && response.data.hits.hits) || [];
      scrollId = response.data._scroll_id || scrollId;
      for (const hit of hits) {
        ids.push(hit._id);
      }
      if (hits.length === 0 || !response.data._scroll_id) {
        return clearScroll();
      }
      url = scrollUrl;
      body = { scroll: '1m', scroll_id: scrollId };
      return nextPage();
    }, err => clearScroll(err));
  };
  nextPage();
};

/**
 * Removes from the Elasticsearch index `index` every document whose id is not in `seenIds`, the ids a full
 * read of `resource` returned. A document can also be missing from `seenIds` because its resource was
 * written after the read passed it, so each one is only deleted once FHIR confirms the resource is gone.
 */
const pruneESIndex = (index, resource, seenIds, callback) => {
  getESDocumentIds(index, (err, esIds) => {
    if (err) {
      logger.error('Could not list the ES documents to remove deleted ' + resource + ' records: ' + err.message);
      return callback();
    }
    const candidates = esIds.filter(id => !seenIds.has(id));
    async.eachSeries(candidates, (id, next) => {
      fhirWrapper.getResource({ resource, id, noCaching: true }, (data, statusCode) => {
        if (statusCode === 404 || statusCode === 410) {
          return deleteESDocument(id, index, () => next());
        }
        return next();
      });
    }, () => callback());
  });
};

const esAuth = () => ({
  username: config.get('elastic:username'),
  password: config.get('elastic:password'),
});

/**
 * Reads the time of the last sync into `index` from the index's mapping metadata, calling back with an
 * error when the mapping cannot be read, else with the time, or undefined when none is recorded.
 */
const readSyncTime = (index, callback) => {
  const url = URI(config.get('elastic:server')).segment(index).segment('_mapping').toString();
  axios.get(url, { auth: esAuth() }).then(response => {
    const mapping = Object.values(response.data || {})[0];
    return callback(null, mapping?.mappings?._meta?.opencr?.lastFHIR2ESSync);
  }).catch(err => callback(err));
};

/**
 * Records `time` as the last sync into `index`, in the index's mapping metadata, so it is lost with
 * the index and the next sync then rebuilds it. A failed write is logged and the next sync reads from the
 * previous time again.
 */
const writeSyncTime = (index, time, callback) => {
  const url = URI(config.get('elastic:server')).segment(index).segment('_mapping').toString();
  axios.put(url, { _meta: { opencr: { lastFHIR2ESSync: time } } }, { auth: esAuth() }).then(() => callback()).catch(err => {
    logger.warn(`Could not record the sync time on index ${index}, so the next sync reads these changes again: ${err.message}`);
    return callback();
  });
};

/**
 * Syncs FHIR to the Elasticsearch report index. Without `lastSync` or `patientsBundle` the time is read
 * from the index, where each successful sync without `patientsBundle` records it.
 */
const fhir2ES = ({
  lastSync,
  patientsBundle
}, callback) => {
  const hasPatientsBundle = Boolean(patientsBundle && Array.isArray(patientsBundle.entry) && patientsBundle.entry.length > 0);
  let newLastSyncTime;
  // A failed read leaves the sync time alone, so the next run reads the same changes again
  let readFailed = false;
  const relId = config.get('structureDefinition:reportRelationship');
  fhirWrapper.getResource({
    resource: 'Basic',
    id: relId,
  }, relationship => {
    if (!relationship) {
      logger.error('No relationship with id ' + relId + ' found');
      return callback(true);
    }
    logger.info('processing relationship ID ' + relationship.id);
    const sd = relationship.subject && relationship.subject.reference.substring(
      relationship.subject.reference.lastIndexOf('/')
    );
    structureDefinition(sd, (err, subject) => {
      if (err) {
        return callback(true);
      }
      const details = relationship.extension.find(ext => ext.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportDetails');
      const links = relationship.extension.filter(ext => ext.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportLink');
      const reportDetails = flattenComplex(details.extension);
      const orderedResources = [];
      const IDFields = [];
      reportDetails.resource = subject._type;
      orderedResources.push(reportDetails);
      IDFields.push(reportDetails.name);
      const reportFields = getFields(links, reportDetails);
      for (const linkIndex1 in links) {
        const link1 = links[linkIndex1];
        const flattenedLink1 = flattenComplex(link1.extension);
        IDFields.push(flattenedLink1.name);
        for (const link2 of links) {
          const flattenedLink2 = flattenComplex(link2.extension);
          if (
            flattenedLink2.linkTo === flattenedLink1.name &&
            !flattenedLink2.linkElement.startsWith(
              flattenedLink2.resource + '.'
            )
          ) {
            const linkElement = flattenedLink2.linkElement.split('.').pop();
            links[linkIndex1].extension.push({
              url: 'http://ihris.org/fhir/StructureDefinition/iHRISReportElement',
              extension: [{
                url: 'label',
                valueString: linkElement,
              }, {
                url: 'name',
                valueString: linkElement,
              }, {
                url: 'autoGenerated',
                valueBoolean: true,
              }, ],
            });
          }
        }
      }
      updateESCompilationsRate(() => {
        createESIndex(reportDetails.name, IDFields, reportFields, err => {
          if (err) {
            logger.error(
              'Stop creating report due to error in creating index'
            );
            return callback(true);
          }
          const readSince = hasPatientsBundle || lastSync !== undefined ? next => next(null, lastSync) : next => readSyncTime(reportDetails.name, next);
          // A rebuild here would prune documents on a read from a failing Elasticsearch
          const stopSync = err => {
            logger.error(`Not syncing to Elasticsearch, as the last sync time of index ${reportDetails.name} could not be read: ${err.message}`);
            return callback(true);
          };
          readSince((err, since) => err ? stopSync(err) : getImmediateLinks(orderedResources, links, () => {
            // since must be an ISO 8601 date (optionally with time and offset) in extended format, as it is
            // sent to FHIR as _since unchanged. Without a valid one the whole index is rebuilt: every resource
            // is read by search and documents for resources that no longer exist are removed.
            const validSince = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}/.test(since) && isValid(parseISO(since));
            async.eachSeries(orderedResources, (orderedResource, nxtResource) => {
              newLastSyncTime = format(new Date(), "yyyy-MM-dd'T'HH:mm:ss");
              let resourceData = [];
              const promise = new Promise((resolve, reject) => {
                if (hasPatientsBundle) {
                  resourceData = resourceData.concat(patientsBundle.entry);
                  resolve();
                } else if (!validSince) {
                  // A search returns current versions only, and never deleted resources.
                  fhirWrapper.getResource({
                    resource: orderedResource.resource,
                    query: '_count=200',
                  }, (data, status) => {
                    if (!isOk(status)) {
                      return reject(new Error(`Searching ${orderedResource.resource} returned ${status}`));
                    }
                    resourceData = resourceData.concat(data.entry || []);
                    resolve();
                  });
                } else {
                  getHistorySince(orderedResource.resource, since, (err, entries) => {
                    if (err) {
                      return reject(err);
                    }
                    resourceData = resourceData.concat(entries);
                    resolve();
                  });
                }
              });
              promise.then(() => {
                logger.info('Writting resource data for resource ' + orderedResource.resource + ' into elastic search');
                const processedRecords = new Set();
                let count = 1;
                async.eachSeries(resourceData, (data, next) => {
                  logger.info('processing ' + count + '/' + resourceData.length + ' records of resource ' + orderedResource.resource);
                  count++;
                  // History lists versions newest first, so the first entry for an id is its current
                  // state, either a version to index or its deletion; older entries for it are skipped.
                  const entryId = data.resource ? data.resource.id : data.fullUrl && data.fullUrl.split('/').pop();
                  if (entryId) {
                    const key = (data.resource ? data.resource.resourceType : orderedResource.resource) + '/' + entryId;
                    if (processedRecords.has(key)) {
                      return next();
                    }
                    processedRecords.add(key);
                  }
                  if(data.resource &&
                    (!data.resource.link ||
                    (data.resource.link && Array.isArray(data.resource.link) && data.resource.link.length === 0) ||
                    data.resource.link && !Array.isArray(data.resource.link))) {
                    return next();
                  }
                  const isGoldenRec = data.resource && data.resource.meta && data.resource.meta.tag && data.resource.meta.tag.find((tag) => {
                    return tag.code === config.get('codes:goldenRecord');
                  });
                  if (isGoldenRec) {
                    return next();
                  }
                  if (!data.resource || !data.resource.resourceType) {
                    if(data.request && data.request.method && data.request.method === 'DELETE') {
                      const fullURL = data.fullUrl;
                      if(fullURL) {
                        const id = fullURL.split('/').pop();
                        deleteESDocument(id, reportDetails.name, () => {
                          return next();
                        });
                      } else {
                        return next();
                      }
                    } else {
                      return next();
                    }
                  } else {
                    const id = data.resource.resourceType + '/' + data.resource.id;
                    let queries = [];
                    // just in case there are multiple queries
                    if (orderedResource.query) {
                      queries = orderedResource.query.split('&');
                    }
                    for (const query of queries) {
                      const limits = query.split('=');
                      const limitParameters = limits[0];
                      const limitValue = limits[1];
                      const resourceValue = fhirpath.evaluate(
                        data.resource,
                        limitParameters
                      );
                      if (JSON.stringify(resourceValue) != limitValue) {
                        return next();
                      }
                    }
                    const record = {};
                    (async () => {
                      for (const element of orderedResource['http://ihris.org/fhir/StructureDefinition/iHRISReportElement']) {
                        let fieldLabel;
                        let fieldName;
                        let fieldAutogenerated = false;
                        for (const el of element) {
                          let value = '';
                          for (const key of Object.keys(el)) {
                            if (key !== 'url') {
                              value = el[key];
                            }
                          }
                          if (el.url === 'label') {
                            const fleldChars = value.split(' ');
                            //if label has space then format it
                            if (fleldChars.length > 1) {
                              fieldLabel = value.toLowerCase().split(' ').map(word => word.replace(word[0], word[0].toUpperCase())).join('');
                            } else {
                              fieldLabel = value;
                            }
                          } else if (el.url === 'name') {
                            fieldName = value;
                          } else if (el.url === 'autoGenerated') {
                            fieldAutogenerated = value;
                          }
                        }
                        const displayData = fhirpath.evaluate(
                          data.resource,
                          fieldName
                        );
                        let value;
                        if (
                          (!displayData ||
                            (Array.isArray(displayData) &&
                              displayData.length === 1 &&
                              displayData[0] === undefined)) &&
                          data.resource.extension
                        ) {
                          value = await getElementValFromExtension(data.resource.extension, fieldName);
                        } else if (
                          Array.isArray(displayData) &&
                          displayData.length === 1 &&
                          displayData[0] === undefined
                        ) {
                          value = undefined;
                        } else {
                          value = displayData;
                        }
                        if (typeof value == 'object') {
                          if (value.reference && fieldAutogenerated) {
                            value = value.reference;
                          } else if (
                            value.reference &&
                            !fieldAutogenerated
                          ) {
                            const referencedResource = await getResourceFromReference(value.reference);
                            if (referencedResource) {
                              value = referencedResource.name;
                            }
                          }
                        }
                        if (!value) {
                          value = '';
                        }
                        // A value found more than once is written once, as esMatching.buildQuery searches for it
                        if(Array.isArray(value)) {
                          value = [...new Set(value)].join(" ");
                        }
                        record[fieldLabel] = value;
                      }
                      record[orderedResource.name] = id;
                      updateESDocument(data.resource.id, reportDetails.name, record, () => {
                        return next();
                      });
                    })();
                  }
                }, () => {
                  logger.info('Done Writting resource data for resource ' + orderedResource.name + ' into elastic search');
                  // Only a full read of the report's own resource can tell which of its documents are stale.
                  if (validSince || hasPatientsBundle || orderedResource !== reportDetails) {
                    return nxtResource();
                  }
                  const seenIds = new Set(resourceData.filter(entry => entry.resource).map(entry => entry.resource.id));
                  pruneESIndex(reportDetails.name, orderedResource.resource, seenIds, () => nxtResource());
                });
              }, (err) => {
                logger.error(`Not syncing ${orderedResource.resource} to Elasticsearch, it will be retried on the next run: ${err.message}`);
                readFailed = true;
                return nxtResource();
              });
            }, () => {
              if (
                patientsBundle &&
                patientsBundle.entry &&
                Array.isArray(patientsBundle.entry) &&
                patientsBundle.entry.length > 0
              ) {
                return callback();
              } else if (readFailed) {
                return callback(true);
              } else {
                writeSyncTime(reportDetails.name, newLastSyncTime, () => callback());
              }
            });
          }));
        });
      });
    });
  });
};

module.exports = {
  fhir2ES,
};