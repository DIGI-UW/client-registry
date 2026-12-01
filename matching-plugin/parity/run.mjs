#!/usr/bin/env node
/**
 * Runs every case in `cases.json` against a live Elasticsearch or OpenSearch node with the matching plugin installed
 * and prints the results as JSON, keyed by case id:
 *   { "<id>": { "score": <float> } | { "error": { "type": "...", "reason": "..." } } }
 *
 * Usage: node run.mjs <base-url> [--label <engine-version>] > results.json
 *
 * The node must allow unauthenticated HTTP. The run creates (and first deletes) the `matching_parity` index.
 * Errors are reduced to the innermost cause, since the wrapping exceptions differ between engines and versions.
 */
import { readFileSync } from 'node:fs';

const INDEX = 'matching_parity';
const BATCH = 200;
const SEGMENT_SIZE = 400;

const args = process.argv.slice(2);
const base = args[0]?.replace(/\/$/, '');
if (!base) {
  console.error('Usage: node run.mjs <base-url> [--label <engine-version>]');
  process.exit(2);
}
const labelIndex = args.indexOf('--label');
const label = labelIndex >= 0 ? args[labelIndex + 1] : undefined;

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

async function call(method, path, body, contentType = 'application/json') {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': contentType },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function ndjson(lines) {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function innermostCause(error) {
  let cause = error;
  for (;;) {
    const shardCause = cause.failed_shards?.[0]?.reason;
    const next = cause.caused_by ?? shardCause;
    if (!next) break;
    cause = next;
  }
  return { type: cause.type, reason: cause.reason };
}

async function main() {
  const info = await call('GET', '/');
  const engine = info.json.version?.distribution === 'opensearch' ? 'opensearch' : 'elasticsearch';
  const version = info.json.version?.number;

  await call('DELETE', `/${INDEX}`);
  const created = await call('PUT', `/${INDEX}`, {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: { dynamic: false, properties: {} },
  });
  if (created.status >= 300) throw new Error(`Creating index failed: ${JSON.stringify(created.json)}`);

  // Refreshing after each batch spreads the documents over several segments, since engines hand score scripts
  // per-segment state.
  for (let start = 0; start < cases.length; start += SEGMENT_SIZE) {
    const bulkLines = [];
    for (let i = start; i < Math.min(start + SEGMENT_SIZE, cases.length); i++) {
      bulkLines.push({ index: { _index: INDEX, _id: String(i) } }, cases[i].doc);
    }
    const bulk = await call('POST', '/_bulk?refresh=true', ndjson(bulkLines), 'application/x-ndjson');
    if (bulk.json.errors) throw new Error('Bulk indexing reported errors');
  }
  const segments = await call('GET', `/_cat/segments/${INDEX}?format=json`);
  if (!Array.isArray(segments.json) || segments.json.length < 2) {
    throw new Error(`Expected the index to have several segments: ${JSON.stringify(segments.json)}`);
  }

  const results = {};
  for (let start = 0; start < cases.length; start += BATCH) {
    const lines = [];
    for (let i = start; i < Math.min(start + BATCH, cases.length); i++) {
      lines.push({ index: INDEX }, {
        query: {
          function_score: {
            query: { ids: { values: [String(i)] } },
            functions: [{ script_score: { script: { lang: 'similarity_scripts', source: 'string_similarity', params: cases[i].params } } }],
            boost_mode: 'replace',
          },
        },
      });
    }
    const res = await call('POST', '/_msearch', ndjson(lines), 'application/x-ndjson');
    if (!Array.isArray(res.json.responses)) throw new Error(`msearch failed: ${JSON.stringify(res.json)}`);
    res.json.responses.forEach((r, j) => {
      const c = cases[start + j];
      if (r.error) {
        results[c.id] = { error: innermostCause(r.error) };
      } else if (r._shards?.failed > 0) {
        results[c.id] = { error: innermostCause({ failed_shards: r._shards.failures }) };
      } else if (r.hits.hits.length !== 1) {
        results[c.id] = { hits: r.hits.hits.length };
      } else {
        results[c.id] = { score: r.hits.hits[0]._score };
      }
    });
  }

  process.stdout.write(JSON.stringify({ engine, version: label ?? version, results }, null, 1) + '\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
