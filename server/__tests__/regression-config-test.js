'use strict';
/**
 * Pins how lib/config.js (nconf) resolves values, so an nconf upgrade can be checked against it.
 * Store order is argv, env (separator "__"), config_<NODE_ENV>.json, then the decision rules file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_ARGV = [...process.argv];

function loadConfig({ env = {}, argv = [] } = {}) {
  process.env = { ...ORIGINAL_ENV, NODE_ENV: 'test', ...env };
  process.argv = [...ORIGINAL_ARGV, ...argv];
  let config;
  jest.isolateModules(() => {
    config = require('../lib/config');
  });
  return config;
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  process.argv = [...ORIGINAL_ARGV];
});

describe('config file selection', () => {
  test('NODE_ENV=test loads config_test.json and decisionRulesTest.json', () => {
    const config = loadConfig();
    expect(config.get('auth:secret')).toBe('3084e343-71bc-4247-86e4-ea210af89c28');
    expect(config.get('auth:tokenDuration')).toBe(5400);
    expect(config.get('mediator:register')).toBe(false);
    // Only decisionRulesTest.json documents nullHandling.
    expect(config.get('__comments:nullHandling')).toBeDefined();
    expect(Array.isArray(config.get('rules'))).toBe(true);
  });

  test('an unknown NODE_ENV loads no app config and falls back to decisionRules.json', () => {
    const config = loadConfig({ env: { NODE_ENV: 'regression-does-not-exist' } });
    expect(config.get('auth:secret')).toBeUndefined();
    expect(config.get('__comments:nullHandling')).toBeUndefined();
    expect(Array.isArray(config.get('rules'))).toBe(true);
  });
});

describe('environment variables', () => {
  test('override file values using "__" as the nesting separator', () => {
    const config = loadConfig({ env: { auth__secret: 'from-env' } });
    expect(config.get('auth:secret')).toBe('from-env');
  });

  test('are not parsed: numbers and booleans stay strings', () => {
    const config = loadConfig({ env: { app__port: '4000', mediator__register: 'false' } });
    expect(config.get('app:port')).toBe('4000');
    // A truthy string, so app.js treats MEDIATOR__REGISTER=false as "register as a mediator".
    expect(config.get('mediator:register')).toBe('false');
  });

  test('are case sensitive', () => {
    const config = loadConfig({ env: { AUTH__SECRET: 'upper' } });
    expect(config.get('auth:secret')).toBe('3084e343-71bc-4247-86e4-ea210af89c28');
  });

  test('getting a parent object merges env and file values', () => {
    const config = loadConfig({ env: { auth__secret: 'from-env' } });
    expect(config.get('auth')).toEqual({ secret: 'from-env', tokenDuration: 5400 });
  });

  test('cannot be overridden by config.set', () => {
    const config = loadConfig({ env: { auth__secret: 'from-env' } });
    config.set('auth:secret', 'from-set');
    expect(config.get('auth:secret')).toBe('from-env');
  });
});

describe('command line arguments', () => {
  test('take precedence over env and file, with ":" for nesting', () => {
    const config = loadConfig({
      env: { auth__secret: 'from-env' },
      argv: ['--auth:secret=from-argv'],
    });
    expect(config.get('auth:secret')).toBe('from-argv');
  });

  test('numeric values are parsed as numbers', () => {
    const config = loadConfig({ argv: ['--app:port=4567'] });
    expect(config.get('app:port')).toBe(4567);
  });
});

describe('config.get / config.set', () => {
  test('set of a nested key keeps sibling values', () => {
    const config = loadConfig();
    config.set('auth:secret', 'changed');
    expect(config.get('auth:secret')).toBe('changed');
    expect(config.get('auth:tokenDuration')).toBe(5400);
  });

  test('set creates intermediate objects', () => {
    const config = loadConfig();
    config.set('regression:a:b', 42);
    expect(config.get('regression:a')).toEqual({ b: 42 });
    expect(config.get('regression')).toEqual({ a: { b: 42 } });
  });

  test('set of an object value replaces it and is readable by nested key', () => {
    const config = loadConfig();
    config.set('mediator:api', { apiURL: 'https://openhim:8080', urn: 'urn:x' });
    expect(config.get('mediator:api:urn')).toBe('urn:x');
    expect(config.get('mediator:api:username')).toBeUndefined();
  });

  test('get of a missing key is undefined', () => {
    const config = loadConfig();
    expect(config.get('does:not:exist')).toBeUndefined();
  });

  test('get returns a copy, not a live reference into the store', () => {
    const config = loadConfig();
    const auth = config.get('auth');
    auth.secret = 'mutated';
    expect(config.get('auth:secret')).toBe('3084e343-71bc-4247-86e4-ea210af89c28');
  });
});

describe('config.file (used by app.js reloadConfig in mediator mode)', () => {
  let tmpDir;
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-config-'));
  });
  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('replaces the main config file store, dropping earlier set() values, but keeps decision rules', () => {
    const config = loadConfig();
    config.set('regression:setBeforeReload', true);
    const tmpFile = path.join(tmpDir, 'tmpConfig.json');
    fs.writeFileSync(tmpFile, JSON.stringify({ auth: { secret: 'reloaded' } }));
    config.file(tmpFile);
    expect(config.get('auth:secret')).toBe('reloaded');
    expect(config.get('auth:tokenDuration')).toBeUndefined();
    expect(config.get('fhirServer:baseURL')).toBeUndefined();
    expect(Array.isArray(config.get('rules'))).toBe(true);
    // set() writes to the replaced store, which is why app.js re-sets mediator:api:urn after each reload.
    expect(config.get('regression:setBeforeReload')).toBeUndefined();
  });
});
