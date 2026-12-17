'use strict';
/**
 * Pins how lib/routes/fhir.js turns incoming paths and query strings (parsed by express/qs) into FHIR
 * server requests, using a real in-process FHIR stub so the outgoing URLs are observed exactly.
 */
jest.unmock('axios');
jest.mock('../lib/winston', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const http = require('http');
const express = require('express');
const config = require('../lib/config');
const fhirRouter = require('../lib/routes/fhir');
const logger = require('../lib/winston');

const BASIC_AUTH = `Basic ${Buffer.from('hapi:hapi').toString('base64')}`;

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
      fhirRequests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      const { status = 200, body = { resourceType: 'Bundle', total: 0 }, hangUp, delayMs = 0 } = fhirHandler(req) || {};
      if (hangUp) {
        req.socket.destroy();
        return;
      }
      setTimeout(() => {
        res.writeHead(status, { 'Content-Type': 'application/fhir+json' });
        res.end(JSON.stringify(body));
      }, delayMs);
    });
  });
  await new Promise(resolve => fhirServer.listen(0, '127.0.0.1', resolve));
  fhirPort = fhirServer.address().port;
  originalBaseURL = config.get('fhirServer:baseURL');
  config.set('fhirServer:baseURL', `http://127.0.0.1:${fhirPort}/fhir`);

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.headers['x-test-peer-certificate']) {
      req.socket.getPeerCertificate = () => JSON.parse(req.headers['x-test-peer-certificate']);
    }
    next();
  });
  app.use('/fhir', fhirRouter);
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
  fhirHandler = () => undefined;
});

function get(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: appPort, path: urlPath, agent: false, headers }, (res) => {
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
        resolve({ status: res.statusCode, text, json });
      });
    }).on('error', reject);
  });
}

describe('GET /fhir/:resource?/:id? forwarding', () => {
  test.each([
    ['/fhir/Patient', '/fhir/Patient'],
    ['/fhir/Patient/123', '/fhir/Patient/123'],
    ['/fhir/', '/fhir'],
    ['/fhir/Patient?identifier=a&identifier=b', '/fhir/Patient?identifier=a&identifier=b'],
    ['/fhir/Patient?identifier[]=a&identifier[]=b', '/fhir/Patient?identifier=a&identifier=b'],
    ['/fhir/Patient?identifier=sys%7Cval', '/fhir/Patient?identifier=sys%7Cval'],
    ['/fhir/Patient?identifier=sys|val', '/fhir/Patient?identifier=sys%7Cval'],
    ['/fhir/Patient?name=a+b', '/fhir/Patient?name=a+b'],
    ['/fhir/Patient?name=a%20b', '/fhir/Patient?name=a+b'],
    ['/fhir/Patient?birthdate=ge2000-01-01&_count=5', '/fhir/Patient?birthdate=ge2000-01-01&_count=5'],
    ['/fhir/Patient?given:exact=Jo,Ann', '/fhir/Patient?given%3Aexact=Jo%2CAnn'],
    ['/fhir/Patient?flag', '/fhir/Patient?flag='],
    // Bracketed keys become objects in qs and are forwarded as "[object Object]" (existing bug).
    ['/fhir/Patient?name[given]=x', '/fhir/Patient?name=%5Bobject+Object%5D'],
    ['/fhir/Patient?a.b=c', '/fhir/Patient?a.b=c'],
  ])('%s is requested from FHIR as %s', async (incoming, outgoing) => {
    const res = await get(incoming);
    expect(res.status).toBe(200);
    expect(fhirRequests).toHaveLength(1);
    expect(fhirRequests[0].method).toBe('GET');
    expect(fhirRequests[0].url).toBe(outgoing);
    expect(fhirRequests[0].headers.authorization).toBe(BASIC_AUTH);
    expect(fhirRequests[0].headers['cache-control']).toBe('no-cache');
  });

  test('more than two path segments do not match any route', async () => {
    const res = await get('/fhir/Patient/123/_history');
    expect(res.status).toBe(404);
    expect(fhirRequests).toHaveLength(0);
  });

  test('FHIR status codes are passed through', async () => {
    fhirHandler = () => ({ status: 404, body: { resourceType: 'OperationOutcome' } });
    const res = await get('/fhir/Patient/missing');
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ resourceType: 'OperationOutcome' });
  });

  test('Bundle link URLs are rewritten to be relative to /fhir', async () => {
    fhirHandler = () => ({
      body: {
        resourceType: 'Bundle',
        link: [
          { relation: 'self', url: `http://127.0.0.1:${fhirPort}/fhir/Patient?_count=1` },
          { relation: 'previous', url: `http://127.0.0.1:${fhirPort}/fhir?_getpages=abc` },
          { relation: 'other' },
        ],
      },
    });
    const res = await get('/fhir/Patient?_count=1');
    expect(res.json.link).toEqual([
      { relation: 'self', url: '/fhir/Patient?_count=1' },
      { relation: 'previous', url: '/fhir?_getpages=abc' },
      { relation: 'other' },
    ]);
  });
});

