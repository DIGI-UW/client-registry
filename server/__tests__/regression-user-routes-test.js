'use strict';
/**
 * Pins lib/routes/user.js against a real in-process FHIR stub, so the exact outgoing requests (method,
 * URL, auth, headers, body) and the handling of FHIR responses survive replacing `request` with axios.
 */
jest.mock('../lib/winston', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.unmock('axios');
jest.unmock('request');

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../lib/config');
const userRouter = require('../lib/routes/user');

const SECRET = config.get('auth:secret');
const BASIC_AUTH = `Basic ${Buffer.from('hapi:hapi').toString('base64')}`;
const USER_EXT_URL = 'http://openclientregistry.org/fhir/StructureDefinition/OCRUserDetails';

const hashPassword = (password, salt) => crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');

let fhirServer;
let fhirPort;
let fhirRequests;
let fhirHandler;
let appServer;
let appPort;
let originalBaseURL;

beforeAll(async () => {
  fhirServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const recorded = { method: req.method, url: req.url, headers: req.headers, raw };
      try {
        recorded.body = raw ? JSON.parse(raw) : undefined;
      } catch {
        recorded.body = undefined;
      }
      fhirRequests.push(recorded);
      const { status = 200, body = {}, contentType = 'application/fhir+json' } = fhirHandler(recorded) || {};
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise(resolve => fhirServer.listen(0, '127.0.0.1', resolve));
  fhirPort = fhirServer.address().port;
  originalBaseURL = config.get('fhirServer:baseURL');
  config.set('fhirServer:baseURL', `http://127.0.0.1:${fhirPort}/fhir`);

  const app = express();
  app.use('/user', userRouter);
  appServer = app.listen(0, '127.0.0.1');
  await new Promise(resolve => appServer.on('listening', resolve));
  appPort = appServer.address().port;
});

afterAll(async () => {
  config.set('fhirServer:baseURL', originalBaseURL);
  await new Promise(resolve => fhirServer.close(resolve));
  await new Promise(resolve => appServer.close(resolve));
});

beforeEach(() => {
  fhirRequests = [];
  fhirHandler = () => ({ body: {} });
});

function call(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: appPort, method, path, headers, agent: false }, (res) => {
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

const urlencoded = fields => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

function multipart(fields) {
  const boundary = '----regressionBoundary';
  let body = '';
  for (const [name, value] of Object.entries(fields)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body };
}

function personBundle({ id = 'p1', password = 'secret', salt = 'abc123', role = 'admin', status } = {}) {
  const details = [
    { url: 'username', valueString: 'jdoe' },
    { url: 'role', valueString: role },
    { url: 'password', valueString: hashPassword(password, salt) },
    { url: 'salt', valueString: salt },
  ];
  if (status) {
    details.push({ url: 'status', valueString: status });
  }
  return {
    resourceType: 'Bundle',
    total: 1,
    entry: [{
      resource: {
        resourceType: 'Person',
        id,
        name: [{ given: ['John', 'Q'], family: 'Doe' }],
        extension: [{ url: USER_EXT_URL, extension: details }],
      },
    }],
  };
}

describe('POST /user/authenticate', () => {
  test('looks the user up with an exact username search, basic auth and no-cache', async () => {
    fhirHandler = () => ({ body: { resourceType: 'Bundle', total: 0 } });
    await call('POST', '/user/authenticate?username=j%20doe%2Bx%40y&password=pw');
    expect(fhirRequests).toHaveLength(1);
    const req = fhirRequests[0];
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/fhir/Person?username%3Aexact=j+doe%2Bx%40y');
    expect(req.headers.authorization).toBe(BASIC_AUTH);
    expect(req.headers['cache-control']).toBe('no-cache');
    expect(req.raw).toBe('');
  });

  test('unknown user is a 200 with null token', async () => {
    fhirHandler = () => ({ body: { resourceType: 'Bundle', total: 0 } });
    const res = await call('POST', '/user/authenticate?username=nobody&password=pw');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ token: null, role: null, userID: null });
  });

  // SECURITY: credentials travel in the query string, so they end up in access logs.
  test('correct password returns an HS256 JWT with id, iat and exp = iat + tokenDuration', async () => {
    fhirHandler = () => ({ body: personBundle({ role: 'clerk' }) });
    const res = await call('POST', '/user/authenticate?username=jdoe&password=secret');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ token: expect.any(String), userID: 'p1', username: 'jdoe', role: 'clerk' });
    const decoded = jwt.verify(res.json.token, SECRET, { complete: true });
    expect(decoded.header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(Object.keys(decoded.payload).sort()).toEqual(['exp', 'iat', 'id']);
    expect(decoded.payload.id).toBe('p1');
    expect(decoded.payload.exp - decoded.payload.iat).toBe(5400);
  });

  test('wrong password is a 400 with an empty object', async () => {
    fhirHandler = () => ({ body: personBundle() });
    const res = await call('POST', '/user/authenticate?username=jdoe&password=wrong');
    expect(res.status).toBe(400);
    expect(res.json).toEqual({});
  });

  test('inactive user is a 401 with an empty object, before the password is checked', async () => {
    fhirHandler = () => ({ body: personBundle({ status: 'inactive' }) });
    const res = await call('POST', '/user/authenticate?username=jdoe&password=wrong');
    expect(res.status).toBe(401);
    expect(res.json).toEqual({});
  });

  test('user without an OCRUserDetails extension is a 400', async () => {
    const bundle = personBundle();
    bundle.entry[0].resource.extension = [];
    fhirHandler = () => ({ body: bundle });
    const res = await call('POST', '/user/authenticate?username=jdoe&password=secret');
    expect(res.status).toBe(400);
    expect(res.json).toEqual({});
  });

  test('non JSON from FHIR is a 401 echoing the body as a JSON string', async () => {
    fhirHandler = () => ({ status: 502, body: '<html>bad gateway</html>', contentType: 'text/html' });
    const res = await call('POST', '/user/authenticate?username=jdoe&password=secret');
    expect(res.status).toBe(401);
    expect(res.json).toBe('<html>bad gateway</html>');
  });

  test('a JSON error status from FHIR is handled like a normal response body', async () => {
    fhirHandler = () => ({ status: 500, body: { resourceType: 'Bundle', total: 0 } });
    const res = await call('POST', '/user/authenticate?username=nobody&password=pw');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ token: null, role: null, userID: null });
  });

  test('an unreachable FHIR server is a 401 with an empty body', async () => {
    config.set('fhirServer:baseURL', 'http://127.0.0.1:1/fhir');
    try {
      const res = await call('POST', '/user/authenticate?username=jdoe&password=secret');
      expect(res.status).toBe(401);
      expect(res.text).toBe('');
    } finally {
      config.set('fhirServer:baseURL', `http://127.0.0.1:${fhirPort}/fhir`);
    }
  });
});

