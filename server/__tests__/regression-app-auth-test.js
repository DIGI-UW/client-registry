'use strict';
/**
 * Pins the observable behavior of lib/app.js in standalone (non-mediator) mode: JWT checks on /ocrux
 * paths, client certificate checks on everything else, static GUI serving, URL rewriting and JSON body
 * parsing.
 *
 * app.js only exports start(), which reads serverCertificates/*.pem at require time and listens over
 * HTTPS. The .pem reads are redirected to fixtures in regressionCerts/ and app:port is set to 0 through
 * the environment. Modules that do I/O at start (cron jobs, prerequisites, ES sync) are mocked.
 * Each describe block loads a fresh copy of app.js because it keeps a module level `authorized` flag.
 * Under jest `module.parent` is null, so requiring app.js also runs its own start(); every HTTPS server
 * created is tracked and closed.
 */
jest.mock('../lib/winston', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../lib/modules/cronjobs', () => ({}));
jest.mock('../lib/prerequisites', () => ({ init: jest.fn() }));
jest.mock('../lib/tools/cacheFHIR', () => ({ fhir2ES: jest.fn() }));
jest.mock('../lib/modules/httpRequest');

const fs = require('fs');
const https = require('https');
const path = require('path');
const jwt = require('jsonwebtoken');

const CERT_DIR = path.join(__dirname, 'regressionCerts');
const pem = name => fs.readFileSync(path.join(CERT_DIR, `${name}.pem`));
const SERVER_KEY = pem('server_key');
const SERVER_CERT = pem('server_cert');
const CLIENT = { key: pem('client_key'), cert: pem('client_cert') };
const NO_CN_CLIENT = { key: pem('nocn_key'), cert: pem('nocn_cert') };
const ROGUE_CLIENT = { key: pem('rogue_key'), cert: pem('rogue_cert') };

const SECRET = '3084e343-71bc-4247-86e4-ea210af89c28';
const ORIGINAL_ENV = { ...process.env };

let port;
let requestMock;
let appConfig;
let loggerMock;
let servers = [];

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

function startApp(nodeEnv = 'test') {
  Object.assign(process.env, { NODE_ENV: nodeEnv, app__port: '0' });
  const realCreateServer = https.createServer;
  const createSpy = jest.spyOn(https, 'createServer').mockImplementation((...args) => {
    const srv = realCreateServer(...args);
    servers.push(srv);
    return srv;
  });
  const realReadFileSync = fs.readFileSync;
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
    if (typeof file === 'string' && file.endsWith('serverCertificates/server_key.pem')) {
      return SERVER_KEY;
    }
    if (typeof file === 'string' && file.endsWith('serverCertificates/server_cert.pem')) {
      return SERVER_CERT;
    }
    return realReadFileSync(file, ...rest);
  });
  let app;
  jest.isolateModules(() => {
    app = require('../lib/app');
    requestMock = require('../lib/modules/httpRequest');
    appConfig = require('../lib/config');
    loggerMock = require('../lib/winston');
  });
  spy.mockRestore();
  return new Promise((resolve) => {
    app.start((srv) => {
      createSpy.mockRestore();
      port = srv.address().port;
      resolve();
    });
  });
}

