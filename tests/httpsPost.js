const https = require('https');
const axios = require('axios');

/**
 * POSTs `options.json` to `options.url` with the client certificate in `options.agentOptions`
 * (`cert`, `key`, `ca`), calling back `(err, res, body)` the way the `request` package did:
 * `err` only when no response arrived, otherwise `res.statusCode`, `res.headers` and the parsed body,
 * whatever the HTTP status.
 */
function post(options, callback) {
  const { cert, key, ca } = options.agentOptions;
  axios.post(options.url, options.json, {
    httpsAgent: new https.Agent({ cert, key, ca }),
    headers: { accept: 'application/json' },
    validateStatus: () => true,
  }).then((res) => {
    const response = { statusCode: res.status, headers: { ...res.headers }, body: res.data };
    process.nextTick(() => callback(null, response, res.data));
  }, (err) => {
    process.nextTick(() => callback(err));
  });
}

module.exports = { post };
