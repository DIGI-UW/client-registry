const fs = require('fs');
const https = require('https');
const path = require('path');
const { loadFeature } = require('jest-cucumber');

const serverDir = path.resolve(__dirname, '../../..');

/**
 * Request options for calling a running OpenCR as the `openmrs` client, authenticated with the sample client
 * certificate. Responses with any HTTP status resolve, so steps can assert on the status.
 */
function clientOptions() {
  return {
    httpsAgent: new https.Agent({
      cert: fs.readFileSync(path.join(serverDir, 'clientCertificates/openmrs_cert.pem')),
      key: fs.readFileSync(path.join(serverDir, 'clientCertificates/openmrs_key.pem')),
      ca: fs.readFileSync(path.join(serverDir, 'serverCertificates/server_cert.pem')),
      rejectUnauthorized: false,
    }),
    validateStatus: () => true,
  };
}

/** Loads a feature file from the repository's `features/` directory by file name. */
function feature(name) {
  return loadFeature(path.join(serverDir, '../features', name));
}

module.exports = { clientOptions, feature };
