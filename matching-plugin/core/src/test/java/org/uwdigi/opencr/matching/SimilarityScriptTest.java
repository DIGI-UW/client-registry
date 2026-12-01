/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** Expected values are worked out by hand from each algorithm's definition. */
class SimilarityScriptTest {

    private static final double DELTA = 1e-9;

    @ParameterizedTest
    @ValueSource(strings = {"cosine-similarity", "dice-similarity", "jaccard-similarity", "jaro-winkler-similarity",
        "normalized-levenshtein-similarity", "normalized-lcs-similarity", "ratcliff-obershelp"})
    void similaritiesScoreIdenticalValuesOneIgnoringCaseAndSurroundingWhitespace(String algorithm) {
        assertEquals(1.0, score(sum(matcher("f", "John", algorithm)), doc("f", "  jOHN ")), DELTA);
    }

    @ParameterizedTest
    @ValueSource(strings = {"levenshtein", "normalized-levenshtein-distance", "damerau-levenshtein",
        "optimal-string-alignment", "jaro-winkler-distance", "longest-common-subsequence", "normalized-lcs-distance",
        "metric-lcs", "ngram", "qgram", "cosine-distance", "dice-distance", "jaccard-distance"})
    void distancesScoreIdenticalValuesZeroIgnoringCaseAndSurroundingWhitespace(String algorithm) {
        assertEquals(0.0, score(sum(matcher("f", "John", algorithm)), doc("f", "  jOHN ")), DELTA);
    }

    @Test
    void algorithmsScoreDifferingValues() {
        assertEquals(1.0, compare("levenshtein", "john", "jon"), DELTA);
        assertEquals(0.75, compare("normalized-levenshtein-similarity", "john", "jon"), DELTA);
        assertEquals(1.0, compare("damerau-levenshtein", "john", "jhon"), DELTA);
        assertEquals(1.0, compare("optimal-string-alignment", "john", "jhon"), DELTA);
        // 3-shingles: {joh, ohn} against {joh, ohn, hnn, nny}.
        assertEquals(0.5, compare("jaccard-similarity", "john", "johnny"), DELTA);
        assertEquals(2.0 / 3, compare("dice-similarity", "john", "johnny"), DELTA);
        assertEquals(1 / Math.sqrt(2), compare("cosine-similarity", "john", "johnny"), DELTA);
        // Matching blocks "jo" and "n": 2 * 3 / 7.
        assertEquals(6.0 / 7, compare("ratcliff-obershelp", "john", "jon"), DELTA);
        // LCS "jon": distance 4 + 3 - 2 * 3 = 1.
        assertEquals(1.0, compare("longest-common-subsequence", "john", "jon"), DELTA);
        assertEquals(0.25, compare("normalized-lcs-distance", "john", "jon"), DELTA);
        assertEquals(0.25, compare("metric-lcs", "john", "jon"), DELTA);
        // java-string-similarity computes Jaro-Winkler in single precision.
        assertEquals(0.9611111111111111, compare("jaro-winkler-similarity", "martha", "marhta"), 1e-7);
    }

    @Test
    void normalizedLcsSimilarityGoesNegativeForUnrelatedValues() {
        // LCS distance 4 + 4 = 8 over a length of 4.
        assertEquals(-1.0, compare("normalized-lcs-similarity", "john", "mary"), DELTA);
    }

    @Test
    void dateDamerauToleratesTranspositions() {
        assertEquals(1.0, compare("dateDamerau", "1990-03-04", "1990-03-04"), DELTA);
        // Year scores 0.6, weighted (0.6 * 5 + 4 + 3) / 12.
        assertEquals(10.0 / 12, compare("dateDamerau", "1990-03-04", "1909-03-04"), DELTA);
        // Only a year's last two digits may be transposed.
        assertEquals(7.0 / 12, compare("dateDamerau", "1990-03-04", "9190-03-04"), DELTA);
        assertEquals(0.9, compare("dateDamerau", "1990-03-04", "1990-04-03"), DELTA);
        assertEquals((5 + 4 + 0.6 * 3) / 12, compare("dateDamerau", "1990-03-14", "1990-03-41"), DELTA);
    }

