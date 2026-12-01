#!/usr/bin/env node
/**
 * Checks results recorded by `run.mjs` from a build of this plugin against every baseline in `expected/`, using the
 * same rules as core's ParityTest: each case must give the same score (as a float) or the same rejection or error
 * message, unless `intended-differences.json` lists it for that baseline.
 *
 * Usage: node compare.mjs <results.json>...
 * Exits non-zero if any file has an unexplained difference.
 */
import { readFileSync, readdirSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
const cases = JSON.parse(readFileSync(new URL('cases.json', dir), 'utf8'));
const intended = JSON.parse(readFileSync(new URL('intended-differences.json', dir), 'utf8'));
const baselines = readdirSync(new URL('expected/', dir))
  .filter((f) => f.endsWith('.json'))
  .map((f) => [f.replace(/\.json$/, ''), JSON.parse(readFileSync(new URL(`expected/${f}`, dir), 'utf8')).results]);

/** Mirrors ParityTest.describe: engines differ in how they wrap errors, not in the innermost reason. */
function describe(result) {
  if (!result) return 'missing';
  if ('score' in result) return `score ${Math.fround(result.score)}`;
  if (result.error) {
    const reason = String(result.error.reason);
    if (reason.includes('returned an invalid score: NaN')) return 'rejected NaN';
    const negative = /must not produce negative scores, but got: \[(.*)]/.exec(reason);
    if (negative) return `rejected negative ${Number(negative[1])}`;
    return `error ${reason}`;
  }
  return `unexpected ${JSON.stringify(result)}`;
}

let failed = false;
for (const file of process.argv.slice(2)) {
  const actual = JSON.parse(readFileSync(file, 'utf8'));
  for (const [baseline, expected] of baselines) {
    const patterns = (intended[baseline] ?? []).map((p) => new RegExp(p.pattern));
    const mismatches = [];
    for (const { id } of cases) {
      const a = describe(actual.results[id]);
      const e = describe(expected[id]);
      if (a !== e && !patterns.some((p) => p.test(id))) {
        mismatches.push(`${id}: expected ${e} but was ${a}`);
      }
    }
    const label = `${actual.engine} ${actual.version} vs ${baseline}`;
    if (mismatches.length) {
      failed = true;
      console.log(`FAIL ${label}: ${mismatches.length} of ${cases.length} cases differ`);
      mismatches.slice(0, 20).forEach((m) => console.log(`  ${m}`));
    } else {
      console.log(`ok   ${label}`);
    }
  }
}
process.exit(failed ? 1 : 0);