function call({ method = 'GET', path: urlPath, headers = {}, body, client }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers,
      rejectUnauthorized: false,
      agent: false,
      ...(client || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

const bearer = token => ({ authorization: `Bearer ${token}` });
const validToken = () => jwt.sign({ id: 'user-1' }, SECRET, { expiresIn: 5400 });

/** Loads a fresh app for the enclosing describe block. */
function useFreshApp(nodeEnv) {
  beforeAll(() => startApp(nodeEnv));
  afterAll(async () => {
    restoreEnv();
    await Promise.all(servers.map(srv => new Promise(resolve => srv.close(() => resolve()))));
    servers = [];
  });
}

describe('JWT validation on /ocrux paths', () => {
  useFreshApp();

  test('missing Authorization header is rejected with 401', async () => {
    const res = await call({ path: '/ocrux/config/getURI' });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: 'Token is missing' });
    expect(res.headers['www-authenticate']).toBe('Bearer realm="Token is required"');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['charset']).toBe('utf - 8');
  });

  test.each([
    ['a single word', 'Bearer'],
    ['three words', 'Bearer a b'],
  ])('Authorization header with %s is treated as missing', async (_, value) => {
    const res = await call({ path: '/ocrux/config/getURI', headers: { authorization: value } });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: 'Token is missing' });
  });

  test('a request without a token is logged as a warning naming the request and the reason', async () => {
    await call({ path: '/ocrux/config/getURI' });
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringMatching(/^Rejected GET \/ocrux\/config\/getURI from \S+: no bearer token$/));
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  test('valid token gives access and the rewritten route is served', async () => {
    const res = await call({ path: '/ocrux/config/getURI', headers: bearer(validToken()) });
    expect(res.status).toBe(200);
    expect(res.json.CRBaseURI).toBe('http://openclientregistry.org/fhir');
  });

  test('the auth scheme word is not checked', async () => {
    const res = await call({ path: '/ocrux/config/getClients', headers: { authorization: `Whatever ${validToken()}` } });
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { id: 'openmrs', displayName: 'OpenMRS' },
      { id: 'lims', displayName: 'Lab Info Management System' },
    ]);
  });

  test('claims are not checked: a token without id is accepted', async () => {
    const token = jwt.sign({}, SECRET);
    const res = await call({ path: '/ocrux/config/getURI', headers: bearer(token) });
    expect(res.status).toBe(200);
  });

  test('any HMAC algorithm is accepted with the shared secret', async () => {
    const token = jwt.sign({ id: 'x' }, SECRET, { algorithm: 'HS512' });
    const res = await call({ path: '/ocrux/config/getURI', headers: bearer(token) });
    expect(res.status).toBe(200);
  });

  test.each([
    ['garbage', () => 'not-a-jwt'],
    ['expired', () => jwt.sign({ id: 'x', exp: Math.floor(Date.now() / 1000) - 60 }, SECRET)],
    ['signed with another secret', () => jwt.sign({ id: 'x' }, 'wrong-secret')],
    ['not yet valid', () => jwt.sign({ id: 'x' }, SECRET, { notBefore: 3600 })],
    ['unsigned (alg none)', () => jwt.sign({ id: 'x' }, null, { algorithm: 'none' })],
  ])('%s token is rejected as "Token expired"', async (_, makeToken) => {
    const res = await call({ path: '/ocrux/config/getURI', headers: bearer(makeToken()) });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: 'Token expired' });
    expect(res.headers['www-authenticate']).toBe('Bearer realm="Token expired"');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  test.each([
    ['garbage', () => 'not-a-jwt', 'jwt malformed'],
    ['expired', () => jwt.sign({ id: 'x', exp: Math.floor(Date.now() / 1000) - 60 }, SECRET), 'jwt expired'],
    ['signed with another secret', () => jwt.sign({ id: 'x' }, 'wrong-secret'), 'invalid signature'],
    ['not yet valid', () => jwt.sign({ id: 'x' }, SECRET, { notBefore: 3600 }), 'jwt not active'],
  ])('a rejected %s token is logged with the reason it was rejected', async (_, makeToken, reason) => {
    await call({ path: '/ocrux/config/getURI', headers: bearer(makeToken()) });
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringMatching(
      new RegExp(`^Rejected GET /ocrux/config/getURI from \\S+: ${reason}$`),
    ));
  });

  test('/ocrux/isTokenActive/ answers true for a valid token', async () => {
    const res = await call({ path: '/ocrux/isTokenActive/', headers: bearer(validToken()) });
    expect(res.status).toBe(200);
    expect(res.text).toBe('true');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  test('/ocrux/isTokenActive/ answers 401 for an invalid token', async () => {
    const res = await call({ path: '/ocrux/isTokenActive/', headers: bearer('bad') });
    expect(res.status).toBe(401);
  });

  test('/ocrux/isTokenActive without trailing slash falls through to a 404', async () => {
    const res = await call({ path: '/ocrux/isTokenActive', headers: bearer(validToken()) });
    expect(res.status).toBe(404);
    expect(res.text).toContain('Cannot GET /ocrux/isTokenActive');
  });

  test('/ocrux/user/authenticate needs no token', async () => {
    const base = 'http://localhost:8081/clientregistry/fhir';
    requestMock.__setFhirResults(`${base}/Person?username:exact=nobody`, null, JSON.stringify({ total: 0 }));
    const res = await call({ method: 'POST', path: '/ocrux/user/authenticate?username=nobody&password=x' });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ token: null, role: null, userID: null });
  });

  test('/ocrux/user/authenticate/ with a trailing slash needs a token', async () => {
    const res = await call({ method: 'POST', path: '/ocrux/user/authenticate/?username=nobody&password=x' });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: 'Token is missing' });
  });

  test('OPTIONS needs no token and gets express automatic OPTIONS handling', async () => {
    const res = await call({ method: 'OPTIONS', path: '/ocrux/config/getURI' });
    expect(res.status).toBe(200);
    expect(res.headers['allow']).toBe('GET,HEAD');
  });

  test('unknown /ocrux route with a valid token is a 404 naming the original URL', async () => {
    const res = await call({ path: '/ocrux/nothing/here', headers: bearer(validToken()) });
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.text).toContain('<pre>Cannot GET /ocrux/nothing/here</pre>');
  });
});

