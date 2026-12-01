#!/usr/bin/env node
/**
 * Generates `cases.json`, the fixed set of scoring cases used to check that every build of the matching plugin scores
 * exactly like the plugin releases deployments already run (see `../README.md`).
 *
 * Each case is one `string_similarity` script invocation against one document:
 *   { id, doc, params }
 * where `params` is passed verbatim as the script's params and `doc` is indexed as the document's `_source`. A `doc`
 * of `undefined` fields is written without that key, so "missing field" cases are distinct from `null`.
 *
 * Output is deterministic; re-running the generator must not change `cases.json` unless the case lists here change.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALGORITHMS = [
  'cosine-similarity', 'dice-similarity', 'jaccard-similarity', 'jaro-winkler-similarity',
  'normalized-levenshtein-similarity', 'normalized-lcs-similarity', 'levenshtein', 'normalized-levenshtein-distance',
  'damerau-levenshtein', 'optimal-string-alignment', 'jaro-winkler-distance', 'longest-common-subsequence',
  'normalized-lcs-distance', 'metric-lcs', 'ngram', 'qgram', 'cosine-distance', 'dice-distance', 'jaccard-distance',
  // Only in one of the two source plugins; recorded so the merged plugin's behaviour for them is explicit.
  'dateDamerau', 'ratcliff-obershelp',
  // Unknown names must keep failing.
  'no-such-matcher',
];

// [query value, document value]
const STRING_PAIRS = [
  ['john', 'john'], ['john', 'John'], ['JOHN', 'john'], ['john', 'jon'], ['john', 'jhon'], ['john', 'johnny'],
  ['john', 'mary'], ['smith', 'smyth'], ['mary ann', 'maryann'], ['mary ann', 'ann mary'], ['john', '  john '],
  ['  john ', 'john'], ['josé', 'jose'], ['ødegaard', 'odegaard'], ["o'brien", 'obrien'], ['a', 'b'], ['ab', 'ba'],
  ['a', 'ab'], ['nakato', 'nakatto'], ['ssekandi', 'sekandi'], ['0712345678', '0712345687'],
  ['0712345678', '0712345678'], ['1990-05-12', '1990-05-12'], ['1990-05-12', '1990-12-05'],
  ['1990-05-12', '1990-05-21'], ['1990-05-12', '1990-50-12'], ['1990-05-12', '1909-05-12'],
  ['1990-05-12', '1991-05-12'], ['1990-05-12', '2090-05-12'], ['1990-05-12', '1990-05-13'],
  ['1990-05-12', '19900512'], ['', ''], ['', 'john'], ['john', ''], [' ', ' '], ['john', ' '], [' ', 'john'],
  ['the quick brown fox', 'the quick brown fax'], ['abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba'],
];

// How non-string `_source` values reach the script: the plugin stringifies whatever the engine's source map holds.
const SOURCE_VALUES = [
  ['5', 5], ['5', 5.5], ['5.5', 5.5], ['5.0', 5], ['true', true], ['a b', ['a', 'b']], ['[a, b]', ['a', 'b']],
  ['null', null], ['', null], ['null', undefined], ['', undefined], ['{a=1}', { a: 1 }], ['1990-05-12', '1990-05-12'],
];

const SCORE_MODES = ['sum', 'multiply', 'bayes', 'fellegi-sunter'];
const NULL_HANDLING = [undefined, 'off', 'conservative', 'greedy', 'moderate'];

// [label, query value, document value or undefined for a missing field]
const EMPTINESS = [
  ['neither-empty', 'john', 'jon'],
  ['both-empty', '', ''],
  ['query-empty', '', 'john'],
  ['doc-empty', 'john', ''],
  ['doc-whitespace', 'john', '   '],
  ['both-whitespace', ' ', '  '],
  ['doc-missing', 'john', undefined],
  ['doc-null', 'john', null],
];

function modeParams(mode) {
  if (mode === 'fellegi-sunter') {
    return { score_mode: mode, base_score: 100.0 };
  }
  return { score_mode: mode };
}

function modeMatcherFields(mode, algorithm) {
  switch (mode) {
    case 'fellegi-sunter':
      return { m_value: 0.9, u_value: 0.05, threshold: algorithm.endsWith('similarity') ? 0.85 : 2 };
    case 'bayes':
      return { high: 0.9, low: 0.2 };
    default:
      return {};
  }
}

function rawScoreCases() {
  const cases = [];
  for (const algorithm of ALGORITHMS) {
    STRING_PAIRS.forEach(([value, docValue], i) => {
      cases.push({
        id: `raw/${algorithm}/${i}`,
        doc: { f: docValue },
        params: { score_mode: 'sum', matchers: [{ field: 'f', value, matcher: algorithm }] },
      });
    });
  }
  return cases;
}

function sourceValueCases() {
  return SOURCE_VALUES.map(([value, docValue], i) => ({
    id: `source/${i}`,
    doc: docValue === undefined ? {} : { f: docValue },
    params: { score_mode: 'sum', matchers: [{ field: 'f', value, matcher: 'normalized-levenshtein-similarity' }] },
  }));
}

function nullHandlingCases() {
  const cases = [];
  for (const mode of SCORE_MODES) {
    for (const nullHandling of NULL_HANDLING) {
      // The plugin only reads null_handling_both when null_handling is set.
      const bothOptions = nullHandling === undefined ? [undefined] : NULL_HANDLING;
      for (const nullHandlingBoth of bothOptions) {
        for (const [label, value, docValue] of EMPTINESS) {
          const nullMatcher = {
            field: 'g', value, matcher: 'jaro-winkler-similarity', ...modeMatcherFields(mode, 'jaro-winkler-similarity'),
          };
          if (nullHandling !== undefined) nullMatcher.null_handling = nullHandling;
          if (nullHandlingBoth !== undefined) nullMatcher.null_handling_both = nullHandlingBoth;
          const doc = { f: 'smith' };
          if (docValue !== undefined) doc.g = docValue;
          cases.push({
            id: `null/${mode}/${nullHandling ?? 'unset'}/${nullHandlingBoth ?? 'unset'}/${label}`,
            doc,
            params: {
              ...modeParams(mode),
              matchers: [
                { field: 'f', value: 'smyth', matcher: 'jaro-winkler-similarity', ...modeMatcherFields(mode, 'jaro-winkler-similarity') },
                nullMatcher,
              ],
            },
          });
        }
      }
    }
  }
  return cases;
}

function thresholdAndWeightCases() {
  const cases = [];
  const variants = [
    ['no-threshold', {}],
    ['similarity-threshold-pass', { threshold: 0.8 }],
    ['similarity-threshold-fail', { threshold: 0.99 }],
    ['weight', { weight: 2.5 }],
    ['threshold-and-weight', { threshold: 0.8, weight: 2.5 }],
    ['string-threshold', { threshold: '0.8' }],
    ['zero-weight', { weight: 0 }],
  ];
  for (const mode of ['sum', 'multiply']) {
    for (const [label, extra] of variants) {
      cases.push({
        id: `tw/${mode}/similarity/${label}`,
        doc: { f: 'smyth', g: 'jon' },
        params: {
          score_mode: mode,
          matchers: [
            { field: 'f', value: 'smith', matcher: 'jaro-winkler-similarity', ...extra },
            { field: 'g', value: 'john', matcher: 'normalized-levenshtein-similarity', ...extra },
          ],
        },
      });
    }
    for (const [label, threshold] of [['distance-pass', 1], ['distance-fail', 0.5], ['distance-exact', 0]]) {
      cases.push({
        id: `tw/${mode}/distance/${label}`,
        doc: { f: 'smyth' },
        params: { score_mode: mode, matchers: [{ field: 'f', value: 'smith', matcher: 'damerau-levenshtein', threshold }] },
      });
    }
  }
  for (const [label, docValue] of [['match', 'smith'], ['near', 'smyth'], ['far', 'jones']]) {
    cases.push({
      id: `fs/similarity/${label}`,
      doc: { f: docValue },
      params: {
        score_mode: 'fellegi-sunter', base_score: 10,
        matchers: [{ field: 'f', value: 'smith', matcher: 'jaro-winkler-similarity', m_value: 0.95, u_value: 0.01, threshold: 0.9 }],
      },
    });
    cases.push({
      id: `fs/distance/${label}`,
      doc: { f: docValue },
      params: {
        score_mode: 'fellegi-sunter', base_score: 10,
        matchers: [{ field: 'f', value: 'smith', matcher: 'damerau-levenshtein', m_value: 0.95, u_value: 0.01, threshold: 1 }],
      },
    });
    cases.push({
      id: `bayes/${label}`,
      doc: { f: docValue, g: 'john' },
      params: {
        score_mode: 'bayes',
        matchers: [
          { field: 'f', value: 'smith', matcher: 'jaro-winkler-similarity', high: 0.95, low: 0.1 },
          { field: 'g', value: 'jon', matcher: 'normalized-levenshtein-similarity', high: 0.8, low: 0.3 },
        ],
      },
    });
  }
  // Fellegi-Sunter with a base score small enough for the total to go negative.
  cases.push({
    id: 'fs/negative-total',
    doc: { f: 'jones' },
    params: {
      score_mode: 'fellegi-sunter', base_score: 0,
      matchers: [{ field: 'f', value: 'smith', matcher: 'jaro-winkler-similarity', m_value: 0.95, u_value: 0.01, threshold: 0.9 }],
    },
  });
  return cases;
}

function validationCases() {
  const doc = { f: 'smith' };
  const matcher = { field: 'f', value: 'smith', matcher: 'jaro-winkler-similarity' };
  return [
    ['missing-matchers', { score_mode: 'sum' }],
    ['missing-score-mode', { matchers: [matcher] }],
    ['invalid-score-mode', { score_mode: 'average', matchers: [matcher] }],
    ['fs-missing-base-score', { score_mode: 'fellegi-sunter', matchers: [{ ...matcher, m_value: 0.9, u_value: 0.1, threshold: 0.9 }] }],
    ['fs-missing-m-value', { score_mode: 'fellegi-sunter', base_score: 10, matchers: [{ ...matcher, u_value: 0.1, threshold: 0.9 }] }],
    ['fs-missing-u-value', { score_mode: 'fellegi-sunter', base_score: 10, matchers: [{ ...matcher, m_value: 0.9, threshold: 0.9 }] }],
    ['fs-missing-threshold', { score_mode: 'fellegi-sunter', base_score: 10, matchers: [{ ...matcher, m_value: 0.9, u_value: 0.1 }] }],
    ['bayes-missing-high', { score_mode: 'bayes', matchers: [{ ...matcher, low: 0.1 }] }],
    ['bayes-missing-low', { score_mode: 'bayes', matchers: [{ ...matcher, high: 0.9 }] }],
    ['missing-field', { score_mode: 'sum', matchers: [{ value: 'smith', matcher: 'jaro-winkler-similarity' }] }],
    ['missing-value', { score_mode: 'sum', matchers: [{ field: 'f', matcher: 'jaro-winkler-similarity' }] }],
    ['missing-matcher', { score_mode: 'sum', matchers: [{ field: 'f', value: 'smith' }] }],
    ['empty-matchers', { score_mode: 'sum', matchers: [] }],
  ].map(([label, params]) => ({ id: `validate/${label}`, doc, params }));
}

export function generateCases() {
  return [
    ...rawScoreCases(),
    ...sourceValueCases(),
    ...nullHandlingCases(),
    ...thresholdAndWeightCases(),
    ...validationCases(),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = new URL('./cases.json', import.meta.url);
  writeFileSync(out, JSON.stringify(generateCases(), null, 1) + '\n');
}