    @Test
    void dateDamerauRejectsOtherFormats() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
            () -> compare("dateDamerau", "1990-03-04", "04/03/1990"));
        assertEquals("Invalid format: 1990-03-04 04/03/1990", e.getMessage());
    }

    @Test
    void sumAddsWeightedScores() {
        Map<String, Object> params = sum(
            matcher("given", "john", "normalized-levenshtein-similarity"),
            with(matcher("family", "smith", "normalized-levenshtein-similarity"), "weight", 2));
        assertEquals(0.75 + 2, score(params, doc("given", "jon", "family", "smith")), DELTA);
    }

    @Test
    void thresholdsTurnScoresIntoOneOrZero() {
        Map<String, Object> similarity = sum(with(matcher("f", "john", "normalized-levenshtein-similarity"),
            "threshold", 0.75));
        assertEquals(1.0, score(similarity, doc("f", "jon")), DELTA);
        assertEquals(0.0, score(similarity, doc("f", "jo")), DELTA);

        Map<String, Object> distance = sum(with(matcher("f", "john", "levenshtein"), "threshold", 1));
        assertEquals(1.0, score(distance, doc("f", "jon")), DELTA);
        assertEquals(0.0, score(distance, doc("f", "jo")), DELTA);
    }

    @Test
    void multiplyMultipliesWeightedScores() {
        Map<String, Object> params = params("multiply",
            with(matcher("given", "john", "normalized-levenshtein-similarity"), "weight", 2),
            matcher("family", "smith", "normalized-levenshtein-similarity"));
        assertEquals(0.75 * 2 * 0.8, score(params, doc("given", "jon", "family", "smit")), DELTA);
    }

    @Test
    void bayesCombinesClampedScores() {
        Map<String, Object> params = params("bayes",
            bayes(matcher("given", "john", "normalized-levenshtein-similarity")),
            bayes(matcher("family", "smith", "normalized-levenshtein-similarity")));
        assertEquals(0.81 / 0.82, score(params, doc("given", "john", "family", "smith")), DELTA);
        assertEquals(0.5, score(params, doc("given", "john", "family", "xxxxx")), DELTA);
    }

    @Test
    void fellegiSunterAddsAgreementAndDisagreementWeights() {
        Map<String, Object> params = params("fellegi-sunter",
            fellegiSunter(matcher("given", "john", "levenshtein")),
            fellegiSunter(matcher("family", "smith", "levenshtein")));
        params.put("base_score", 2);
        double agree = Math.log10(9);
        assertEquals(2 + 2 * agree, score(params, doc("given", "jon", "family", "smith")), DELTA);
        assertEquals(2.0, score(params, doc("given", "jon", "family", "jones")), DELTA);
    }

    @Test
    void nullHandlingAppliesToBlankValues() {
        Map<String, Object> doc = doc("f", "   ");
        assertEquals(0.0, score(sum(nullHandling(matcher("f", "john", "jaro-winkler-similarity"), "conservative")), doc));
        assertEquals(1.0, score(sum(nullHandling(matcher("f", "john", "jaro-winkler-similarity"), "greedy")), doc));
        assertEquals(0.0, score(sum(nullHandling(matcher("f", "john", "jaro-winkler-similarity"), "moderate")), doc));
        assertEquals(4.0, score(sum(nullHandling(matcher("f", "john", "levenshtein"), "off")), doc));
        assertEquals(4.0, score(sum(matcher("f", "john", "levenshtein")), doc));
    }

    @Test
    void moderateNullHandlingLeavesTheTotalUnchanged() {
        Map<String, Object> doc = doc("given", "", "family", "smith");
        Map<String, Object> given = nullHandling(matcher("given", "john", "normalized-levenshtein-similarity"), "moderate");
        Map<String, Object> family = matcher("family", "smith", "normalized-levenshtein-similarity");

        assertEquals(1.0, score(params("multiply", given, family), doc), DELTA);
        assertEquals(2.0, score(params("bayes", bayes(given)), doc), DELTA);
        Map<String, Object> fellegiSunter = params("fellegi-sunter", fellegiSunter(given));
        fellegiSunter.put("base_score", 3);
        assertEquals(3.0, score(fellegiSunter, doc), DELTA);
    }

    @Test
    void nullHandlingBothAppliesWhenBothValuesAreBlank() {
        Map<String, Object> matcher = with(nullHandling(matcher("f", "", "jaro-winkler-similarity"), "conservative"),
            "null_handling_both", "greedy");
        assertEquals(1.0, score(sum(matcher), doc("f", "")));
        assertEquals(0.0, score(sum(matcher), doc("f", "john")));
    }

    @Test
    void nullHandlingBothIsIgnoredWithoutNullHandling() {
        Map<String, Object> matcher = with(matcher("f", "", "levenshtein"), "null_handling_both", "greedy");
        assertEquals(0.0, score(sum(matcher), doc("f", "")));
    }

    @Test
    void missingFieldsCompareAsTheStringNull() {
        Map<String, Object> params = sum(nullHandling(matcher("f", "null", "levenshtein"), "greedy"));
        assertEquals(0.0, score(params, Map.of()));
    }

    @Test
    void nonStringValuesCompareAsTheirStringForm() {
        assertEquals(0.0, score(sum(matcher("f", "5", "levenshtein")), doc("f", 5)));
        assertEquals(2.0, score(sum(matcher("f", "5", "levenshtein")), doc("f", 5.0)));
    }

    @Test
    void invalidParamsAreRejected() {
        assertRejected("Missing parameter [matchers]", Map.of("score_mode", "sum"));
        assertRejected("Missing parameter [score_mode]", Map.of("matchers", List.of()));
        assertRejected("Invalid parameter. Method can only be: fellegi-sunter, bayes, multiply or sum. Method is max",
            params("max"));
        assertRejected("Missing parameter [base_score] for fellegi-sunter (because results can't be negative)",
            params("fellegi-sunter"));
        assertRejected("Invalid matcher configuration. Missing: [field] property.",
            sum(Map.of("value", "john", "matcher", "levenshtein")));
        assertRejected("Invalid matcher configuration for bayes. Missing: [high] property.",
            params("bayes", matcher("f", "john", "levenshtein")));
        Map<String, Object> fellegiSunter = params("fellegi-sunter", matcher("f", "john", "levenshtein"));
        fellegiSunter.put("base_score", 1);
        assertRejected("Invalid matcher configuration for fellegi-sunter. Missing: [threshold] property.",
            fellegiSunter);
    }

    @Test
    void unknownAlgorithmsAreRejectedWhenScoring() {
        SimilarityScript script = SimilarityScript.parse(sum(matcher("f", "john", "soundex")));
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
            () -> script.score(doc("f", "john")::get));
        assertEquals("The matcher [soundex] is not supported.", e.getMessage());
    }

    private static void assertRejected(String message, Map<String, Object> params) {
        assertEquals(message, assertThrows(IllegalArgumentException.class, () -> SimilarityScript.parse(params))
            .getMessage());
    }

    private static double compare(String algorithm, String value, String docValue) {
        return score(sum(matcher("f", value, algorithm)), doc("f", docValue));
    }

    private static double score(Map<String, Object> params, Map<String, Object> doc) {
        return SimilarityScript.parse(params).score(doc::get);
    }

    /** Takes {@code Object...} rather than {@code Map<String, Object>...}, which javac warns about. */
    private static Map<String, Object> params(String scoreMode, Object... matchers) {
        Map<String, Object> params = new HashMap<>();
        params.put("score_mode", scoreMode);
        params.put("matchers", List.of(matchers));
        return params;
    }

    private static Map<String, Object> sum(Object... matchers) {
        return params("sum", matchers);
    }

    private static Map<String, Object> matcher(String field, String value, String algorithm) {
        Map<String, Object> matcher = new HashMap<>();
        matcher.put("field", field);
        matcher.put("value", value);
        matcher.put("matcher", algorithm);
        return matcher;
    }

    private static Map<String, Object> with(Map<String, Object> matcher, String key, Object value) {
        matcher.put(key, value);
        return matcher;
    }

    private static Map<String, Object> nullHandling(Map<String, Object> matcher, String nullHandling) {
        return with(matcher, "null_handling", nullHandling);
    }

    private static Map<String, Object> bayes(Map<String, Object> matcher) {
        return with(with(matcher, "high", 0.9), "low", 0.1);
    }

    /** m 0.9 and u 0.1 give weights of +/- log10(9); a Levenshtein distance up to 1 agrees. */
    private static Map<String, Object> fellegiSunter(Map<String, Object> matcher) {
        return with(with(with(matcher, "m_value", 0.9), "u_value", 0.1), "threshold", 1);
    }

    private static Map<String, Object> doc(Object... keysAndValues) {
        Map<String, Object> doc = new HashMap<>();
        for (int i = 0; i < keysAndValues.length; i += 2) {
            doc.put((String) keysAndValues[i], keysAndValues[i + 1]);
        }
        return doc;
    }
}