describe('client certificate validation on non-/ocrux paths', () => {
  useFreshApp();

  test('no certificate is rejected with 401', async () => {
    const res = await call({ path: '/config/getURI' });
    expect(res.status).toBe(401);
    expect(res.text).toBe('Sorry, you need to provide a client certificate to continue.');
  });

  test('a certificate not signed by the server CA is rejected with 403', async () => {
    const res = await call({ path: '/config/getURI', client: ROGUE_CLIENT });
    expect(res.status).toBe(403);
    expect(res.text).toBe('Sorry, you have submitted an invalid certificate, make sure that your certificate is signed by client registry');
  });

  test('a valid certificate without a CN is rejected with 400', async () => {
    const res = await call({ path: '/config/getURI', client: NO_CN_CLIENT });
    expect(res.status).toBe(400);
    expect(res.text).toBe('You have submitted a valid certificate but missing Common Name (CN)');
  });

  test('a valid certificate with a CN is accepted', async () => {
    const res = await call({ path: '/config/getURI', client: CLIENT });
    expect(res.status).toBe(200);
    expect(res.json.CRBaseURI).toBe('http://openclientregistry.org/fhir');
  });

  test('a JWT does not replace a client certificate outside /ocrux', async () => {
    const res = await call({ path: '/config/getURI', headers: bearer(validToken()) });
    expect(res.status).toBe(401);
  });

});

describe('module level authorized flag', () => {
  useFreshApp();

  // SECURITY BUG: `authorized` is module level and never reset, so after any request passes the /ocrux
  // check (an unauthenticated OPTIONS is enough) every later client skips the certificate check.
  test('one unauthenticated OPTIONS /ocrux request disables certificate checks for everyone', async () => {
    expect((await call({ path: '/config/getURI' })).status).toBe(401);
    await call({ method: 'OPTIONS', path: '/ocrux/anything' });
    const res = await call({ path: '/config/getURI' });
    expect(res.status).toBe(200);
  });
});

describe('static GUI under /crux', () => {
  useFreshApp();

  /**
   * server/gui is the UI build output and isn't committed, so a placeholder stands in when the UI hasn't
   * been built. Only what is created here is removed afterwards.
   */
  const GUI_DIR = path.join(__dirname, '..', 'gui');
  const INDEX = path.join(GUI_DIR, 'index.html');
  let createdDir = false;
  let createdIndex = false;

  beforeAll(() => {
    createdDir = !fs.existsSync(GUI_DIR);
    createdIndex = !fs.existsSync(INDEX);
    if (createdIndex) {
      fs.mkdirSync(GUI_DIR, { recursive: true });
      fs.writeFileSync(INDEX, '<!doctype html><title>placeholder</title>');
    }
  });

  afterAll(() => {
    if (createdDir) {
      fs.rmSync(GUI_DIR, { recursive: true, force: true });
    } else if (createdIndex) {
      fs.rmSync(INDEX);
    }
  });

  test('/crux/ serves gui/index.html without any auth', async () => {
    const indexHtml = fs.readFileSync(INDEX, 'utf8');
    const res = await call({ path: '/crux/' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=UTF-8');
    expect(res.text).toBe(indexHtml);
  });

  test('/crux redirects to /crux/', async () => {
    const res = await call({ path: '/crux' });
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/crux/');
  });

  test('a missing file falls through to the certificate check', async () => {
    const res = await call({ path: '/crux/missing.js' });
    expect(res.status).toBe(401);
  });

  test('a missing file with a client certificate is a 404', async () => {
    const res = await call({ path: '/crux/missing.js', client: CLIENT });
    expect(res.status).toBe(404);
  });
});

describe('JSON body parsing', () => {
  useFreshApp();

  const FHIR_BASE = 'http://localhost:8081/clientregistry/fhir';
  const resource = { resourceType: 'Observation', status: 'final' };

  // The request mock answers a POST with the registered result plus id "1" only when the body matches.
  const postObservation = (contentType, body) => {
    requestMock.__setFhirResults(`${FHIR_BASE}/Observation`, resource, { matched: true });
    return call({
      method: 'POST',
      path: '/ocrux/fhir/Observation',
      headers: { ...bearer(validToken()), 'content-type': contentType },
      body,
    });
  };

  test.each([
    'application/json',
    'application/fhir+json',
    'application/json+fhir',
    'application/fhir+json; charset=utf-8',
  ])('%s bodies are parsed and forwarded', async (contentType) => {
    const res = await postObservation(contentType, JSON.stringify(resource));
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ matched: true, id: '1' });
  });

  // body-parser still sets req.body to {} when the type does not match, so an empty resource is forwarded.
  test('text/plain bodies are not parsed and an empty object is forwarded instead', async () => {
    const res = await postObservation('text/plain', JSON.stringify(resource));
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ id: '1' });
  });

  test('malformed JSON is a 400', async () => {
    const res = await postObservation('application/json', '{"resourceType":');
    expect(res.status).toBe(400);
  });

  test('bodies over 10Mb are rejected with 413', async () => {
    const big = JSON.stringify({ resourceType: 'Observation', note: 'x'.repeat(10 * 1024 * 1024) });
    const res = await postObservation('application/json', big);
    expect(res.status).toBe(413);
  });
});