describe('paging', () => {
  test('a "next" link is followed and the last page is returned', async () => {
    fhirHandler = req => (req.url.includes('_getpages')
      ? { body: { resourceType: 'Bundle', entry: [{ resource: { id: 'p2' } }] } }
      : { body: { resourceType: 'Bundle', link: [{ relation: 'next', url: `http://127.0.0.1:${fhirPort}/fhir?_getpages=abc` }] } });
    const res = await get('/fhir/Patient');
    expect(fhirRequests.map(r => r.url)).toEqual(['/fhir/Patient', '/fhir?_getpages=abc']);
    expect(res.json.entry).toEqual([{ resource: { id: 'p2' } }]);
  });
});

describe('escaped $ operation routes', () => {
  test('ValueSet/:id/$expand goes through axios with the query as params', async () => {
    fhirHandler = () => ({ body: { resourceType: 'ValueSet', id: 'vs1' } });
    const res = await get('/fhir/ValueSet/vs1/$expand?filter=abc&count=10');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ resourceType: 'ValueSet', id: 'vs1' });
    expect(fhirRequests[0].url).toBe('/fhir/ValueSet/vs1/$expand?filter=abc&count=10');
    // fhirAxios credentials are never configured, so axios sends an empty "Basic :" header.
    expect(fhirRequests[0].headers.authorization).toBe('Basic Og==');
  });

  test('$expand array params are serialized as repeated keys', async () => {
    await get('/fhir/ValueSet/vs1/$expand?system=a&system=b');
    expect(fhirRequests[0].url).toBe('/fhir/ValueSet/vs1/$expand?system=a&system=b');
  });

  test('$expand FHIR errors become an empty 500', async () => {
    fhirHandler = () => ({ status: 404, body: {} });
    const res = await get('/fhir/ValueSet/vs1/$expand');
    expect(res.status).toBe(500);
    expect(res.text).toBe('');
  });

  test('CodeSystem/$lookup only forwards system and code', async () => {
    fhirHandler = () => ({ body: { resourceType: 'Parameters' } });
    const res = await get('/fhir/CodeSystem/$lookup?system=http%3A%2F%2Floinc.org&code=1234-5&extra=x');
    expect(res.status).toBe(200);
    expect(fhirRequests[0].url).toBe('/fhir/CodeSystem/$lookup?system=http%3A%2F%2Floinc.org&code=1234-5');
  });

  test('ValueSet/$expand without an id is a plain read of resource "ValueSet", id "$expand"', async () => {
    await get('/fhir/ValueSet/$expand');
    expect(fhirRequests[0].url).toBe('/fhir/ValueSet/$expand');
    expect(fhirRequests[0].headers.authorization).toBe(BASIC_AUTH);
  });
});

