'use strict';
const request = require('./modules/httpRequest');
const URI = require('urijs');
const async = require('async');
const _ = require('lodash');
const fhirpath = require('fhirpath');
const fhirWrapper = require('./fhir')();
const logger = require('./winston');
const config = require('./config');
const generalMixin = require('./mixins/generalMixin');
const axios = require('axios');

const refreshIndex = (callback) => {
  logger.info('Refreshing index ' + config.get('elastic:index'));
  const url = URI(config.get('elastic:server'))
    .segment(config.get('elastic:index'))
    .segment('_refresh')
    .toString();
  const options = {
    url,
    auth: {
      username: config.get('elastic:username'),
      password: config.get('elastic:password'),
    }
  };
  request.post(options, (err) => {
    if (err) {
      logger.error('Error Occured');
      logger.error(err);
      return callback();
    }
    logger.info('Index ' + config.get('elastic:index') + ' refreshed');
    return callback();
  });
};

/** The values of a blocking field's `onNull`: what to do when the patient has no value for that `filters` entry. */
const ON_NULL_ACTIONS = Object.freeze({
  MATCH: 'match',
  SKIP_FILTER: 'skipFilter',
  SKIP_RULE: 'skipRule',
});

/** Returns null when a skipRule `onNull` applies, and {} when the rule cannot be turned into a search. */
const buildQuery = (sourceResource, decisionRule) => {
  const esquery = {};
  esquery.query = {};
  esquery.query.function_score = {
    query: {
      bool: {}
    },
    // See matching.boostMode in the config templates
    boost_mode: config.get('matching:boostMode') || "sum",
    functions: [],
    min_score: decisionRule.potentialMatchThreshold
  };
  let esfunction = {
    script_score: {
      script: {
        source: "string_similarity",
        lang: "similarity_scripts",
        params: {}
      }
    }
  };
  if (decisionRule.matchingType === 'deterministic') {
    esfunction.script_score.script.params.score_mode = 'sum';
  } else if (decisionRule.matchingType === 'probabilistic') {
    esfunction.script_score.script.params.score_mode = 'fellegi-sunter';
    esfunction.script_score.script.params.base_score = 100.0;
  }
  let matchers = [];
  for (const ruleField in decisionRule.fields) {
    const rule = decisionRule.fields[ruleField];
    let null_handling;
    let null_handling_both;
    if(rule.null_handling) {
      null_handling = rule.null_handling;
    } else if(decisionRule.null_handling) {
      null_handling = decisionRule.null_handling;
    }

    if(rule.null_handling_both) {
      null_handling_both = rule.null_handling_both;
    } else if(decisionRule.null_handling_both) {
      null_handling_both = decisionRule.null_handling_both;
    }
    let path = rule.espath;
    let pathValue = fhirpath.evaluate(sourceResource, rule.fhirpath);
    const values = [];
    if (Array.isArray(pathValue) && !(pathValue.length === 1 && pathValue[0] === undefined)) {
      if (pathValue.length === 0) {
        values.push("");
      }
      for (const value of pathValue) {
        values.push(value);
      }
    } else {
      if (!pathValue || (Array.isArray(pathValue) && pathValue.length === 1 && pathValue[0] === undefined)) {
        pathValue = "";
      }
      if (typeof pathValue === 'object' && Object.keys(pathValue).length === 0) {
        pathValue == "";
      }
      values.push(pathValue);
    }
    // A value found more than once is joined once: "X X" matches nothing in the index
    const value = [...new Set(values)].join(" ");
    if (rule.algorithm === 'phonetic' && decisionRule.matchingType === 'probabilistic') {
      logger.error('Phonetic is not supported for probabilistic matching, use it for deterministic matching only. Aborting matching process');
      return {};
    }
    if (rule.algorithm === 'phonetic') {
      path += '.phonetic';
      if (!esquery.query.function_score.query.bool.must) {
        esquery.query.function_score.query.bool.must = [];
      }
      let phonet = {};
      phonet.match = {};
      phonet.match[path] = {
        query: value
      };
      esquery.query.function_score.query.bool.must.push(phonet);
      continue;
    }
    let matcher = {
      field: path,
      value
    };
    if(null_handling) {
      matcher.null_handling = null_handling;
    }
    if(null_handling_both) {
      matcher.null_handling_both = null_handling_both;
    }
    if (rule.algorithm === 'exact') {
      matcher.matcher = 'normalized-levenshtein-similarity';
      matcher.threshold = 1.0;
    } else {
      matcher.matcher = rule.algorithm;
      if (!isNaN(parseFloat(rule.threshold))) {
        matcher.threshold = rule.threshold;
      }
    }
    if (!isNaN(parseFloat(rule.weight)) && decisionRule.matchingType === 'deterministic') {
      matcher.weight = rule.weight;
    }
    if (decisionRule.matchingType === 'probabilistic') {
      matcher.m_value = rule.mValue;
      matcher.u_value = rule.uValue;
    }
    matchers.push(matcher);
  }
  esfunction.script_score.script.params.matchers = matchers;
  esquery.query.function_score.functions.push(esfunction);
  if ((!decisionRule.filters || Object.keys(decisionRule.filters).length === 0) && Object.keys(esquery.query.function_score.query.bool).length === 0) {
    esquery.query.function_score.query = {
      match_all: {}
    };
  }
  if (decisionRule.filters && Object.keys(decisionRule.filters).length > 0) {
    const onNullActions = Object.values(ON_NULL_ACTIONS);
    for (const filterField in decisionRule.filters) {
      const { onNull } = decisionRule.filters[filterField];
      if (onNull !== undefined && !onNullActions.includes(onNull)) {
        logger.error(`Blocking field ${filterField} has onNull ${onNull}, which is not one of ${onNullActions.join(', ')}. Aborting matching process`);
        return {};
      }
    }
    esquery.query.function_score.query.bool.filter = [];
    for (const filterField in decisionRule.filters) {
      const block = decisionRule.filters[filterField];
      const term = {};
      const path = block.espath;
      let pathValue = fhirpath.evaluate(sourceResource, block.fhirpath);
      const noValue = pathValue.every((value) => value === '');
      if (noValue && block.onNull === ON_NULL_ACTIONS.SKIP_RULE) {
        logger.info(`Not running a decision rule, as the patient has no value for its blocking field ${filterField}`);
        return null;
      }
      if (noValue && block.onNull === ON_NULL_ACTIONS.SKIP_FILTER) {
        continue;
      }
      if (Array.isArray(pathValue) && !(pathValue.length === 1 && pathValue[0] === undefined)) {
        if (pathValue.length === 0) {
          term[path] = '';
          esquery.query.function_score.query.bool.filter.push({
            term
          });
        }
        for (const value of pathValue) {
          term[path] = value;
          const tmpTerm = _.cloneDeep(term);
          esquery.query.function_score.query.bool.filter.push({
            term: tmpTerm,
          });
        }
      } else {
        if (!pathValue || (Array.isArray(pathValue) && pathValue.length === 1 && pathValue[0] === undefined)) {
          pathValue = '';
        }
        if (typeof pathValue === 'object' && Object.keys(pathValue).length === 0) {
          pathValue == '';
        }
        term[path] = pathValue;
        esquery.query.function_score.query.bool.filter.push({
          term,
        });
      }
    }
    // A bool with no clauses scores 1 like match_all, while a match_all filter scores 0
    if (esquery.query.function_score.query.bool.filter.length === 0) {
      esquery.query.function_score.query.bool.filter.push({ match_all: {} });
    }
  }
  return esquery;
};

