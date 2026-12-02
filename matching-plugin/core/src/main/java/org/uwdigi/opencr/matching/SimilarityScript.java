/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.function.Function;

/**
 * The engine-independent part of the {@code string_similarity} score script: parses the script's params once per
 * query, then scores each candidate document.
 *
 * Params:
 * <ul>
 *   <li>{@code score_mode}: {@code sum}, {@code multiply}, {@code bayes} or {@code fellegi-sunter}</li>
 *   <li>{@code base_score}: starting score, required for {@code fellegi-sunter} (whose total can otherwise go
 *       negative, which the engines reject)</li>
 *   <li>{@code matchers}: list of objects with {@code field} (top-level {@code _source} key), {@code value} (the
 *       query's value), {@code matcher} (an algorithm name, see {@link Algorithms}) and, depending on the score
 *       mode, {@code threshold}, {@code weight}, {@code high}/{@code low} or {@code m_value}/{@code u_value}.
 *       {@code null_handling} and {@code null_handling_both} ({@code off}, {@code conservative}, {@code greedy},
 *       {@code moderate}) say how to score a matcher when one or both values are empty or whitespace.</li>
 * </ul>
 *
 * A document field that is missing or null is compared as the string {@code "null"}, not as empty. Non-string
 * {@code _source} values are compared using {@link String#valueOf(Object)}, so how an engine parses {@code _source}
 * (e.g. {@code 5} as an Integer) affects the score.
 *
 * Instances are immutable and may be shared between threads.
 */
public final class SimilarityScript {

    /** The {@code lang} engines register this script under. */
    public static final String LANG = "similarity_scripts";

    /** The script {@code source} that selects this script. */
    public static final String SOURCE = "string_similarity";

    private final ScoreMode scoreMode;
    private final double baseScore;
    private final List<Matcher> matchers;

    private SimilarityScript(ScoreMode scoreMode, double baseScore, List<Matcher> matchers) {
        this.scoreMode = scoreMode;
        this.baseScore = baseScore;
        this.matchers = matchers;
    }

    /**
     * Parses and validates a query's script params.
     *
     * @throws IllegalArgumentException if a required param is missing or invalid. Unknown algorithm names are only
     *     reported when a document is scored with them.
     */
    public static SimilarityScript parse(Map<String, Object> params) {
        if (!params.containsKey("matchers")) {
            throw new IllegalArgumentException("Missing parameter [matchers]");
        }
        if (!params.containsKey("score_mode")) {
            throw new IllegalArgumentException("Missing parameter [score_mode]");
        }
        String modeName = String.valueOf(params.get("score_mode"));
        ScoreMode scoreMode = ScoreMode.forName(modeName);
        if (scoreMode == null) {
            throw new IllegalArgumentException(
                "Invalid parameter. Method can only be: fellegi-sunter, bayes, multiply or sum. Method is " + modeName);
        }
        double baseScore = 0.0;
        if (scoreMode == ScoreMode.FELLEGI_SUNTER) {
            if (!params.containsKey("base_score")) {
                throw new IllegalArgumentException(
                    "Missing parameter [base_score] for fellegi-sunter (because results can't be negative)");
            }
            baseScore = number(params.get("base_score"));
        }
        List<Matcher> matchers = new ArrayList<>();
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> entries = (List<Map<String, Object>>) params.get("matchers");
        for (Map<String, Object> entry : entries) {
            matchers.add(Matcher.parse(scoreMode, entry));
        }
        return new SimilarityScript(scoreMode, baseScore, Collections.unmodifiableList(matchers));
    }

    /**
     * Scores one document.
     *
     * @param sourceField returns the document's top-level {@code _source} value for a field name, or {@code null}
     * @throws IllegalArgumentException if a matcher names an unknown algorithm, or {@code dateDamerau} is given a
     *     value that isn't a {@code yyyy-MM-dd} date
     */
    public double score(Function<String, Object> sourceField) {
        return scoreMode.score(this, sourceField);
    }

    private static double number(Object value) {
        return Double.parseDouble(String.valueOf(value));
    }

    private static boolean isBlank(String value) {
        return value.trim().isEmpty();
    }

    /** How a matcher is scored when the query's or the document's value is blank. */
    private enum NullHandling {
        /** Compare the values as usual. */
        OFF,
        /** Score as a non-match. */
        CONSERVATIVE,
        /** Score as a match. */
        GREEDY,
        /** Leave the total unchanged (in {@code sum}, the same as {@link #CONSERVATIVE}). */
        MODERATE;