describe('POST /user/addUser', () => {
  const fields = {
    userName: 'newbie', password: 'p@ss', firstName: 'New', otherName: 'Middle', surname: 'User', role: 'clerk',
  };

  test.each([
    ['multipart/form-data', multipart],
    ['application/x-www-form-urlencoded', urlencoded],
  ])('creates a Person with a pbkdf2 hashed password (%s)', async (_, encode) => {
    fhirHandler = (req) => {
      if (req.method === 'GET') {
        return { body: { resourceType: 'Bundle', total: 0 } };
      }
      return { status: 201, body: { resourceType: 'Person', id: 'created-1' } };
    };
    const res = await call('POST', '/user/addUser', encode(fields));
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ resourceType: 'Person', id: 'created-1' });

    expect(fhirRequests).toHaveLength(2);
    const [lookup, create] = fhirRequests;
    expect(lookup.method).toBe('GET');
    expect(lookup.url).toBe('/fhir/Person?username%3Aexact=newbie');
    expect(lookup.headers.authorization).toBe(BASIC_AUTH);

    expect(create.method).toBe('POST');
    expect(create.url).toBe('/fhir/Person');
    expect(create.headers.authorization).toBe(BASIC_AUTH);
    expect(create.headers['content-type']).toBe('application/json');
    const ext = create.body.extension[0];
    const detail = name => ext.extension.find(e => e.url === name).valueString;
    expect(create.body).toEqual({
      resourceType: 'Person',
      // The client supplied id is sent on a create; HAPI ignores it on POST.
      id: 'user',
      name: [{ given: ['New', 'Middle'], family: 'User' }],
      extension: [{
        url: USER_EXT_URL,
        extension: [
          { url: 'username', valueString: 'newbie' },
          { url: 'role', valueString: 'clerk' },
          { url: 'password', valueString: expect.stringMatching(/^[0-9a-f]{128}$/) },
          { url: 'salt', valueString: expect.stringMatching(/^[0-9a-f]{32}$/) },
          { url: 'created', valueString: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) },
        ],
      }],
    });
    expect(detail('password')).toBe(hashPassword('p@ss', detail('salt')));
  });

  test('without otherName only the first name is in given', async () => {
    fhirHandler = req => (req.method === 'GET' ? { body: { total: 0 } } : { status: 201, body: {} });
    const rest = { ...fields };
    delete rest.otherName;
    await call('POST', '/user/addUser', urlencoded(rest));
    expect(fhirRequests[1].body.name).toEqual([{ given: ['New'], family: 'User' }]);
  });

  test('existing username is a 400 and nothing is created', async () => {
    fhirHandler = () => ({ body: { resourceType: 'Bundle', total: 1 } });
    const res = await call('POST', '/user/addUser', urlencoded(fields));
    expect(res.status).toBe(400);
    expect(res.text).toBe('');
    expect(fhirRequests).toHaveLength(1);
  });

  test('non JSON from the username lookup is a 401 with the body and nothing is created', async () => {
    fhirHandler = () => ({ status: 503, body: 'down', contentType: 'text/plain' });
    const res = await call('POST', '/user/addUser', urlencoded(fields));
    expect(res.status).toBe(401);
    expect(res.json).toBe('down');
    expect(fhirRequests).toHaveLength(1);
  });

  test('a FHIR error on create is still reported as 201 with the FHIR body', async () => {
    const outcome = { resourceType: 'OperationOutcome', issue: [{ severity: 'error' }] };
    fhirHandler = req => (req.method === 'GET' ? { body: { total: 0 } } : { status: 422, body: outcome });
    const res = await call('POST', '/user/addUser', urlencoded(fields));
    expect(res.status).toBe(201);
    expect(res.json).toEqual(outcome);
  });
});