const getESDocument = (query, callback) => {
  let error = false;
  let documents = [];
  if(!query) {
    query = {};
  }
  let url = URI(config.get('elastic:server'))
    .segment(config.get('elastic:index'))
    .segment('_search')
    .addQuery('scroll', '1m')
    .addQuery('size', 1000)
    .toString();
  let scroll_id = null;
  // A 429 means the search engine is busy, so the same request is retried after a delay, up to three attempts
  let attempts = 0;
  let retry = false;
  // Every scroll context stays open for its keep-alive unless it is cleared. Under batch load they reach
  // search.max_open_scroll_context (500 by default) and every later search fails, so it is cleared once
  // all hits are read.
  let lastScrollId = null;
  async.doWhilst(
    (callback) => {
      axios.post(url, query, {
        auth: {
          username: config.get("elastic:username"),
          password: config.get('elastic:password'),
        },
      }).then((response) => {
        attempts = 0;
        retry = false;
        if(response.data.hits && response.data.hits.hits && Array.isArray(response.data.hits.hits)) {
          documents = documents.concat(response.data.hits.hits);
        }
        if(response.data._scroll_id) {
          lastScrollId = response.data._scroll_id;
        }
        if(response.data.hits.hits.length === 0 || response.data.hits.total.value == documents.length || !response.data._scroll_id) {
          scroll_id = null;
        } else {
          scroll_id = response.data._scroll_id;
          url = URI(config.get('elastic:server'))
            .segment('_search')
            .segment('scroll')
            .toString();
          query = {
            scroll: '1m',
            scroll_id: scroll_id
          };
        }
        return callback(null);
      }).catch((err) => {
        if(err.response && err.response.status === 429 && ++attempts < 3) {
          logger.warn('ES is overloaded with too many requests, delaying for 2 seconds');
          retry = true;
          setTimeout(() => {
            return callback(null);
          }, 2000);
        } else {
          retry = false;
          error = err;
          logger.error(err);
          scroll_id = null;
          return callback(null);
        }
      });
    },
    (callback) => {
      return callback(null, retry || scroll_id !== null);
    },
    () => {
      if(!lastScrollId) {
        return callback(error, documents);
      }
      const clearUrl = URI(config.get('elastic:server')).segment('_search').segment('scroll').toString();
      axios.delete(clearUrl, {
        data: { scroll_id: [lastScrollId] },
        auth: {
          username: config.get("elastic:username"),
          password: config.get("elastic:password"),
        },
      }).then(() => {
        return callback(error, documents);
      }, (err) => {
        // A failure here doesn't affect the hits already read
        logger.warn('Failed to clear ES scroll context: ' + err.message);
        return callback(error, documents);
      });
    }
  );
};

