/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching;

import info.debatty.java.stringsimilarity.Cosine;
import info.debatty.java.stringsimilarity.Damerau;
import info.debatty.java.stringsimilarity.Jaccard;
import info.debatty.java.stringsimilarity.JaroWinkler;
import info.debatty.java.stringsimilarity.Levenshtein;
import info.debatty.java.stringsimilarity.LongestCommonSubsequence;
import info.debatty.java.stringsimilarity.MetricLCS;
import info.debatty.java.stringsimilarity.NGram;
import info.debatty.java.stringsimilarity.NormalizedLevenshtein;
import info.debatty.java.stringsimilarity.OptimalStringAlignment;
import info.debatty.java.stringsimilarity.QGram;
import info.debatty.java.stringsimilarity.RatcliffObershelp;
import info.debatty.java.stringsimilarity.SorensenDice;

import java.util.Locale;

/**
 * The string comparison algorithms a matcher can name, backed by
 * <a href="https://github.com/tdebatty/java-string-similarity">java-string-similarity</a>.
 *
 * Similarity algorithms score a perfect match highest; distance algorithms score it 0. {@link Algorithm#isDistance()}
 * tells a caller which way a threshold applies.
 */
final class Algorithms {

    private Algorithms() {
    }

    /** A named string comparison. Implementations are stateless and safe to share between threads. */
    interface Algorithm {
        double compare(String left, String right);

        boolean isDistance();
    }

    /**
     * Looks up an algorithm by the name used in a matcher's {@code matcher} property.
     *
     * @return the algorithm, or {@code null} if the name is unknown
     */
    static Algorithm forName(String name) {
        switch (name) {
            case "cosine-similarity":
                return similarity(new Cosine()::similarity);
            case "dice-similarity":
                return similarity(new SorensenDice()::similarity);
            case "jaccard-similarity":
                return similarity(new Jaccard()::similarity);
            case "jaro-winkler-similarity":
                return similarity(new JaroWinkler()::similarity);
            case "normalized-levenshtein-similarity":
                return similarity(new NormalizedLevenshtein()::similarity);
            case "normalized-lcs-similarity":
                return similarity((a, b) -> 1 - normalizedLcsDistance(a, b));
            case "ratcliff-obershelp":
                return similarity(new RatcliffObershelp()::similarity);
            case "dateDamerau":
                return similarity(DateDamerau::similarity);
            case "levenshtein":
                return distance(new Levenshtein()::distance);
            case "normalized-levenshtein-distance":
                return distance(new NormalizedLevenshtein()::distance);
            case "damerau-levenshtein":
                return distance(new Damerau()::distance);
            case "optimal-string-alignment":
                return distance(new OptimalStringAlignment()::distance);
            case "jaro-winkler-distance":
                return distance(new JaroWinkler()::distance);
            case "longest-common-subsequence":
                return distance(new LongestCommonSubsequence()::distance);
            case "normalized-lcs-distance":
                return distance(Algorithms::normalizedLcsDistance);
            case "metric-lcs":
                return distance(new MetricLCS()::distance);
            case "ngram":
                return distance(new NGram()::distance);
            case "qgram":
                return distance(new QGram()::distance);
            case "cosine-distance":
                return distance(new Cosine()::distance);
            case "dice-distance":
                return distance(new SorensenDice()::distance);
            case "jaccard-distance":
                return distance(new Jaccard()::distance);
            default:
                return null;
        }
    }

    /**
     * The longest-common-subsequence distance divided by the longer string's length.
     *
     * The LCS distance ranges up to the sum of both lengths, so this exceeds 1 (and the matching similarity goes
     * negative) for strings with little in common. Kept as-is because existing decision rules are tuned to it.
     */
    private static double normalizedLcsDistance(String a, String b) {
        return new LongestCommonSubsequence().distance(a, b) / Math.max(a.length(), b.length());
    }

    private interface Comparison {
        double apply(String left, String right);
    }

    private static Algorithm similarity(Comparison comparison) {
        return of(comparison, false);
    }

    private static Algorithm distance(Comparison comparison) {
        return of(comparison, true);
    }

    /** Values are trimmed and lower-cased before comparison, so case and surrounding whitespace never count. */
    private static Algorithm of(Comparison comparison, boolean isDistance) {
        return new Algorithm() {
            @Override
            public double compare(String left, String right) {
                return comparison.apply(normalize(left), normalize(right));
            }

            @Override
            public boolean isDistance() {
                return isDistance;
            }
        };
    }

    private static String normalize(String value) {
        return value.trim().toLowerCase(Locale.getDefault());
    }
}
