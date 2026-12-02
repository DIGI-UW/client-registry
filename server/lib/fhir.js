'use strict';
const request = require('./modules/httpRequest');
const URI = require('urijs');
const async = require('async');
const uuid4 = require('uuid/v4');
const isJSON = require('is-json');
const logger = require('./winston');
const config = require('./config');

class InvalidRequestError extends Error {
  constructor (message, status) {
    super( message );
    this.response = {
      status: status || 400,
      body: {
        resourceType: "OperationOutcome",
        issue: [
          {
            severity: "error",
            code: "required",
            diagnostics: message
          }
        ]
      }
    };
  }
}

module.exports = () => ({
  /**
   *
   * @param {FHIRResource} resource
   * @param {Array} extraPath // i.e ['_history]
   * @param {FHIRURL} url
   * @param {ResourceID} id // id of a resource
   * @param {Integer} count
   * @param {Object} callback
   */
  getResource({
    resource,
    extraPath = [],
    noCaching = false,
    url,
    id,
    query,
    count
  }, callback) {
    let statusCode = 500;
    let resourceData = {};
    resourceData.entry = [];
    if (!url) {
      url = URI(config.get('fhirServer:baseURL')).segment(resource);
      for (const path of extraPath) {
        url.segment(path);
      }
      if (id) {
        url.segment(id);
      }
      if (count && !isNaN(count)) {
        url.addQuery('_count', count);
      } else {
        count = 0;
      }
      if (query) {
        const queries = query.split('&');
        for (const qr of queries) {
          const qrArr = qr.split('=');
          if (qrArr.length !== 2) {
            logger.error('Invalid query supplied, stop getting resources');
            return callback(resourceData, 400);
          }
          url.addQuery(qrArr[0], qrArr[1]);
          // A _count in the query only sets the page size and every page is still read. Pass the
          // `count` argument to limit the number of records.
        }
      }
      url = url.toString();
    } else {
      count = true;
    }
    logger.info(`Getting ${url} from server`);
    let headers = {};
    if (noCaching) {
      headers = {
        'Cache-Control': 'no-cache',
      };
    }
    let firstPage = true;
    async.whilst(
      callback1 => {
        return callback1(null, url !== false);
      },
      callback => {
        const options = {
          url,
          withCredentials: true,
          auth: {
            username: config.get('fhirServer:username'),
            password: config.get('fhirServer:password'),
          },
          headers
        };
        url = false;
        request.get(options, (err, res, body) => {
          statusCode = res?.statusCode ?? 500;
          if (res && (res.statusCode < 200 || res.statusCode > 299) && res.statusCode !== 404) {
            logger.error(body);
          }
          if (err) {
            logger.error(err);
          }
          if (!isJSON(body)) {
            logger.error(options);
            logger.error(body);
            logger.error('Non JSON has been returned while getting data for resource ' + resource);
            return callback(null, false);
          }
          body = JSON.parse(body);
          // After the first page, an error or an empty page leaves what was already read; an error still stops
          // paging below and is returned as the status
          if (id && body || body.resourceType !== 'Bundle') {
            if (firstPage) {
              resourceData = body;
            }
          } else if (body.entry && body.entry.length > 0) {
            if (count) {
              resourceData = {
                ...body
              };
            } else {
              resourceData.entry = resourceData.entry.concat(body.entry);
              if (body.total !== undefined) {
                resourceData.total = body.total;
              }
            }
          } else if (firstPage) {
            resourceData = { ...body };
            resourceData.entry = [];
          }
          firstPage = false;
          let next = body.link && body.link.find(link => link.relation === 'next');

          if (err || res.statusCode < 200 || res.statusCode > 299) {
            next = false;
          }
          if (!count || (count && !isNaN(count) && resourceData.entry && resourceData.entry.length < count)) {
            if (next) {
              url = next.url;
            }
          }
          if (!id) {
            resourceData.link = body.link;
          }
          return callback(null, url);
        });
      }, () => {
        return callback(resourceData, statusCode);
      }
    );
  },

  deleteResource(resource, callback) {
    const url = URI(config.get('fhirServer:baseURL'))
      .segment(resource)
      .toString();
    const options = {
      url,
      withCredentials: true,
      auth: {
        username: config.get('fhirServer:username'),
        password: config.get('fhirServer:password'),
      },
    };
    request.delete(options, (err, res, body) => {
      if (err) {
        logger.error(err);
        return callback(err);
      }
      if (res.statusCode && (res.statusCode < 200 || res.statusCode > 399)) {
        return callback(true);
      }
      callback(err, body);
    });
  },

  saveResource({
    resourceData
  }, callback) {
    logger.info('Saving resource data');
    const url = URI(config.get('fhirServer:baseURL')).toString();
    const options = {
      url,
      headers: {
        'Content-Type': 'application/json',
      },
      withCredentials: true,
      auth: {
        username: config.get('fhirServer:username'),
        password: config.get('fhirServer:password'),
      },
      json: resourceData,
    };
    request.post(options, (err, res, body) => {
      if (res.statusCode < 200 || res.statusCode > 299) {
        logger.error('saving ' + JSON.stringify(resourceData,0,2));
        logger.error(JSON.stringify(body, 0, 2));
        err = true;
      }
      if (err) {
        logger.error(err);
        return callback(err, body);
      }
      logger.info('Resource(s) data saved successfully');
      callback(err, body);
    });
  },

  create(resource, callback) {
    let err;
    if ( resource === undefined ) {
      err = new InvalidRequestError( "resource must be defined" );
      err.response = { status: 400 };
      return callback(400, err);
    }
    let url = URI(config.get('fhirServer:baseURL'));
    if ( resource.resourceType !== "Bundle" ) {
      url = url.segment(resource.resourceType);
    } else {
      if ( !( resource.type === "transaction" || resource.type === "batch" ) ) {
        err = new InvalidRequestError( "Bundles must of type 'transaction' or 'batch'" );
        err.response = { status: 400 };
        return callback(400, err);
      }
    }
    url = url.toString();
    const options = {
      url,
      headers: {
        'Content-Type': 'application/json',
      },
      withCredentials: true,
      auth: {
        username: config.get('fhirServer:username'),
        password: config.get('fhirServer:password'),
      },
      json: resource,
    };
    request.post(options, (err, res, body) => {
      let code;
      if(res && res.statusCode) {
        code = res.statusCode;
      } else {
        code = 500;
      }
      return callback(code, err, res, body);
    });
  },

  '$meta-delete'({
    resourceParameters,
    resourceType,
    resourceID
  }) {
    return new Promise((resolve, reject) => {
      const url = URI(config.get('fhirServer:baseURL'))
        .segment(resourceType)
        .segment(resourceID)
        .segment('$meta-delete')
        .toString();
      const options = {
        url,
        headers: {
          'Content-Type': 'application/json',
        },
        withCredentials: true,
        auth: {
          username: config.get('fhirServer:username'),
          password: config.get('fhirServer:password'),
        },
        json: resourceParameters,
      };
      request.post(options, (err, res, body) => {
        if (err) {
          return reject(err);
        }
        // a redirect isn't followed for POST, so a 3xx means the tag wasn't removed either
        if (res.statusCode < 200 || res.statusCode > 299) {
          const error = new Error(`$meta-delete on ${resourceType}/${resourceID} returned ${res.statusCode}`);
          error.statusCode = res.statusCode;
          error.body = body;
          return reject(error);
        }
        return resolve();
      });
    });
  },

  createGoldenRecord() {
    const goldenRecord = {
      id: uuid4(),
      resourceType: 'Patient',
      meta: {
        tag: [{
          code: config.get('codes:goldenRecord'),
          display: 'Golden Record'
        }]
      }
    };
    return goldenRecord;
  },
});
