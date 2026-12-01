// Pins the HTTP contract of lib/esMatching.js (request to ES and FHIR, axios to ES) against a real server.
jest.unmock('axios');

const http = require('http');
const config = require('../lib/config');
const { buildQuery, performMatch, refreshIndex } = require('../lib/esMatching');

function fakeServer() {
  const srv = { requests: [], reply: () => ({ status: 200, body: {} }) };
  srv.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      const rec = { method: req.method, url: req.url, path: req.url.split('?')[0], headers: req.headers, raw, body };
      srv.requests.push(rec);
      const { status = 200, headers = {}, body: out = {} } = srv.reply(rec) || {};
      const isText = typeof out === 'string';
      res.writeHead(status, { 'Content-Type': isText ? 'text/plain' : 'application/json', ...headers });
      res.end(isText ? out : JSON.stringify(out));
    });
  });
  srv.start = () => new Promise(r => srv.server.listen(0, '127.0.0.1', () => {
    srv.base = `http://127.0.0.1:${srv.server.address().port}`;
    r();
  }));
  srv.stop = () => new Promise(r => { srv.server.closeAllConnections(); srv.server.close(r); });
  return srv;
}

const closedPortUrl = async () => {
  const s = fakeServer();
  await s.start();
  await s.stop();
  return s.base;
};

const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

const srv = fakeServer();

beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.reply = () => ({ status: 200, body: {} });
  config.set('fhirServer:baseURL', `${srv.base}/fhir`);
  config.set('fhirServer:username', 'hapi');
  config.set('fhirServer:password', 'secret');
  config.set('elastic:server', `${srv.base}/es`);
  config.set('elastic:index', 'patients');
  config.set('elastic:username', 'esuser');
  config.set('elastic:password', 'espass');
  config.set('rules', [RULE]);
});

const RULE = {
  matchingType: 'deterministic',
  fields: {
    given: {
      algorithm: 'jaro-winkler-similarity',
      threshold: 0.9,
      fhirpath: "name.where(use='official').given",
      espath: 'given',
    },
  },
  potentialMatchThreshold: 1,
  autoMatchThreshold: 2,
};

const SOURCE = { resourceType: 'Patient', id: 'source', name: [{ use: 'official', given: ['John'] }] };

const patient = (id, goldenId) => ({ resourceType: 'Patient', id, link: [{ other: { reference: `Patient/${goldenId}` }, type: 'refer' }] });
const searchBundle = entries => ({ resourceType: 'Bundle', type: 'searchset', entry: entries });
const esHits = (hits, total, scrollId) => ({
  _scroll_id: scrollId,
  hits: { total: { value: total }, hits: hits.map(([id, score]) => ({ _id: id, _score: score })) },
});
const ids = bundle => bundle.entry.map(e => e.resource.id);
const runMatch = () => new Promise(r => performMatch({ sourceResource: SOURCE, ignoreList: [SOURCE.id], currentGoldenLink: '' }, r));
const summary = req => `${req.method} ${req.url}`;

describe('refreshIndex', () => {
  test('POSTs to index/_refresh with the ES username and password', async () => {
    await new Promise(r => refreshIndex(r));
    expect(srv.requests).toHaveLength(1);
    expect(summary(srv.requests[0])).toBe('POST /es/patients/_refresh');
    expect(srv.requests[0].headers.authorization).toBe(basic('esuser', 'espass'));
  });

  test('calls back with no arguments on a non-2xx response', async () => {
    srv.reply = () => ({ status: 500, body: {} });
    const args = await new Promise(r => refreshIndex((...a) => r(a)));
    expect(args).toEqual([]);
  });

  test('calls back with no arguments on a network error', async () => {
    config.set('elastic:server', await closedPortUrl());
    const args = await new Promise(r => refreshIndex((...a) => r(a)));
    expect(args).toEqual([]);
  });
});