        /** Unrecognised names behave as {@link #OFF}. */
        static NullHandling forName(String name) {
            switch (name) {
                case "conservative":
                    return CONSERVATIVE;
                case "greedy":
                    return GREEDY;
                case "moderate":
                    return MODERATE;
                default:
                    return OFF;
            }
        }
    }

    private static final class Matcher {
        private final String field;
        private final String value;
        private final String algorithmName;
        private final Algorithms.Algorithm algorithm;
        private final NullHandling nullHandling;
        /** Applies when both values are blank; {@code null} means use {@link #nullHandling}. */
        private final NullHandling nullHandlingBoth;
        private final double threshold;
        private final double weight;
        private final double high;
        private final double low;
        /** Fellegi-Sunter agreement weight, log10(m/u). */
        private final double match;
        /** Fellegi-Sunter disagreement weight, log10((1-m)/(1-u)). */
        private final double unmatch;

        private Matcher(String field, String value, String algorithmName, NullHandling nullHandling,
                NullHandling nullHandlingBoth, double threshold, double weight, double high, double low, double mValue,
                double uValue) {
            this.field = field;
            this.value = value;
            this.algorithmName = algorithmName;
            this.algorithm = Algorithms.forName(algorithmName);
            this.nullHandling = nullHandling;
            this.nullHandlingBoth = nullHandlingBoth;
            this.threshold = threshold;
            this.weight = weight;
            this.high = high;
            this.low = low;
            this.match = Math.log10(mValue / uValue);
            this.unmatch = Math.log10((1 - mValue) / (1 - uValue));
        }

        static Matcher parse(ScoreMode scoreMode, Map<String, Object> entry) {
            require(entry, "field", "Invalid matcher configuration. Missing: [field] property.");
            require(entry, "value", "Invalid matcher configuration. Missing: [value] property.");
            require(entry, "matcher", "Invalid matcher configuration. Missing: [matcher] property.");

            NullHandling nullHandling = NullHandling.OFF;
            NullHandling nullHandlingBoth = null;
            // null_handling_both is only honoured alongside null_handling, and an empty value counts as unset.
            if (entry.containsKey("null_handling")) {
                nullHandling = NullHandling.forName(String.valueOf(entry.get("null_handling")));
                String both = entry.containsKey("null_handling_both") ? String.valueOf(entry.get("null_handling_both")) : "";
                if (!both.isEmpty()) {
                    nullHandlingBoth = NullHandling.forName(both);
                }
            }

            double threshold = 0.0;
            double weight = 1.0;
            double high = 0.0;
            double low = 0.0;
            double mValue = 0.0;
            double uValue = 0.0;
            switch (scoreMode) {
                case FELLEGI_SUNTER:
                    String missing = "Invalid matcher configuration for fellegi-sunter. Missing: [%s] property.";
                    require(entry, "threshold", String.format(missing, "threshold"));
                    require(entry, "m_value", String.format(missing, "m_value"));
                    require(entry, "u_value", String.format(missing, "u_value"));
                    mValue = number(entry.get("m_value"));
                    uValue = number(entry.get("u_value"));
                    threshold = number(entry.get("threshold"));
                    break;
                case BAYES:
                    require(entry, "high", "Invalid matcher configuration for bayes. Missing: [high] property.");
                    require(entry, "low", "Invalid matcher configuration for bayes. Missing: [low] property.");
                    high = number(entry.get("high"));
                    low = number(entry.get("low"));
                    break;
                default:
                    if (entry.containsKey("weight")) {
                        weight = number(entry.get("weight"));
                    }
                    if (entry.containsKey("threshold")) {
                        threshold = number(entry.get("threshold"));
                    }
            }

            return new Matcher(String.valueOf(entry.get("field")), String.valueOf(entry.get("value")),
                String.valueOf(entry.get("matcher")), nullHandling, nullHandlingBoth, threshold, weight, high, low,
                mValue, uValue);
        }

        private static void require(Map<String, Object> entry, String key, String message) {
            if (!entry.containsKey(key)) {
                throw new IllegalArgumentException(message);
            }
        }

        /** The null handling that applies to this document's value, or {@code OFF} if neither value is blank. */
        NullHandling nullHandlingFor(String docValue) {
            boolean docBlank = isBlank(docValue);
            boolean queryBlank = isBlank(value);
            if (docBlank && queryBlank) {
                return nullHandlingBoth != null ? nullHandlingBoth : nullHandling;
            }
            return docBlank || queryBlank ? nullHandling : NullHandling.OFF;
        }