/**
 * Matches `sourceResource` against the index with every decision rule. Besides the matches, the result's
 * `matchedRule` is the decision rule behind the auto match that chose `matchedGoldenRecords`, or undefined when
 * nothing auto-matched.
 */
const performMatch = ({
  sourceResource,
  currentGoldenLink,
  ignoreList
}, callback) => {
  logger.info('Finding matches for patient ' + JSON.stringify(sourceResource.identifier, 0, 2));
  let error = false;
  let maxScore;
  let resourceID; //ID of a matched resource that has the highest score
  const ESMatches = [];
  const FHIRPotentialMatches = {
    entry: []
  };
  const FHIRAutoMatched = {
    entry: []
  };
  const FHIRConflictsMatches = {
    entry: []
  };
  // A failure is reported with empty results, so callers can't mistake it for finding no matches
  const failed = (err) => callback({
    error: err,
    FHIRAutoMatched: { entry: [] },
    FHIRPotentialMatches: { entry: [] },
    FHIRConflictsMatches: { entry: [] },
    ESMatches: [],
    matchedGoldenRecords: { entry: [] }
  });
  refreshIndex(() => {
    const decisionRules = config.get('rules');
    async.eachSeries(decisionRules, (decisionRule, nxtRule) => {
      if (decisionRule.matchingType !== 'probabilistic' && decisionRule.matchingType !== 'deterministic') {
        logger.error('Matching type is not specified under decision rule, should be either deterministic or probabilistic');
        return failed(new Error('A decision rule has no valid matchingType'));
      }
      let esquery = buildQuery(sourceResource, decisionRule);
      if (esquery === null) {
        return nxtRule();
      }
      if (Object.keys(esquery).length === 0) {
        return failed(new Error('A decision rule could not be turned into a search'));
      }
      getESDocument(esquery, (err, documents) => {
        if (err) {
          return failed(err);
        }
        if(documents.length === 0) {
          return nxtRule();
        }
        const potentialHits = [];
        const autoHits = [];
        const conflictsHits = [];
        for (const hit of documents) {
          const id = hit['_id'];
          if (ignoreList.includes(id)) {
            continue;
          }
          const isBroken = generalMixin.isMatchBroken(sourceResource, `Patient/${id}`);
          if (isBroken) {
            continue;
          }
          const score = parseFloat(hit['_score']);
          if(score < decisionRule.autoMatchThreshold) {
            potentialHits.push(hit);
          } else if(score >= decisionRule.autoMatchThreshold) {
            autoHits.push(hit);
            // the highest-scoring auto match, across all rules, decides which golden record the patient joins
            if (maxScore === undefined || score > maxScore) {
              resourceID = id;
              maxScore = score;
            }
          }
        }
        ESMatches.push({
          rule: decisionRule,
          potentialMatchResults: potentialHits,
          autoMatchResults: autoHits,
          conflictsMatchResults: conflictsHits,
          query: esquery
        });
        return nxtRule();
      });
    }, () => {
      const goldenRecords = {
        entry: []
      };
      const fhirMatchResults = {
        entry: []
      };
      async.parallel({
        auto: (callback) => {
          if(resourceID) {
            let query;
            for (const esmatched of ESMatches) {
              for (const res of esmatched.autoMatchResults) {
                if (!query) {
                  query = '_id=' + res['_id'];
                } else {
                  query += ',' + res['_id'];
                }
              }
            }
            if(!query) {
              return callback(null);
            }
            query += '&_include=Patient:link';
            fhirWrapper.getResource({
              resource: 'Patient',
              query,
              noCaching: true
            }, (resourceData) => {
              goldenRecords.entry = resourceData.entry.filter((entry) => {
                return entry.search.mode === 'include';
              });
              fhirMatchResults.entry = resourceData.entry.filter((entry) => {
                //find and use another match that has the same score as resourceID but is linked to the current golden ID of the submitted patient
                if(entry.resource.link) {
                  for(let link of entry.resource.link) {
                    let sameScore = ESMatches.find((esmatch) => {
                      return esmatch.autoMatchResults.find((autoM) => {
                        return autoM['_score'] === maxScore && entry.resource.id === autoM['_id'] && autoM['_id'] !== resourceID;
                      });
                    });
                    if(link.other.reference.split('/')[1] === currentGoldenLink && sameScore) {
                      resourceID = entry.resource.id;
                    }
                  }
                }
                // end of finding another match

                return entry.search.mode === 'match';
              });
              return callback(null);
            });
          } else {
            return callback(null);
          }
        },
        potential: (callback) => {
          let query;
          for (const esmatched of ESMatches) {
            for (const res of esmatched.potentialMatchResults) {
              if (!query) {
                query = '_id=' + res['_id'];
              } else {
                query += ',' + res['_id'];
              }
            }
          }
          if(!query) {
            return callback(null);
          }
          fhirWrapper.getResource({
            resource: 'Patient',
            query,
            noCaching: true
          }, (resourceData) => {
            FHIRPotentialMatches.entry = resourceData.entry;
            return callback(null);
          });
        }
      }, () => {
        // The index can still hold a document whose patient is gone from FHIR, for example after a FHIR restore or
        // before the next sync. If that document wins, the golden record below can't be found and every real auto
        // match becomes a conflict, so the highest scoring auto match FHIR did return wins instead, preferring one on
        // the patient's current golden record on a tie, as above.
        if(resourceID && !fhirMatchResults.entry.find((entry) => entry.resource.id === resourceID)) {
          const onCurrentGolden = (entry) => (entry.resource.link || []).some((link) => {
            return link.other && link.other.reference.split('/')[1] === currentGoldenLink;
          });
          let best;
          for (const esmatched of ESMatches) {
            for (const res of esmatched.autoMatchResults) {
              const live = fhirMatchResults.entry.find((entry) => entry.resource.id === res['_id']);
              if (!live) {
                continue;
              }
              const score = parseFloat(res['_score']);
              const current = Boolean(currentGoldenLink) && onCurrentGolden(live);
              if (!best || score > best.score || (score === best.score && current && !best.current)) {
                best = { id: res['_id'], score, current };
              }
            }
          }
          if (best) {
            logger.warn('Auto match ' + resourceID + ' is in Elasticsearch but not in FHIR; using auto match ' + best.id + ' instead');
            resourceID = best.id;
          }
        }
        if(resourceID) {
          // the rule behind the auto match that chose the golden record: if more than one rule auto-matched that
          // record, the one with the higher score, or the earlier rule on a tie
          let matchedRule;
          let matchedRuleScore;
          for (const esmatched of ESMatches) {
            for (const res of esmatched.autoMatchResults) {
              const score = parseFloat(res['_score']);
              if (res['_id'] === resourceID && (matchedRuleScore === undefined || score > matchedRuleScore)) {
                matchedRule = esmatched.rule;
                matchedRuleScore = score;
              }
            }
          }
          // get golden id of the resource that had higher score
          let goldenID;
          for (const entry of fhirMatchResults.entry) {
            if (entry.resource.id === resourceID) {
              if (entry.resource.link && Array.isArray(entry.resource.link) && entry.resource.link.length > 0) {
                goldenID = entry.resource.link[0].other.reference;
              }
            }
          }
          // remove any other matched resources that has different golden id than the one with highest score
          for(let fhirMatch of fhirMatchResults.entry) {
            // a record that isn't linked to a golden record yet can't share the chosen one
            let sameGoldenID = (fhirMatch.resource.link || []).find((link) => {
              return link && link.other && link.other.reference === goldenID;
            });
            if(sameGoldenID) {
              FHIRAutoMatched.entry.push(fhirMatch);
            } else {
              FHIRConflictsMatches.entry.push(fhirMatch);
            }
          }

          // remove any other matched ES resources that has different golden id than the one with highest score
          for (const index in ESMatches) {
            let deletedAutoIndex = 0;
            let total = ESMatches[index].autoMatchResults.length;
            for(let autoIndex = 0; autoIndex < total; autoIndex++) {
              let autoMatch = ESMatches[index].autoMatchResults[autoIndex - deletedAutoIndex];
              let exist = FHIRAutoMatched.entry.find((entry) => {
                return entry.resource.id === autoMatch['_id'];
              });
              if(!exist) {
                ESMatches[index].conflictsMatchResults.push(autoMatch);
                ESMatches[index].autoMatchResults.splice(autoIndex - deletedAutoIndex, 1);
                deletedAutoIndex++;
              }
            }
          }

          //move to automatch any potential match that has the same golden id as those on auto match
          let deletedIndex = 0;
          let total = FHIRPotentialMatches.entry.length;
          for(let potentialIndex = 0; potentialIndex < total; potentialIndex++) {
            let potentialMatch = FHIRPotentialMatches.entry[potentialIndex - deletedIndex].resource;
            let sameGoldenID = (potentialMatch.link || []).find((link) => {
              return link && link.other && link.other.reference === goldenID;
            });
            if(sameGoldenID) {
              FHIRPotentialMatches.entry.splice(potentialIndex - deletedIndex, 1);
              deletedIndex++;
              FHIRAutoMatched.entry.push({
                resource: potentialMatch
              });
              for(let esIndex in ESMatches) {
                let esmatch = ESMatches[esIndex];
                for(let esPotIndex in esmatch.potentialMatchResults) {
                  let esPotMatch = esmatch.potentialMatchResults[esPotIndex];
                  if(esPotMatch['_id'] === potentialMatch.id) {
                    ESMatches[esIndex].potentialMatchResults.splice(esPotIndex, 1);
                    ESMatches[esIndex].autoMatchResults.push(esPotMatch);
                  }
                }
              }
            }
          }
          // end of moving automatch

          goldenRecords.entry = goldenRecords.entry.filter((entry) => {
            return entry.resource.resourceType + '/' + entry.resource.id === goldenID;
          });
          logger.info('Done matching');
          return callback({
            error,
            FHIRAutoMatched,
            FHIRPotentialMatches,
            FHIRConflictsMatches,
            ESMatches,
            matchedGoldenRecords: goldenRecords,
            // a winning record with no golden record chose none
            matchedRule: goldenRecords.entry.length > 0 ? matchedRule : undefined
          });
        } else {
          logger.info('Done matching');
          return callback({
            error,
            FHIRAutoMatched,
            FHIRPotentialMatches,
            FHIRConflictsMatches,
            ESMatches,
            matchedGoldenRecords: { entry: [] }
          });
        }
      });
    });
  });
};

module.exports = {
  buildQuery,
  performMatch,
  refreshIndex
};