describe('POST /user/editUser', () => {
  test('updates name, role and status in place and PUTs the Person back', async () => {
    const person = personBundle({ id: 'p9' }).entry[0].resource;
    fhirHandler = req => (req.method === 'GET' ? { body: person } : { body: { ok: true } });
    const res = await call('POST', '/user/editUser', urlencoded({
      id: 'p9', firstName: 'Jane', surname: 'Roe', role: 'clerk', status: 'inactive',
    }));
    expect(res.status).toBe(200);
    expect(res.text).toBe('User Changed');

    const [get, put] = fhirRequests;
    expect(get.method).toBe('GET');
    expect(get.url).toBe('/fhir/Person/p9');
    expect(get.headers.authorization).toBe(BASIC_AUTH);
    expect(put.method).toBe('PUT');
    expect(put.url).toBe('/fhir/Person/p9');
    expect(put.headers.authorization).toBe(BASIC_AUTH);
    expect(put.headers['content-type']).toBe('application/json');
    expect(put.body.name).toEqual([{ given: ['Jane'], family: 'Roe' }]);
    expect(put.body.extension[0].extension).toEqual([
      { url: 'username', valueString: 'jdoe' },
      { url: 'role', valueString: 'clerk' },
      { url: 'password', valueString: person.extension[0].extension[2].valueString },
      { url: 'salt', valueString: 'abc123' },
      { url: 'status', valueString: 'inactive' },
    ]);
  });

  test('a FHIR error on PUT is still reported as success', async () => {
    const person = personBundle({ id: 'p9' }).entry[0].resource;
    fhirHandler = req => (req.method === 'GET' ? { body: person } : { status: 500, body: {} });
    const res = await call('POST', '/user/editUser', urlencoded({ id: 'p9', role: 'admin', status: 'active' }));
    expect(res.status).toBe(200);
    expect(res.text).toBe('User Changed');
  });
});

