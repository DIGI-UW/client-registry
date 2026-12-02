# OpenCR matching plugin

An Elasticsearch and OpenSearch plugin that scores documents by string similarity. OpenCR uses it to score candidate
matches (see `server/lib/esMatching.js`). It registers the script language `similarity_scripts`, whose one script,
`string_similarity`, is used as a `script_score` function.

It replaces two plugins that were copies of each other:
[similarity-scoring](https://github.com/intrahealth/similarity-scoring) (Elasticsearch) and
[record-linkage](https://github.com/DigitalSQR/record-linkage) (OpenSearch). It scores exactly as their releases did,
except that:

- it has both `dateDamerau` (from similarity-scoring's source, never released) and `ratcliff-obershelp` (from
  record-linkage)
- whitespace-only values count as empty for null handling (from similarity-scoring's source, never released)

## Layout

- `core/`: the scoring, independent of any engine. All matching behaviour lives here.
- `plugin/`: the engine glue, one directory per plugin API generation (`src/es-7.6`, `src/es-7.15`, `src/es-8.7`,
  `src/os-2.1`, `src/os-2.10`, each named for the first version it serves), and the build that packages a zip per engine version.
- `smoke/`: checks each built zip in a real engine.

## Building

Needs JDK 21 (Gradle finds it through its toolchain support).

```bash
./gradlew build            # core tests and a plugin zip for every target in gradle.properties
./gradlew distributions    # just the zips
```

Zips are written to `plugin/build/distributions/opencr-matching-<version>-<engine>-<engine version>.zip`.

The default targets in `gradle.properties` are the latest patch release of every minor line from Elasticsearch 7.6
and OpenSearch 2.1 on (or the newest one at least two weeks old).

Elasticsearch, and OpenSearch before 2.13, only load plugins built for their exact version. To build for another
patch release, name it:

```bash
./gradlew distributions -Ptargets=elasticsearch-8.19.20,opensearch-2.4.0
```

OpenSearch 2.13 and later accept a version range, so their zips declare `~<major.minor>.0`, load on every patch
release of that minor line, and are named `opencr-matching-<version>-opensearch-<major.minor>.x.zip`.

`API_GENERATIONS` in `plugin/build.gradle` maps versions to glue directories, up to the newest line checked
(`CHECKED_THROUGH`). Supporting a newer line means checking its plugin API against the glue, raising
`CHECKED_THROUGH` (or adding a generation), and running the engine check below against it.

## Installing

```bash
bin/elasticsearch-plugin install file:///path/to/opencr-matching-<version>-elasticsearch-<es version>.zip
bin/opensearch-plugin install file:///path/to/opencr-matching-<version>-opensearch-<os version>.zip
```

Restart the node afterwards. The `analysis-phonetic` plugin is also required by OpenCR.

## Tests

- `./gradlew :core:test` tests the scoring.
- `smoke/engines.sh [target...]` installs each built zip into a container of its engine (docker or podman) and checks
  with `smoke/run.mjs` that it loads, scores documents and reports errors. This is what verifies the glue. An
  OpenSearch target such as `opensearch-2.19.3` uses its line's range zip, so a range can be checked against each
  patch release it covers.

## Query

```json
{
  "query": {
    "function_score": {
      "query": { "match_all": {} },
      "functions": [{
        "script_score": {
          "script": {
            "lang": "similarity_scripts",
            "source": "string_similarity",
            "params": {
              "score_mode": "fellegi-sunter",
              "base_score": 100.0,
              "matchers": [
                { "field": "given", "value": "Alis", "matcher": "jaro-winkler-similarity",
                  "threshold": 0.9, "m_value": 0.95736, "u_value": 0.0003415 },
                { "field": "family", "value": "Brock", "matcher": "damerau-levenshtein",
                  "threshold": 2, "m_value": 0.92873, "u_value": 0.0008731,
                  "null_handling": "moderate" }
              ]
            }
          }
        }
      }],
      "boost_mode": "replace",
      "min_score": 100
    }
  }
}
```

`field` names a top-level `_source` key. The document's value is compared as a string: a missing or null field is
the string `"null"`, and numbers and arrays use Java's `toString` (`5`, `5.5`, `[a, b]`). Both values are trimmed and
lower-cased before comparison.

### Score modes

| `score_mode` | Score | Matcher params |
|---|---|---|
| `sum` | Sum of each matcher's score × `weight` | `weight` (default 1), `threshold` |
| `multiply` | Product of each matcher's score × `weight` | `weight` (default 1), `threshold` |
| `bayes` | Naive Bayes combination of each score clamped to [`low`, `high`] | `high`, `low` (required) |
| `fellegi-sunter` | `base_score` + log10(m/u) for each matcher meeting `threshold`, else log10((1-m)/(1-u)) | `m_value`, `u_value`, `threshold` (required) |

With `sum` or `multiply`, a non-zero `threshold` turns a matcher's score into 1 if it meets the threshold and 0 if
not. Similarity scores meet a threshold at or above it; distance scores at or below it. `fellegi-sunter` needs
`base_score` because engines reject negative scores, as they do NaN (which dice and jaccard give for strings shorter
than 3 characters).

### Null handling

`null_handling` applies when either value is empty or whitespace, and `null_handling_both` (read only alongside
`null_handling`) when both are:

| Value | `sum` | `multiply` | `bayes` | `fellegi-sunter` |
|---|---|---|---|---|
| `off` (default) | compare normally | compare normally | compare normally | compare normally |
| `conservative` | 0 | 0 | `low` | disagreement weight |
| `greedy` | 1 | 1 | `high` | agreement weight |
| `moderate` | 0 | skipped | skipped | skipped |

### Algorithms

| `matcher` | Type | Normalized |
|---|---|---|
| `cosine-similarity` | similarity | yes |
| `dice-similarity` | similarity | yes |
| `jaccard-similarity` | similarity | yes |
| `jaro-winkler-similarity` | similarity | yes |
| `normalized-levenshtein-similarity` | similarity | yes |
| `normalized-lcs-similarity` | similarity | no: negative for strings with little in common |
| `ratcliff-obershelp` | similarity | yes |
| `dateDamerau` | similarity, `yyyy-MM-dd` dates only | yes |
| `cosine-distance` | distance | yes |
| `damerau-levenshtein` | distance | no |
| `dice-distance` | distance | yes |
| `jaccard-distance` | distance | yes |
| `jaro-winkler-distance` | distance | yes |
| `levenshtein` | distance | no |
| `longest-common-subsequence` | distance | no |
| `metric-lcs` | distance | yes |
| `ngram` | distance | yes |
| `normalized-lcs-distance` | distance | no: exceeds 1 for strings with little in common |
| `normalized-levenshtein-distance` | distance | yes |
| `optimal-string-alignment` | distance | no |
| `qgram` | distance | no |

The algorithms come from [java-string-similarity](https://github.com/tdebatty/java-string-similarity).
`dateDamerau` scores each date component 1 if equal, 0.6 if its digits are transposed (only the last two digits of the
year) and 0 otherwise, weighted year 5, month 4, day 3, or 0.9 if that is lower and only the day and month are
swapped.
