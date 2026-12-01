#!/usr/bin/env node
/**
 * Checks that the matching plugin works in a live Elasticsearch or OpenSearch node: that the engine passes the script
 * its params and each document's `_source`, returns its scores, and reports its errors. Scoring itself is tested in
 * core, so this only needs a few cases.
 *
 * Usage: node run.mjs <base-url>
 *
 * The node must allow unauthenticated HTTP. The run creates (and first deletes) the `matching_smoke` index.
 * Exits non-zero if any check fails.
 */

const INDEX = 'matching_smoke';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base) {
  console.error('Usage: node run.mjs <base-url>');
  process.exit(2);
}

const DOCS = {
  exact: { given: 'John', family: 'Smith', birthDate: '1990-03-04' },
  close: { given: 'Jon', family: 'Smith', birthDate: '1990-04-03' },
  unrelated: { given: 'Mary', family: 'Jones', birthDate: '2001-12-25' },
};

const PARAMS = {
  score_mode: 'sum',
  matchers: [
    { field: 'given', value: 'john', matcher: 'normalized-levenshtein-similarity' },
    { field: 'family', value: 'smith', matcher: 'jaro-winkler-similarity', threshold: 0.9 },
    { field: 'birthDate', value: '1990-03-04', matcher: 'dateDamerau', weight: 2 },
  ],
};

/** given + family (1 or 0) + 2 * birthDate (0.9 when day and month are swapped). */
const EXPECTED = { exact: 4, close: 0.75 + 1 + 2 * 0.9, unrelated: 0 };

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function search(params) {
  return call('POST', `/${INDEX}/_search`, {
    size: Object.keys(DOCS).length,
    query: {
      function_score: {
        query: { match_all: {} },
        functions: [{ script_score: { script: { lang: 'similarity_scripts', source: 'string_similarity', params } } }],
        boost_mode: 'replace',
      },
    },
  });
}

/** Engines wrap script errors differently, but the innermost cause carries the script's message. */
function innermostCause(error) {
  let cause = error;
  for (;;) {
    const next = cause.caused_by ?? cause.failed_shards?.[0]?.reason;
    if (!next) return cause;
    cause = next;
  }
}

let failed = false;
function check(ok, label, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `: ${detail}`}`);
  if (!ok) failed = true;
}

async function main() {
  await call('DELETE', `/${INDEX}`);
  const created = await call('PUT', `/${INDEX}`, {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: { dynamic: false, properties: {} },
  });
  if (created.status >= 300) throw new Error(`Creating index failed: ${JSON.stringify(created.json)}`);

  // Refreshing after each document puts each in its own segment, since engines hand score scripts per-segment state.
  for (const [id, doc] of Object.entries(DOCS)) {
    const indexed = await call('PUT', `/${INDEX}/_doc/${id}?refresh=true`, doc);
    if (indexed.status >= 300) throw new Error(`Indexing ${id} failed: ${JSON.stringify(indexed.json)}`);
  }

  const scored = await search(PARAMS);
  const hits = scored.json.hits?.hits;
  if (!hits) {
    check(false, 'scoring', JSON.stringify(scored.json));
  } else {
    for (const [id, expected] of Object.entries(EXPECTED)) {
      const actual = hits.find((h) => h._id === id)?._score;
      // Engines report scores as floats.
      check(Math.abs(actual - expected) < 1e-6, `scores ${id}`, `expected ${expected} but was ${actual}`);
    }
  }

  const rejected = await search({ matchers: PARAMS.matchers });
  const error = rejected.json.error ?? (rejected.json._shards?.failures && { failed_shards: rejected.json._shards.failures });
  const reason = error ? innermostCause(error).reason : undefined;
  check(reason === 'Missing parameter [score_mode]', 'reports invalid params',
    `expected the script's error but got ${JSON.stringify(rejected.json)}`);

  await call('DELETE', `/${INDEX}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