describe('performMatch', () => {
  test('refreshes, searches ES with the built query, then fetches auto and potential matches from FHIR', async () => {
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['auto-1', 3], ['pot-1', 1.5]], 2, 'scroll-1') };
      if (req.url.startsWith('/fhir/Patient?_id=auto-1')) {
        return {
          body: searchBundle([
            { resource: patient('auto-1', 'golden-1'), search: { mode: 'match' } },
            { resource: { resourceType: 'Patient', id: 'golden-1' }, search: { mode: 'include' } },
          ]),
        };
      }
      if (req.url.startsWith('/fhir/Patient?_id=pot-1')) {
        return { body: searchBundle([{ resource: patient('pot-1', 'golden-2'), search: { mode: 'match' } }]) };
      }
      return { body: {} };
    };

    const result = await runMatch();

    const [refresh, search, clear, ...fhir] = srv.requests;
    expect(summary(refresh)).toBe('POST /es/patients/_refresh');
    expect(summary(search)).toBe('POST /es/patients/_search?scroll=1m&size=1000');
    expect(search.headers['content-type']).toMatch(/^application\/json/);
    expect(search.headers.authorization).toBe(basic('esuser', 'espass'));
    expect(search.body).toEqual(buildQuery(SOURCE, RULE));
    // The scroll context is released once all hits are read
    expect(summary(clear)).toBe('DELETE /es/_search/scroll');
    expect(clear.body).toEqual({ scroll_id: ['scroll-1'] });
    expect(clear.headers.authorization).toBe(basic('esuser', 'espass'));

    expect(fhir.map(summary).sort()).toEqual([
      'GET /fhir/Patient?_id=auto-1&_include=Patient%3Alink',
      'GET /fhir/Patient?_id=pot-1',
    ]);
    for (const req of fhir) {
      expect(req.headers.authorization).toBe(basic('hapi', 'secret'));
      expect(req.headers['cache-control']).toBe('no-cache');
    }

    expect(result.error).toBe(false);
    expect(ids(result.FHIRAutoMatched)).toEqual(['auto-1']);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['pot-1']);
    expect(ids(result.matchedGoldenRecords)).toEqual(['golden-1']);
    expect(result.ESMatches[0].autoMatchResults).toEqual([{ _id: 'auto-1', _score: 3 }]);
  });

  test('joins several ids with a comma, sent encoded', async () => {
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['p-1', 1.5], ['p-2', 1.2]], 2) };
      if (req.path === '/fhir/Patient') {
        return { body: searchBundle([patient('p-1', 'g'), patient('p-2', 'g')].map(resource => ({ resource, search: { mode: 'match' } }))) };
      }
      return { body: {} };
    };
    const result = await runMatch();
    expect(summary(srv.requests[2])).toBe('GET /fhir/Patient?_id=p-1%2Cp-2');
    expect(ids(result.FHIRPotentialMatches)).toEqual(['p-1', 'p-2']);
  });

  test('follows the ES scroll id until all hits are read', async () => {
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['p-1', 1.5]], 2, 'scroll-1') };
      if (req.path === '/es/_search/scroll') return { body: esHits([['p-2', 1.2]], 2, 'scroll-1') };
      return { body: searchBundle([]) };
    };
    await runMatch();
    const scroll = srv.requests[2];
    expect(summary(scroll)).toBe('POST /es/_search/scroll');
    expect(scroll.body).toEqual({ scroll: '1m', scroll_id: 'scroll-1' });
    expect(scroll.headers.authorization).toBe(basic('esuser', 'espass'));
    expect(summary(srv.requests[3])).toBe('DELETE /es/_search/scroll');
    expect(srv.requests[3].body).toEqual({ scroll_id: ['scroll-1'] });
    expect(summary(srv.requests[4])).toBe('GET /fhir/Patient?_id=p-1%2Cp-2');
  });

  test('no ES hits means no FHIR requests', async () => {
    srv.reply = req => (req.path === '/es/patients/_search' ? { body: esHits([], 0) } : { body: {} });
    const result = await runMatch();
    expect(srv.requests.map(summary)).toEqual(['POST /es/patients/_refresh', 'POST /es/patients/_search?scroll=1m&size=1000']);
    expect(result.error).toBe(false);
    expect(result.FHIRAutoMatched.entry).toEqual([]);
  });

  test('an ES 429 on the first search retries the search after a delay', async () => {
    let searches = 0;
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') {
        searches++;
        return searches === 1 ? { status: 429, body: {} } : { body: esHits([['p-1', 1.5]], 1) };
      }
      return { body: searchBundle([{ resource: patient('p-1', 'g'), search: { mode: 'match' } }]) };
    };
    const started = Date.now();
    const result = await runMatch();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    expect(searches).toBe(2);
    expect(result.error).toBe(false);
    expect(ids(result.FHIRPotentialMatches)).toEqual(['p-1']);
  }, 10000);

  test('an ES 429 that persists through three attempts is reported as an error', async () => {
    srv.reply = req => (req.path === '/es/patients/_search' ? { status: 429, body: {} } : { body: {} });
    const result = await runMatch();
    expect(srv.requests.filter(r => r.path === '/es/patients/_search')).toHaveLength(3);
    expect(result.error).toBeTruthy();
    expect(result.FHIRAutoMatched.entry).toEqual([]);
  }, 10000);

  test('an ES 429 during a scroll retries the same scroll request after a delay', async () => {
    let scrolls = 0;
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['p-1', 1.5]], 2, 'scroll-1') };
      if (req.path === '/es/_search/scroll') {
        scrolls++;
        return scrolls === 1 ? { status: 429, body: {} } : { body: esHits([['p-2', 1.2]], 2, 'scroll-1') };
      }
      return { body: searchBundle([]) };
    };
    await runMatch();
    const posts = srv.requests.filter(r => r.method === 'POST' && r.path === '/es/_search/scroll');
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual(posts[0].body);
    expect(summary(srv.requests[srv.requests.length - 1])).toBe('GET /fhir/Patient?_id=p-1%2Cp-2');
  }, 10000);

  test('a failure releasing the scroll context still returns the matches', async () => {
    srv.reply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['p-1', 1.5]], 1, 'scroll-1') };
      if (req.method === 'DELETE') return { status: 500, body: {} };
      return { body: searchBundle([{ resource: patient('p-1', 'g'), search: { mode: 'match' } }]) };
    };
    const result = await runMatch();
    expect(srv.requests.map(summary)).toContain('DELETE /es/_search/scroll');
    expect(ids(result.FHIRPotentialMatches)).toEqual(['p-1']);
  });

  test('no scroll id means no request to release one', async () => {
    srv.reply = req => (req.path === '/es/patients/_search' ? { body: esHits([], 0) } : { body: {} });
    await runMatch();
    expect(srv.requests.filter(r => r.method === 'DELETE')).toHaveLength(0);
  });

  describe('when the top auto match has no patient in FHIR', () => {
    const golden = id => ({ resourceType: 'Patient', id });
    const reply = live => (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['stale', 3], ['p-1', 2.5], ['p-2', 2]], 3) };
      if (req.url.includes('_include')) {
        return { body: searchBundle(live.flatMap(([id, goldenId]) => [
          { resource: patient(id, goldenId), search: { mode: 'match' } },
          { resource: golden(goldenId), search: { mode: 'include' } },
        ])) };
      }
      return { body: searchBundle([]) };
    };

    test('the highest scoring auto match FHIR returned decides the golden record', async () => {
      srv.reply = reply([['p-1', 'g-1'], ['p-2', 'g-2']]);
      const result = await runMatch();
      expect(ids(result.FHIRAutoMatched)).toEqual(['p-1']);
      expect(ids(result.FHIRConflictsMatches)).toEqual(['p-2']);
      expect(ids(result.matchedGoldenRecords)).toEqual(['g-1']);
    });

    const tiedReply = (req) => {
      if (req.path === '/es/patients/_search') return { body: esHits([['stale', 3], ['p-1', 2.5], ['p-2', 2.5]], 3) };
      if (req.url.includes('_include')) {
        return { body: searchBundle([['p-1', 'g-1'], ['p-2', 'g-cur']].flatMap(([id, goldenId]) => [
          { resource: patient(id, goldenId), search: { mode: 'match' } },
          { resource: golden(goldenId), search: { mode: 'include' } },
        ])) };
      }
      return { body: searchBundle([]) };
    };
    const matchFrom = (sourceResource, currentGoldenLink) => new Promise(r => performMatch({ sourceResource, ignoreList: [SOURCE.id], currentGoldenLink }, r));

    test('among tied auto matches FHIR returned, one on the current golden record is preferred', async () => {
      srv.reply = tiedReply;
      const result = await matchFrom(SOURCE, 'g-cur');
      expect(ids(result.matchedGoldenRecords)).toEqual(['g-cur']);
    });

    test('a match a person broke is never the fallback', async () => {
      srv.reply = reply([['p-1', 'g-1'], ['p-2', 'g-2']]);
      const broken = { ...SOURCE, extension: [{ url: config.get('systems:brokenMatch:uri'), valueReference: { reference: 'Patient/p-1' } }] };
      const result = await matchFrom(broken, '');
      expect(ids(result.matchedGoldenRecords)).toEqual(['g-2']);
      expect(ids(result.FHIRAutoMatched)).toEqual(['p-2']);
    });

    test('with no auto match in FHIR, there is no match and the auto hits are reported as conflicts', async () => {
      srv.reply = reply([]);
      const result = await runMatch();
      expect(ids(result.FHIRAutoMatched)).toEqual([]);
      expect(ids(result.matchedGoldenRecords)).toEqual([]);
      expect(result.ESMatches[0].autoMatchResults).toEqual([]);
      expect(result.ESMatches[0].conflictsMatchResults.map(hit => hit._id)).toEqual(['stale', 'p-1', 'p-2']);
    });
  });

  test('an ES error is reported, without any FHIR requests', async () => {
    srv.reply = req => (req.path === '/es/patients/_search' ? { status: 500, body: { error: 'boom' } } : { body: {} });
    const result = await runMatch();
    expect(srv.requests).toHaveLength(2);
    expect(result.error).toBeTruthy();
    expect(result.FHIRAutoMatched.entry).toEqual([]);
    expect(result.FHIRPotentialMatches.entry).toEqual([]);
    expect(result.FHIRConflictsMatches.entry).toEqual([]);
  });

  test('a rule that cannot be run is reported as an error', async () => {
    config.set('rules', [{ ...RULE, matchingType: 'unknown' }]);
    const result = await runMatch();
    expect(result.error).toBeTruthy();
    expect(result.FHIRAutoMatched.entry).toEqual([]);
  });
});