describe('GET /user/getUsers', () => {
  test('lists Person resources with _count=50 and maps them to users', async () => {
    const withStatus = personBundle({ id: 'a', role: 'clerk', status: 'inactive' }).entry[0];
    const minimal = {
      resource: {
        resourceType: 'Person',
        id: 'b',
        extension: [{ url: USER_EXT_URL, extension: [{ url: 'username', valueString: 'bob' }] }],
      },
    };
    fhirHandler = () => ({ body: { resourceType: 'Bundle', entry: [withStatus, minimal] } });
    const res = await call('GET', '/user/getUsers');
    expect(fhirRequests[0].method).toBe('GET');
    expect(fhirRequests[0].url).toBe('/fhir/Person?_count=50');
    expect(fhirRequests[0].headers.authorization).toBe(BASIC_AUTH);
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { firstName: 'John', otherName: 'Q', surname: 'Doe', userName: 'jdoe', role: 'clerk', status: 'inactive', id: 'a' },
      // Missing role and status default to admin and active.
      { userName: 'bob', role: 'admin', status: 'active', id: 'b' },
    ]);
  });

  test('an unreachable FHIR server is a 500', async () => {
    config.set('fhirServer:baseURL', 'http://127.0.0.1:1/fhir');
    try {
      const res = await call('GET', '/user/getUsers');
      expect(res.status).toBe(500);
    } finally {
      config.set('fhirServer:baseURL', `http://127.0.0.1:${fhirPort}/fhir`);
    }
  });
});

describe('POST /user/changepassword', () => {
  test('re-hashes the new password with a new salt and PUTs the Person', async () => {
    const bundle = personBundle({ id: 'p5', password: 'old' });
    fhirHandler = req => (req.method === 'GET' ? { body: bundle } : { body: {} });
    const res = await call('POST', '/user/changepassword', urlencoded({ username: 'jdoe', password: 'old', newpassword: 'new' }));
    expect(res.status).toBe(200);
    expect(res.text).toBe('Password Changed');

    const [get, put] = fhirRequests;
    expect(get.method).toBe('GET');
    expect(get.url).toBe('/fhir/Person?username%3Aexact=jdoe');
    expect(get.headers['cache-control']).toBe('no-cache');
    expect(get.headers.authorization).toBe(BASIC_AUTH);
    expect(put.method).toBe('PUT');
    expect(put.url).toBe('/fhir/Person/p5');
    expect(put.headers['content-type']).toBe('application/json');
    const details = put.body.extension[0].extension;
    const salt = details.find(e => e.url === 'salt').valueString;
    expect(salt).not.toBe('abc123');
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(details.find(e => e.url === 'password').valueString).toBe(hashPassword('new', salt));
  });

  test('wrong current password is a 400 with a JSON string', async () => {
    fhirHandler = () => ({ body: personBundle({ password: 'old' }) });
    const res = await call('POST', '/user/changepassword', urlencoded({ username: 'jdoe', password: 'bad', newpassword: 'new' }));
    expect(res.status).toBe(400);
    expect(res.json).toBe('Password mismatch');
    expect(fhirRequests).toHaveLength(1);
  });

  test('unknown user is a 400 with a text message', async () => {
    fhirHandler = () => ({ body: { resourceType: 'Bundle', total: 0 } });
    const res = await call('POST', '/user/changepassword', urlencoded({ username: 'ghost', password: 'x', newpassword: 'y' }));
    expect(res.status).toBe(400);
    expect(res.text).toBe('Cant find user ghost');
  });

  test('non JSON from FHIR is a 500', async () => {
    fhirHandler = () => ({ status: 503, body: 'down', contentType: 'text/plain' });
    const res = await call('POST', '/user/changepassword', urlencoded({ username: 'jdoe', password: 'x', newpassword: 'y' }));
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ info: 'Internal Error Occured' });
  });
});