describe('Patient/$ihe-pix validation', () => {
  test('missing sourceIdentifier and unknown params are a 400 OperationOutcome without a FHIR call', async () => {
    const res = await get('/fhir/Patient/$ihe-pix?foo=1&bar=2');
    expect(res.status).toBe(400);
    expect(fhirRequests).toHaveLength(0);
    expect(res.json.issue.map(i => i.diagnostics)).toEqual([
      "Unknown search parameter 'foo&bar'. Value search parameters for this search are: [sourceIdentifier, targetSystem]",
      "Missing search parameter 'sourceIdentifier'",
    ]);
  });

  test.each(['abc', '|123', 'http://sys|'])('sourceIdentifier %s is a 400 without a FHIR call', async (sourceIdentifier) => {
    const res = await get(`/fhir/Patient/$ihe-pix?sourceIdentifier=${sourceIdentifier}`);
    expect(res.status).toBe(400);
    expect(res.json.issue).toHaveLength(1);
    expect(fhirRequests).toHaveLength(0);
  });

  const pixPatient = (id, ...identifiers) => ({
    fullUrl: `http://hapi.internal:8080/fhir/Patient/${id}`,
    resource: { resourceType: 'Patient', id, meta: {}, identifier: identifiers.map(([system, value]) => ({ system, value })) },
  });
  const pixResults = () => ({
    body: {
      resourceType: 'Bundle',
      entry: [
        pixPatient('p1', ['http://sys', '123'], ['http://emr', 'e-1']),
        pixPatient('p2', ['http://lab', 'l-1'], ['http://sys', '456']),
        pixPatient('p3', ['http://nid', 'n-1'], ['http://other', '123']),
        { resource: { resourceType: 'Patient', id: 'p4', meta: {} } },
        { resource: { resourceType: 'Patient', id: 'g1', meta: { tag: [{ code: config.get('codes:goldenRecord') }] } } },
      ],
    },
  });
  const targetIdentifier = (system, value) => ({ name: 'targetIdentifier', valueIdentifier: { system, value } });
  const targetId = id => ({ name: 'targetId', valueReference: { reference: `Patient/${id}` } });

  const auditWrites = () => fhirRequests.filter(r => r.method === 'POST');
  const waitFor = async (condition, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  // Waits for the audit write, which follows the response, so it does not land in the next test
  afterEach(async () => {
    if (fhirHandler === pixResults) {
      await waitFor(() => auditWrites().length > 0, 2000);
    }
  });

  test('without targetSystem returns every record linked to the same golden record, with any identifiers it has but the sourceIdentifier', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    expect(res.status).toBe(200);
    expect(res.json.parameter).toEqual([
      targetId('p1'), targetIdentifier('http://emr', 'e-1'),
      targetId('p2'), targetIdentifier('http://lab', 'l-1'), targetIdentifier('http://sys', '456'),
      targetId('p3'), targetIdentifier('http://nid', 'n-1'), targetIdentifier('http://other', '123'),
      targetId('p4'),
    ]);
  });

  test('with targetSystem returns only the records and identifiers in that system', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123&targetSystem=http://lab');
    expect(res.json.parameter).toEqual([targetId('p2'), targetIdentifier('http://lab', 'l-1')]);
  });

  test('accepts targetSystem more than once', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123&targetSystem=http://lab&targetSystem=http://emr');
    expect(res.json.parameter).toEqual([
      targetId('p1'), targetIdentifier('http://emr', 'e-1'),
      targetId('p2'), targetIdentifier('http://lab', 'l-1'),
    ]);
  });

  test('with the sourceIdentifier system as targetSystem returns the other identifiers in it, not the sourceIdentifier', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123&targetSystem=http://sys');
    expect(res.status).toBe(200);
    expect(res.json.parameter).toEqual([targetId('p2'), targetIdentifier('http://sys', '456')]);
  });

  test('an identifier that matches no record is a 404 not-found OperationOutcome, and is not audited', async () => {
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|404');
    expect(res.status).toBe(404);
    expect(res.json).toEqual({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'not-found', diagnostics: 'sourceIdentifier Patient Identifier not found' }],
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(auditWrites()).toHaveLength(0);
  });

  test('a FHIR server error is passed through, not turned into a 404, and is not audited', async () => {
    fhirHandler = () => ({ status: 500, body: { resourceType: 'OperationOutcome', issue: [] } });
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    expect(res.status).toBe(500);
    expect(res.json).toEqual({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'exception', diagnostics: 'Searching for the sourceIdentifier failed' }],
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(auditWrites()).toHaveLength(0);
  });

  test.each(['http://sys|a=b', 'http://sys|a%26b', 'http://s=s|123'])('sourceIdentifier %s, which the search query cannot carry, is a 400 without a FHIR call', async (sourceIdentifier) => {
    const res = await get(`/fhir/Patient/$ihe-pix?sourceIdentifier=${sourceIdentifier}`);
    expect(res.status).toBe(400);
    expect(res.json.issue).toEqual([
      { severity: 'error', code: 'processing', diagnostics: "Invalid value for parameter 'sourceIdentifier', '&' and '=' are not supported" },
    ]);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(fhirRequests).toHaveLength(0);
  });

  const auditEventWritten = async () => {
    await waitFor(() => auditWrites().length > 0, 2000);
    expect(auditWrites()).toHaveLength(1);
    expect(auditWrites()[0].url).toBe('/fhir/AuditEvent');
    return JSON.parse(auditWrites()[0].body);
  };

  test('a successful query records a PIXm Query Manager AuditEvent', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123&targetSystem=http://lab',
      { 'x-openhim-clientid': 'lab-system' });
    expect(res.status).toBe(200);
    const event = await auditEventWritten();
    const crBase = config.get('systems:CRBaseURI');
    expect(event).toEqual({
      resourceType: 'AuditEvent',
      type: { system: 'http://terminology.hl7.org/CodeSystem/audit-event-type', code: 'rest' },
      subtype: [
        { system: 'http://hl7.org/fhir/restful-interaction', code: 'search-type' },
        { system: 'urn:ihe:event-type-code', code: 'ITI-83', display: 'Mobile Patient Identifier Cross-reference Query' },
      ],
      action: 'E',
      recorded: expect.any(String),
      outcome: '0',
      agent: [{
        type: { coding: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', code: '110153' }] },
        who: { identifier: { value: 'lab-system' } },
        requestor: true,
        network: { address: '127.0.0.1', type: '2' },
      }, {
        type: { coding: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', code: '110152' }] },
        who: { identifier: { value: crBase } },
        requestor: false,
        network: { address: '127.0.0.1', type: '1' },
      }],
      source: { observer: { identifier: { value: crBase } } },
      entity: [{
        type: { system: 'http://terminology.hl7.org/CodeSystem/audit-entity-type', code: '2' },
        role: { system: 'http://terminology.hl7.org/CodeSystem/object-role', code: '24' },
        query: Buffer.from('sourceIdentifier=http://sys|123&targetSystem=http://lab').toString('base64'),
      }, {
        type: { system: 'http://terminology.hl7.org/CodeSystem/audit-entity-type', code: '1', display: 'Person' },
        role: { system: 'http://terminology.hl7.org/CodeSystem/object-role', code: '1', display: 'Patient' },
        what: { identifier: { system: 'http://sys', value: '123' } },
      }],
    });
    expect(Number.isNaN(Date.parse(event.recorded))).toBe(false);
  });

  test('a query from a client with no identity is audited by its network address', async () => {
    fhirHandler = pixResults;
    await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    const event = await auditEventWritten();
    expect(event.agent[0].who).toEqual({ display: '127.0.0.1' });
  });

  test('on a TLS socket the client certificate CN names the client in the audit', async () => {
    fhirHandler = pixResults;
    await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123',
      { 'x-test-peer-certificate': JSON.stringify({ subject: { CN: 'emr-cert' } }), 'x-openhim-clientid': 'lab-system' });
    const event = await auditEventWritten();
    expect(event.agent[0].who).toEqual({ identifier: { value: 'emr-cert' } });
  });

  test('a client certificate with several CNs is audited by its first CN', async () => {
    fhirHandler = pixResults;
    await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123',
      { 'x-test-peer-certificate': JSON.stringify({ subject: { CN: ['emr-a', 'emr-b'] } }) });
    const event = await auditEventWritten();
    expect(event.agent[0].who).toEqual({ identifier: { value: 'emr-a' } });
  });

  test('a TLS connection without a client certificate is audited by its network address, not x-openhim-clientid', async () => {
    fhirHandler = pixResults;
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123',
      { 'x-test-peer-certificate': '{}', 'x-openhim-clientid': 'lab-system' });
    expect(res.status).toBe(200);
    const event = await auditEventWritten();
    expect(event.agent[0].who).toEqual({ display: '127.0.0.1' });
  });

  test.each([
    ['2001:db8::42', '2001:db8::42'],
    ['::ffff:10.0.0.5', '10.0.0.5'],
  ])('a client at %s is audited at %s', async (forwardedFor, address) => {
    fhirHandler = pixResults;
    await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123', { 'x-forwarded-for': forwardedFor });
    const event = await auditEventWritten();
    expect(event.agent[0].network).toEqual({ address, type: '2' });
  });

  test('a client that disconnects before the search answers is still audited, with its address', async () => {
    const searched = new Promise((resolve) => {
      fhirHandler = (req) => {
        if (req.method === 'POST') {
          return undefined;
        }
        resolve();
        return { ...pixResults(), delayMs: 100 };
      };
    });
    const client = http.get({
      host: '127.0.0.1', port: appPort, agent: false,
      path: '/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123',
    });
    client.on('error', () => {});
    await searched;
    client.destroy();
    const event = await auditEventWritten();
    expect(event.agent[0].network).toEqual({ address: '127.0.0.1', type: '2' });
  });

  test('an audit the FHIR server never answers is logged with the connection error', async () => {
    logger.error.mockClear();
    fhirHandler = req => (req.method === 'POST' ? { hangUp: true } : pixResults());
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    expect(res.status).toBe(200);
    await waitFor(() => logger.error.mock.calls.length > 0, 2000);
    expect(logger.error).toHaveBeenCalledWith('Failed to save the PIXm query audit event: socket hang up');
  });

  test('an audit the FHIR server rejects is logged, and the query still answers', async () => {
    logger.error.mockClear();
    fhirHandler = req => (req.method === 'POST' ? { status: 422, body: { resourceType: 'OperationOutcome' } } : pixResults());
    const res = await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    expect(res.status).toBe(200);
    await waitFor(() => logger.error.mock.calls.length > 0, 2000);
    expect(logger.error).toHaveBeenCalledWith('Failed to save the PIXm query audit event, the FHIR server returned 422');
  });

  test('a valid sourceIdentifier searches Patient with _include:recurse=Patient:link', async () => {
    await get('/fhir/Patient/$ihe-pix?sourceIdentifier=http://sys|123');
    expect(fhirRequests).toHaveLength(1);
    expect(fhirRequests[0].url).toBe('/fhir/Patient?identifier=http%3A%2F%2Fsys%7C123&_include%3Arecurse=Patient%3Alink');
  });

  test.each([
    ['http://sys|nothere,999', 'http://sys|nothere\\,999'],
    ['http://sys|a%5C,b', 'http://sys|a\\\\\\,b'],
    ['http://s,ys|123', 'http://s\\,ys|123'],
  ])('sourceIdentifier %s is searched for with FHIR escaping as %s, so a comma is not read as OR', async (sourceIdentifier, searched) => {
    await get(`/fhir/Patient/$ihe-pix?sourceIdentifier=${sourceIdentifier}`);
    expect(fhirRequests).toHaveLength(1);
    expect(new URL(fhirRequests[0].url, 'http://x').searchParams.get('identifier')).toBe(searched);
  });
});
