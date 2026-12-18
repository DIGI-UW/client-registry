'use strict';
/**
 * Pins how lib/app.js uses lib/modules/openhim when mediator:register is set: which functions are
 * called, with which arguments, and what happens to the config afterwards. The module is mocked; only
 * our call contract matters here; lib/modules/openhim has its own tests.
 *
 * Mediator mode writes config/tmpConfig.json; it is removed afterwards unless it already existed.
 * Under jest `module.parent` is null, so requiring app.js also runs its own start(); loadApp absorbs that
 * call and clears the mocks. jest.config.js clearMocks also resets call counts before every test, so calls
 * made in beforeAll are recorded by the mock implementations instead.
 */
// Each loadApp requires the whole app in a fresh module registry, which can take over 10s.
jest.setTimeout(60000);
jest.mock('../lib/winston', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../lib/modules/cronjobs', () => ({}));
jest.mock('../lib/prerequisites', () => ({ init: jest.fn() }));
jest.mock('../lib/tools/cacheFHIR', () => ({ fhir2ES: jest.fn() }));
jest.mock('../lib/modules/openhim', () => ({
  registerMediator: jest.fn(),
  fetchConfig: jest.fn(),
  activateHeartbeat: jest.fn(),
}));

const fs = require('fs');
const http = require('http');
const path = require('path');
const EventEmitter = require('events');

const CONFIG_DIR = path.join(__dirname, '..', 'config');
const TMP_CONFIG = path.join(CONFIG_DIR, 'tmpConfig.json');
const TEST_CONFIG = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'config_test.json'), 'utf8'));
const MEDIATOR_CONFIG = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'mediator.json'), 'utf8'));
const CERT_DIR = path.join(__dirname, 'regressionCerts');
const ORIGINAL_ENV = { ...process.env };
const TMP_CONFIG_EXISTED = fs.existsSync(TMP_CONFIG);

const clone = obj => JSON.parse(JSON.stringify(obj));

/** Requires a fresh app.js and returns it with the mocks and config from the same module registry. */
function setEnv(vars) {
  Object.assign(process.env, { NODE_ENV: 'test' }, vars);
}

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

const httpsServers = [];

function loadApp(env) {
  setEnv(env);
  const realReadFileSync = fs.readFileSync;
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
    if (typeof file === 'string' && file.includes('serverCertificates/')) {
      return realReadFileSync(path.join(CERT_DIR, path.basename(file)));
    }
    return realReadFileSync(file, ...rest);
  });
  const loaded = {};
  const https = require('https');
  const realCreateServer = https.createServer;
  const createSpy = jest.spyOn(https, 'createServer').mockImplementation((...args) => {
    const srv = realCreateServer(...args);
    httpsServers.push(srv);
    return srv;
  });
  jest.isolateModules(() => {
    loaded.medUtils = require('../lib/modules/openhim');
    loaded.prerequisites = require('../lib/prerequisites');
    loaded.cacheFHIR = require('../lib/tools/cacheFHIR');
    loaded.app = require('../lib/app');
    loaded.config = require('../lib/config');
  });
  spy.mockRestore();
  createSpy.mockRestore();
  for (const fn of Object.values(loaded.medUtils)) {
    fn.mockClear();
  }
  loaded.prerequisites.init.mockClear();
  return loaded;
}

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    }).on('error', reject);
  });
}

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('condition not met');
}

afterEach(restoreEnv);

afterAll(async () => {
  await Promise.all(httpsServers.map(srv => new Promise(resolve => srv.close(() => resolve()))));
  if (!TMP_CONFIG_EXISTED && fs.existsSync(TMP_CONFIG)) {
    fs.unlinkSync(TMP_CONFIG);
  }
});

