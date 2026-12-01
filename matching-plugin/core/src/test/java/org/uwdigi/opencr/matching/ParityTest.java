/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

/**
 * Checks {@link SimilarityScript} against the results recorded from real engines running the plugin builds that
 * deployments use (see the matching-plugin README). Every case must give the same score, or fail with the same message,
 * unless {@code parity/intended-differences.json} lists it for that baseline.
 *
 * Engines report scores as floats, so scores are compared after rounding to float. Engines reject NaN and negative
 * scores themselves; those cases must produce that NaN or negative value here.
 */
class ParityTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Pattern NEGATIVE = Pattern.compile("must not produce negative scores, but got: \\[(.*)]");

    private static final Path PARITY = Path.of(System.getProperty("parity.dir"));

    @TestFactory
    Stream<DynamicTest> matchesEachBaseline() throws IOException {
        List<Map<String, Object>> cases = JSON.readValue(PARITY.resolve("cases.json").toFile(), new TypeReference<>() {});
        Map<String, List<Map<String, String>>> intended = JSON.readValue(
            PARITY.resolve("intended-differences.json").toFile(), new TypeReference<>() {});
        File[] baselines = PARITY.resolve("expected").toFile().listFiles((dir, name) -> name.endsWith(".json"));
        assertTrue(baselines != null && baselines.length > 0, "No baselines in " + PARITY.resolve("expected"));

        return Stream.of(baselines).sorted().map(file -> {
            String baseline = file.getName().replaceFirst("\\.json$", "");
            return DynamicTest.dynamicTest(baseline, () -> checkBaseline(baseline, file, cases,
                intended.getOrDefault(baseline, List.of())));
        });
    }

    private static void checkBaseline(String baseline, File file, List<Map<String, Object>> cases,
            List<Map<String, String>> intended) throws IOException {
        Map<String, Object> recorded = JSON.readValue(file, new TypeReference<>() {});
        @SuppressWarnings("unchecked")
        Map<String, Map<String, Object>> results = (Map<String, Map<String, Object>>) recorded.get("results");

        List<String> mismatches = new ArrayList<>();
        int[] differencesPerPattern = new int[intended.size()];
        for (Map<String, Object> c : cases) {
            String id = (String) c.get("id");
            Map<String, Object> expected = results.get(id);
            if (expected == null) {
                mismatches.add(id + ": no recorded result");
                continue;
            }
            String actual = describe(run(c));
            String wanted = describe(expected);
            int pattern = matchingPattern(intended, id);
            if (actual.equals(wanted)) {
                continue;
            }
            if (pattern >= 0) {
                differencesPerPattern[pattern]++;
            } else {
                mismatches.add(id + ": expected " + wanted + " but was " + actual);
            }
        }
        for (int i = 0; i < intended.size(); i++) {
            // Keeps intended-differences.json honest: an entry that no longer explains any difference must go.
            assertFalse(differencesPerPattern[i] == 0,
                baseline + ": intended difference '" + intended.get(i).get("pattern") + "' matches no differing case");
        }
        if (!mismatches.isEmpty()) {
            fail(baseline + ": " + mismatches.size() + " of " + cases.size() + " cases differ:\n  "
                + String.join("\n  ", mismatches.subList(0, Math.min(40, mismatches.size()))));
        }
    }

    private static int matchingPattern(List<Map<String, String>> intended, String id) {
        for (int i = 0; i < intended.size(); i++) {
            if (Pattern.compile(intended.get(i).get("pattern")).matcher(id).find()) {
                return i;
            }
        }
        return -1;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> run(Map<String, Object> c) {
        Map<String, Object> doc = (Map<String, Object>) c.get("doc");
        try {
            double score = SimilarityScript.parse((Map<String, Object>) c.get("params")).score(doc::get);
            return Map.of("score", score);
        } catch (IllegalArgumentException e) {
            return Map.of("error", Map.of("reason", e.getMessage()));
        }
    }

    /** Reduces a result, recorded or computed, to the form engines report it in. */
    @SuppressWarnings("unchecked")
    private static String describe(Map<String, Object> result) {
        if (result.containsKey("score")) {
            double score = ((Number) result.get("score")).doubleValue();
            if (Double.isNaN(score)) {
                return "rejected NaN";
            }
            if (score < 0) {
                return "rejected negative " + score;
            }
            return "score " + (float) score;
        }
        if (result.containsKey("error")) {
            String reason = String.valueOf(((Map<String, Object>) result.get("error")).get("reason"));
            if (reason.contains("returned an invalid score: NaN")) {
                return "rejected NaN";
            }
            Matcher negative = NEGATIVE.matcher(reason);
            if (negative.find()) {
                return "rejected negative " + Double.parseDouble(negative.group(1));
            }
            return "error " + reason;
        }
        return "unexpected " + result;
    }
}