        double compare(String docValue) {
            if (algorithm == null) {
                throw new IllegalArgumentException("The matcher [" + algorithmName + "] is not supported.");
            }
            return algorithm.compare(value, docValue);
        }

        boolean meetsThreshold(double score) {
            return algorithm.isDistance() ? score <= threshold : score >= threshold;
        }

        /** The comparison score, or with a non-zero threshold, 1 if it meets the threshold and 0 if not. */
        double thresholdedScore(String docValue) {
            double score = compare(docValue);
            if (threshold != 0.0) {
                return meetsThreshold(score) ? 1.0 : 0.0;
            }
            return score;
        }

        String docValue(Function<String, Object> sourceField) {
            return String.valueOf(sourceField.apply(field));
        }
    }

    private enum ScoreMode {
        /** Sum of each matcher's (thresholded) score times its weight. */
        SUM {
            @Override
            double score(SimilarityScript script, Function<String, Object> sourceField) {
                double total = 0.0;
                for (Matcher m : script.matchers) {
                    String docValue = m.docValue(sourceField);
                    double score;
                    switch (m.nullHandlingFor(docValue)) {
                        case GREEDY:
                            score = 1.0;
                            break;
                        case CONSERVATIVE:
                        case MODERATE:
                            score = 0.0;
                            break;
                        default:
                            score = m.thresholdedScore(docValue);
                    }
                    total += score * m.weight;
                }
                return total;
            }
        },
        /** Product of each matcher's (thresholded) score times its weight. */
        MULTIPLY {
            @Override
            double score(SimilarityScript script, Function<String, Object> sourceField) {
                double total = 1.0;
                for (Matcher m : script.matchers) {
                    String docValue = m.docValue(sourceField);
                    double score;
                    switch (m.nullHandlingFor(docValue)) {
                        case MODERATE:
                            continue;
                        case GREEDY:
                            score = 1.0;
                            break;
                        case CONSERVATIVE:
                            score = 0.0;
                            break;
                        default:
                            score = m.thresholdedScore(docValue);
                    }
                    total = total * score * m.weight;
                }
                return total;
            }
        },
        /**
         * Naive Bayes combination of each matcher's score clamped to [low, high]. Returns 2 if no matcher was scored.
         * See https://github.com/larsga/Duke/blob/master/duke-core/src/main/java/no/priv/garshol/duke/utils/Utils.java
         */
        BAYES {
            @Override
            double score(SimilarityScript script, Function<String, Object> sourceField) {
                Double total = null;
                for (Matcher m : script.matchers) {
                    String docValue = m.docValue(sourceField);
                    double score;
                    switch (m.nullHandlingFor(docValue)) {
                        case MODERATE:
                            continue;
                        case GREEDY:
                            score = m.high;
                            break;
                        case CONSERVATIVE:
                            score = m.low;
                            break;
                        default:
                            score = Math.max(m.low, Math.min(m.high, m.compare(docValue)));
                    }
                    total = total == null ? score : (total * score) / ((total * score) + ((1.0 - total) * (1.0 - score)));
                }
                return total == null ? 2.0 : total;
            }
        },
        /** base_score plus each matcher's agreement weight if it meets its threshold, or disagreement weight if not. */
        FELLEGI_SUNTER {
            @Override
            double score(SimilarityScript script, Function<String, Object> sourceField) {
                double total = script.baseScore;
                for (Matcher m : script.matchers) {
                    String docValue = m.docValue(sourceField);
                    switch (m.nullHandlingFor(docValue)) {
                        case MODERATE:
                            break;
                        case GREEDY:
                            total += m.match;
                            break;
                        case CONSERVATIVE:
                            total += m.unmatch;
                            break;
                        default:
                            total += m.meetsThreshold(m.compare(docValue)) ? m.match : m.unmatch;
                    }
                }
                return total;
            }
        };

        abstract double score(SimilarityScript script, Function<String, Object> sourceField);

        static ScoreMode forName(String name) {
            switch (name) {
                case "sum":
                    return SUM;
                case "multiply":
                    return MULTIPLY;
                case "bayes":
                    return BAYES;
                case "fellegi-sunter":
                    return FELLEGI_SUNTER;
                default:
                    return null;
            }
        }
    }
}