describe('POST /ocrux/updateConfig', () => {
  // The route rewrites config/config_<NODE_ENV>.json, so it runs against a throwaway copy.
  const NODE_ENV = 'regressionupdateconfig';
  const configFile = path.join(__dirname, '..', 'config', `config_${NODE_ENV}.json`);
  const original = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'config_test.json'), 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify(original, null, 2));
  // The same require-cached object the route updates and mediator mode reloads from
  const appConfigFile = require(configFile);
  afterAll(() => fs.unlinkSync(configFile));
  useFreshApp(NODE_ENV);

  const post = (body, headers = bearer(validToken())) => call({
    method: 'POST',
    path: '/ocrux/updateConfig',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  test('requires a token', async () => {
    const res = await post([{ 'app:installed': true }], {});
    expect(res.status).toBe(401);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toEqual(original);
  });

  test('sets each ":" separated key in memory and in the config file', async () => {
    const res = await post([{ 'app:installed': true }, { 'auth:tokenDuration': 60 }]);
    expect(res.status).toBe(200);
    expect(res.text).toBe('');
    expect(appConfig.get('app:installed')).toBe(true);
    expect(appConfig.get('auth:tokenDuration')).toBe(60);
    const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    expect(written.app).toEqual({ ...original.app, installed: true });
    expect(written.auth).toEqual({ ...original.auth, tokenDuration: 60 });
    expect(fs.readFileSync(configFile, 'utf8')).toBe(JSON.stringify(written, null, 2));
    expect(appConfigFile.auth.tokenDuration).toBe(60);
  });

  test('a key whose section is not in the config file answers 500 and changes nothing', async () => {
    const before = fs.readFileSync(configFile, 'utf8');
    const running = appConfig.get('auth:tokenDuration');
    const res = await post([{ 'auth:tokenDuration': 9 }, { 'nosuch:key': 1 }]);
    expect(res.status).toBe(500);
    expect(appConfig.get('auth:tokenDuration')).toBe(running);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
  });

  test('a config file that cannot be written answers 500 and changes nothing, now or on a later save', async () => {
    const before = fs.readFileSync(configFile, 'utf8');
    const running = appConfig.get('auth:tokenDuration');
    fs.chmodSync(configFile, 0o444);
    let res;
    try {
      res = await post([{ 'auth:tokenDuration': 7 }]);
    } finally {
      fs.chmodSync(configFile, 0o644);
    }
    expect(res.status).toBe(500);
    expect(appConfig.get('auth:tokenDuration')).toBe(running);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
    expect(appConfigFile.auth.tokenDuration).toBe(JSON.parse(before).auth.tokenDuration);

    expect((await post([{ 'app:port': 4321 }])).status).toBe(200);
    const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    expect(written).toEqual({ ...JSON.parse(before), app: { ...JSON.parse(before).app, port: 4321 } });
  });
});