describe('successful registration', () => {
  const FETCHED = {
    app: { port: 0 },
    fhirServer: { baseURL: 'http://fhir.example/fhir', username: 'u', password: 'p' },
  };
  let loaded;
  let server;
  let heartbeat;
  const calls = { register: [], fetch: [], heartbeat: [], init: [], fhir2ES: [] };

  beforeAll(async () => {
    loaded = loadApp({ mediator__register: 'true' });
    const { medUtils } = loaded;
    heartbeat = new EventEmitter();
    medUtils.registerMediator.mockImplementation((api, conf, cb) => {
      calls.register.push(clone([api, conf]));
      cb(null);
    });
    medUtils.fetchConfig.mockImplementation((api, cb) => {
      calls.fetch.push(clone(api));
      cb(null, clone(FETCHED));
    });
    medUtils.activateHeartbeat.mockImplementation((api) => {
      calls.heartbeat.push(clone(api));
      return heartbeat;
    });
    loaded.prerequisites.init.mockImplementation((cb) => {
      calls.init.push(true);
      cb(null);
    });
    loaded.cacheFHIR.fhir2ES.mockImplementation(opts => calls.fhir2ES.push(clone(opts)));
    server = await new Promise(resolve => loaded.app.start(resolve));
  });

  afterAll(done => { server.close(() => done()); });

  test('TLS verification is disabled process wide at require time', () => {
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe('0');
  });

  test('registerMediator gets the mediator:api config and config/mediator.json', () => {
    expect(calls.register).toEqual([[TEST_CONFIG.mediator.api, MEDIATOR_CONFIG]]);
  });

  test('fetchConfig and activateHeartbeat get mediator:api with the urn filled in', () => {
    const expected = { ...TEST_CONFIG.mediator.api, urn: MEDIATOR_CONFIG.urn };
    expect(calls.fetch).toEqual([expected]);
    expect(calls.heartbeat).toEqual([expected]);
  });

  test('fetched config is shallow merged over config_<env>.json into tmpConfig.json and loaded', () => {
    const written = JSON.parse(fs.readFileSync(TMP_CONFIG, 'utf8'));
    expect(written).toEqual({ ...TEST_CONFIG, ...FETCHED });
    expect(loaded.config.get('fhirServer:baseURL')).toBe('http://fhir.example/fhir');
    expect(loaded.config.get('app:installed')).toBeUndefined();
    expect(loaded.config.get('auth:secret')).toBe(TEST_CONFIG.auth.secret);
    expect(loaded.config.get('mediator:api:urn')).toBe(MEDIATOR_CONFIG.urn);
  });

  test('prerequisites run, then the ES sync starts from the time recorded on the index', () => {
    expect(calls.init).toHaveLength(1);
    expect(calls.fhir2ES).toEqual([{}]);
  });

  test('serves plain HTTP with no client certificate check outside /ocrux', async () => {
    expect(server).toBeInstanceOf(http.Server);
    const res = await get(server.address().port, '/config/getURI');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual(TEST_CONFIG.systems);
  });

  test('still requires a JWT on /ocrux paths', async () => {
    const res = await get(server.address().port, '/ocrux/config/getURI');
    expect(res.status).toBe(401);
  });

  test('a heartbeat "config" event merges onto the previous config and reruns prerequisites', async () => {
    heartbeat.emit('config', { fhirServer: { baseURL: 'http://updated.example/fhir' } });
    await waitFor(() => calls.init.length === 2);
    const written = JSON.parse(fs.readFileSync(TMP_CONFIG, 'utf8'));
    expect(written).toEqual({ ...TEST_CONFIG, ...FETCHED, fhirServer: { baseURL: 'http://updated.example/fhir' } });
    expect(loaded.config.get('fhirServer:baseURL')).toBe('http://updated.example/fhir');
    expect(loaded.config.get('fhirServer:username')).toBeUndefined();
    await waitFor(() => loaded.config.get('mediator:api:urn') === MEDIATOR_CONFIG.urn);
    expect(calls.fhir2ES).toHaveLength(2);
  });
});

describe('registration failures', () => {
  let exitSpy;
  beforeEach(() => {
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
  });
  afterEach(() => exitSpy.mockRestore());

  test('a registerMediator error exits with 1 before fetching config', () => {
    const { app, medUtils } = loadApp({ mediator__register: 'true' });
    medUtils.registerMediator.mockImplementation((api, conf, cb) => {
      expect(() => cb(new Error('openhim down'))).toThrow('process.exit');
    });
    app.start(() => {});
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(medUtils.fetchConfig).not.toHaveBeenCalled();
  });

  test('a fetchConfig error exits with 1', () => {
    const { app, medUtils } = loadApp({ mediator__register: 'true' });
    medUtils.registerMediator.mockImplementation((api, conf, cb) => cb(null));
    medUtils.fetchConfig.mockImplementation((api, cb) => {
      expect(() => cb(new Error('no config'))).toThrow('process.exit');
    });
    app.start(() => {});
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(medUtils.activateHeartbeat).not.toHaveBeenCalled();
  });

  // A non-zero code is what lets a restart policy such as systemd's on-failure start the service again
  test('a failed prerequisites init in standalone mode exits with 1', async () => {
    const { app, prerequisites } = loadApp({ app__port: '0' });
    prerequisites.init.mockImplementation(cb => expect(() => cb(true)).toThrow('process.exit'));
    const server = await new Promise(resolve => app.start(resolve));
    try {
      await waitFor(() => exitSpy.mock.calls.length > 0);
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('a failed prerequisites init in mediator mode exits with 1, at start and on a config event', async () => {
    const { app, medUtils, prerequisites } = loadApp({ mediator__register: 'true' });
    const heartbeat = new EventEmitter();
    medUtils.registerMediator.mockImplementation((api, conf, cb) => cb(null));
    medUtils.fetchConfig.mockImplementation((api, cb) => cb(null, { app: { port: 0 } }));
    medUtils.activateHeartbeat.mockImplementation(() => heartbeat);
    prerequisites.init.mockImplementation(cb => expect(() => cb(true)).toThrow('process.exit'));
    const server = await new Promise(resolve => app.start(resolve));
    try {
      await waitFor(() => exitSpy.mock.calls.length === 1);
      heartbeat.emit('config', { app: { port: 0 } });
      await waitFor(() => exitSpy.mock.calls.length === 2);
      expect(exitSpy.mock.calls).toEqual([[1], [1]]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('mediator:register from the environment', () => {
  // Env values are not parsed, so the string "false" is truthy and still registers.
  test('mediator__register=false still registers as a mediator', () => {
    const { app, medUtils } = loadApp({ mediator__register: 'false' });
    medUtils.registerMediator.mockImplementation(() => {});
    app.start(() => {});
    expect(medUtils.registerMediator).toHaveBeenCalledTimes(1);
  });

  test('without the env var config_test.json (register: false) runs standalone', async () => {
    const { app, medUtils } = loadApp({ app__port: '0' });
    const server = await new Promise(resolve => app.start(resolve));
    try {
      expect(medUtils.registerMediator).not.toHaveBeenCalled();
      expect(server).toBeInstanceOf(require('https').Server);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
