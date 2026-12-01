'use strict';
const crypto = require('crypto');
const https = require('https');
const events = require('events');
const axios = require('axios');

/**
 * Registers OpenCR as an OpenHIM mediator, fetches its config and sends heartbeats, using OpenHIM's
 * token authentication (the only method openhim-core accepts by default). This replaces
 * openhim-mediator-utils, whose CommonJS releases either depend on the deprecated `request` package
 * (0.2.x) or only send Basic auth (0.4.x).
 *
 * `options` is the `mediator:api` config: `apiURL`, `username`, `password`, `urn` and
 * `trustSelfSigned` (accept a self-signed OpenHIM certificate).
 */

const salts = new Map();
const emitter = new events.EventEmitter();
let timer;

function send(options, reqOptions) {
  return axios({
    ...reqOptions,
    url: `${options.apiURL}${reqOptions.url}`,
    httpsAgent: new https.Agent({ rejectUnauthorized: !options.trustSelfSigned }),
    validateStatus: () => true,
  });
}

/** Fetches and caches the user's salt, which OpenHIM requires before token-authenticated calls. */
function authenticate(options, callback) {
  send(options, { method: 'GET', url: `/authenticate/${options.username}` }).then((res) => {
    if (res.status !== 200 || !res.data || !res.data.salt) {
      return callback(new Error(`User ${options.username} not found when authenticating with core API`));
    }
    salts.set(options.username, res.data.salt);
    callback(null, res.data);
  }, callback);
}

/** OpenHIM token auth headers; each call uses a fresh timestamp. */
function authHeaders(options) {
  const salt = salts.get(options.username);
  const now = new Date().toISOString();
  const passhash = crypto.createHash('sha512').update(salt + options.password).digest('hex');
  const token = crypto.createHash('sha512').update(passhash + salt + now).digest('hex');
  return {
    'auth-username': options.username,
    'auth-ts': now,
    'auth-salt': salt,
    'auth-token': token,
  };
}

/** Creates or updates the mediator in OpenHIM; calls back with an error unless OpenHIM answers 201. */
function registerMediator(options, mediatorConfig, callback) {
  authenticate(options, (err) => {
    if (err) {
      return callback(err);
    }
    send(options, { method: 'POST', url: '/mediators', headers: authHeaders(options), data: mediatorConfig }).then((res) => {
      if (res.status !== 201) {
        return callback(new Error(`Received a non-201 response code, the response body was: ${JSON.stringify(res.data)}`));
      }
      callback();
    }, callback);
  });
}

/**
 * Sends one heartbeat. With `forceConfig`, OpenHIM returns the mediator's config. Results go to
 * `callback` when given, otherwise a non-empty config is emitted as 'config' and failures as 'error'.
 */
function sendHeartbeat(options, forceConfig, callback) {
  const data = { uptime: process.uptime() };
  if (forceConfig) {
    data.config = true;
  }
  const fail = (err) => (callback ? callback(err) : emitter.emit('error', err));
  send(options, {
    method: 'POST',
    url: `/mediators/${options.urn}/heartbeat`,
    headers: authHeaders(options),
    data,
  }).then((res) => {
    if (res.status !== 200) {
      return fail(new Error(`Heartbeat unsuccessful, received status code of ${res.status}`));
    }
    const body = res.data;
    if (body && body !== 'OK') {
      return callback ? callback(null, body) : emitter.emit('config', body);
    }
    if (callback) {
      callback(null, {});
    }
  }, fail);
}

/** Fetches the mediator's config from OpenHIM. */
function fetchConfig(options, callback) {
  authenticate(options, (err) => {
    if (err) {
      return callback(err);
    }
    sendHeartbeat(options, true, callback);
  });
}

/**
 * Sends a heartbeat every `interval` ms (default 10s). Returns an emitter that emits 'config' when
 * OpenHIM sends a changed config, and 'error' for failed heartbeats.
 */
function activateHeartbeat(options, interval = 10000) {
  authenticate(options, (err) => {
    if (err) {
      return emitter.emit('error', err);
    }
    clearInterval(timer);
    timer = setInterval(() => sendHeartbeat(options), interval);
  });
  return emitter;
}

function deactivateHeartbeat() {
  clearInterval(timer);
}

module.exports = {
  registerMediator,
  fetchConfig,
  activateHeartbeat,
  deactivateHeartbeat,
};
