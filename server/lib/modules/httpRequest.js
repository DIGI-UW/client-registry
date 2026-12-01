'use strict';
const axios = require('axios');

/**
 * Callback-style HTTP helpers that keep the contract of the deprecated `request` package this code
 * was written against, implemented with axios:
 *
 * - `options` takes `url`, `headers`, `auth` ({ username, password }) and `json`. `json` set to an
 *   object or array sends it as the JSON body; any truthy `json` also asks for JSON back and parses
 *   the response when it is valid JSON.
 * - `callback(err, res, body)` gets an `err` only when no response arrived (e.g. connection refused).
 *   Every HTTP status, including 4xx and 5xx, is a normal response: `res.statusCode`, `res.headers`
 *   (lower-case names) and `res.body`, which is also passed as `body`.
 * - Without `json`, `body` is the raw response text.
 * - Redirects are followed for GET only (up to 10); for other methods the 3xx is returned as the
 *   response, so a POST or PUT is never silently turned into a GET of another URL.
 *
 * The callback runs outside the promise chain, so an exception thrown by it surfaces as an uncaught
 * exception (as it did with `request`) rather than being swallowed or calling the callback twice.
 */
function send(method, options, callback) {
  const headers = { ...options.headers };
  const config = {
    method,
    url: options.url,
    headers,
    validateStatus: () => true,
    maxRedirects: method === 'get' ? 10 : 0,
    responseType: 'text',
    transformResponse: [data => data],
  };
  if (options.auth) {
    config.auth = {
      username: options.auth.username || '',
      password: options.auth.password || '',
    };
  }
  if (options.json) {
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'accept')) {
      headers.accept = 'application/json';
    }
    if (typeof options.json === 'object') {
      config.data = options.json;
    }
  }

  const respond = (res) => {
    let body = res.data;
    if (options.json && typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // request kept non-JSON bodies as text
      }
    }
    const response = {
      statusCode: res.status,
      headers: { ...res.headers },
      body,
    };
    process.nextTick(() => callback(null, response, body));
  };

  axios.request(config).then(respond, (err) => {
    process.nextTick(() => callback(err));
  });
}

module.exports = {
  get: (options, callback) => send('get', options, callback),
  post: (options, callback) => send('post', options, callback),
  put: (options, callback) => send('put', options, callback),
  delete: (options, callback) => send('delete', options, callback),
};
