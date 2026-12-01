// Pins openhim-mediator-utils, as OpenCR uses it, against a fake OpenHIM core API that, like openhim-core's
// default config, only accepts token authentication.
jest.unmock('axios');
jest.unmock('request');

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const openhim = require('openhim-mediator-utils');

const USER = 'root@openhim.org';
const PASSWORD = 'openhim-password';
const SALT = 'salt-123';
const sha512 = s => crypto.createHash('sha512').update(s).digest('hex');

/** Fake OpenHIM; set `reply(req)` to script a `{ status, body }` response for authenticated calls. */
function fakeOpenHIM(tls) {
  const srv = { requests: [], reply: () => ({ status: 201 }) };
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const rec = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      srv.requests.push(rec);
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url.startsWith('/authenticate/')) {
        return req.url === `/authenticate/${encodeURIComponent(USER)}` || req.url === `/authenticate/${USER}`
          ? send(200, { salt: SALT, ts: new Date() })
          : send(404);
      }
      const h = req.headers;
      rec.authenticated = h['auth-username'] === USER && h['auth-salt'] === SALT
        && h['auth-token'] === sha512(sha512(SALT + PASSWORD) + SALT + h['auth-ts']);
      if (!rec.authenticated) {
        return send(401);
      }
      const { status = 200, body } = srv.reply(rec) || {};
      send(status, body);
    });
  };
  srv.server = tls
    ? https.createServer({
      key: fs.readFileSync(path.join(__dirname, 'regressionCerts/server_key.pem')),
      cert: fs.readFileSync(path.join(__dirname, 'regressionCerts/server_cert.pem')),
    }, handler)
    : http.createServer(handler);
  srv.start = () => new Promise(r => srv.server.listen(0, '127.0.0.1', () => {
    srv.base = `${tls ? 'https' : 'http'}://127.0.0.1:${srv.server.address().port}`;
    r();
  }));
  srv.stop = () => new Promise(r => { srv.server.closeAllConnections(); srv.server.close(r); });
  return srv;
}

const srv = fakeOpenHIM(false);
const options = (extra = {}) => ({ username: USER, password: PASSWORD, apiURL: srv.base, urn: 'urn:mediator:opencr', ...extra });
const register = (opts, mediatorConfig) => new Promise(r => openhim.registerMediator(opts, mediatorConfig, r));
const fetchConfig = opts => new Promise(r => openhim.fetchConfig(opts, (...args) => r(args)));

beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.reply = () => ({ status: 201 });
});

describe('registerMediator', () => {
  test('gets the salt, then POSTs the mediator config with token auth headers', async () => {
    const mediatorConfig = { urn: 'urn:mediator:opencr', name: 'OpenCR' };
    expect(await register(options(), mediatorConfig)).toBeUndefined();
    expect(srv.requests.map(r => `${r.method} ${r.url}`)).toEqual([`GET /authenticate/${USER}`, 'POST /mediators']);
    const post = srv.requests[1];
    expect(post.authenticated).toBe(true);
    expect(post.headers.authorization).toBeUndefined();
    expect(post.headers['content-type']).toMatch(/^application\/json/);
    expect(post.body).toEqual(mediatorConfig);
  });

  test('a non-201 response is an error', async () => {
    srv.reply = () => ({ status: 400, body: { error: 'bad' } });
    const err = await register(options(), {});
    expect(err.message).toBe('Recieved a non-201 response code, the response body was: [object Object]');
  });

  test('a wrong password is rejected by OpenHIM and reported as an error', async () => {
    const err = await register(options({ password: 'wrong' }), {});
    expect(err.message).toBe('Recieved a non-201 response code, the response body was: undefined');
    expect(srv.requests[1].authenticated).toBe(false);
  });

  test('an unknown user is an error and nothing is posted', async () => {
    const err = await register(options({ username: 'nobody' }), {});
    expect(err.message).toBe('User nobody not found when authenticating with core API');
    expect(srv.requests).toHaveLength(1);
  });

  test('a connection failure is an error', async () => {
    const closed = fakeOpenHIM(false);
    await closed.start();
    await closed.stop();
    const err = await register(options({ apiURL: closed.base }), {});
    expect(err.code).toBe('ECONNREFUSED');
  });
});

describe('fetchConfig', () => {
  test('sends a heartbeat asking for config and returns it', async () => {
    srv.reply = () => ({ status: 200, body: { matching: { tool: 'elasticsearch' } } });
    const [err, config] = await fetchConfig(options());
    expect(err).toBeNull();
    expect(config).toEqual({ matching: { tool: 'elasticsearch' } });
    const beat = srv.requests[1];
    expect(`${beat.method} ${beat.url}`).toBe('POST /mediators/urn:mediator:opencr/heartbeat');
    expect(beat.authenticated).toBe(true);
    expect(beat.body).toEqual({ uptime: expect.any(Number), config: true });
  });

  test('an OK reply means there is no config', async () => {
    srv.reply = () => ({ status: 200, body: 'OK' });
    expect(await fetchConfig(options())).toEqual([null, {}]);
  });

  test('a non-200 heartbeat is an error', async () => {
    srv.reply = () => ({ status: 404 });
    const [err] = await fetchConfig(options());
    expect(err.message).toBe('Heartbeat unsuccessful, recieved status code of 404');
  });
});

describe('activateHeartbeat', () => {
  // 0.2.3 only exports the misspelled name
  afterEach(() => openhim.deactivateHearbeat());

  test('sends authenticated heartbeats on the interval and emits a changed config', async () => {
    srv.reply = () => ({ status: 200, body: srv.requests.filter(r => r.url.endsWith('/heartbeat')).length > 1 ? { changed: true } : 'OK' });
    const emitter = openhim.activateHeartbeat(options(), 20);
    const config = await new Promise(r => emitter.once('config', r));
    expect(config).toEqual({ changed: true });
    const beats = srv.requests.filter(r => r.url.endsWith('/heartbeat'));
    expect(beats.every(b => b.authenticated)).toBe(true);
    expect(beats[0].body).toEqual({ uptime: expect.any(Number) });
  });

  test('a failed heartbeat is emitted as an error', async () => {
    srv.reply = () => ({ status: 500 });
    const emitter = openhim.activateHeartbeat(options(), 20);
    const err = await new Promise(r => emitter.once('error', r));
    expect(err.message).toBe('Heartbeat unsuccessful, recieved status code of 500');
  });
});

describe('trustSelfSigned', () => {
  const tlsSrv = fakeOpenHIM(true);
  beforeAll(() => tlsSrv.start());
  afterAll(() => tlsSrv.stop());

  test('accepts a self-signed OpenHIM certificate when set', async () => {
    expect(await register(options({ apiURL: tlsSrv.base, trustSelfSigned: true }), {})).toBeUndefined();
  });

  test('rejects a self-signed OpenHIM certificate otherwise', async () => {
    const err = await register(options({ apiURL: tlsSrv.base, trustSelfSigned: false }), {});
    expect(err.code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY|CERT/);
  });
});
