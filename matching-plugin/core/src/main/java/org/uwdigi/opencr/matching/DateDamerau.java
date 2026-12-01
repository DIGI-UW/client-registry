/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching;

import java.util.regex.Pattern;

/**
 * Similarity between two {@code yyyy-MM-dd} dates that tolerates common data-entry slips: digits transposed within the
 * year, month or day, and day and month swapped.
 *
 * Each component scores 1 if equal, 0.6 if its digits are transposed (for years, only the last two digits) and 0
 * otherwise; the result is their weighted mean (year 5, month 4, day 3), or 0.9 if that is lower and the dates differ
 * only by day and month being swapped.
 */
final class DateDamerau {

    private static final Pattern DATE = Pattern.compile("\\d{4}-\\d{2}-\\d{2}");

    private DateDamerau() {
    }

    /**
     * @throws IllegalArgumentException if either value is not a {@code yyyy-MM-dd} date
     */
    static double similarity(String s1, String s2) {
        if (s1.equals(s2)) {
            return 1;
        }
        if (!DATE.matcher(s1).matches() || !DATE.matcher(s2).matches()) {
            throw new IllegalArgumentException("Invalid format: " + s1 + " " + s2);
        }
        int[] a = components(s1);
        int[] b = components(s2);

        double weighted = (compare(a[0], b[0]) * 5.0 + compare(a[1], b[1]) * 4.0 + compare(a[2], b[2]) * 3.0) / 12.0;
        double daySwappedWithMonth = (a[0] == b[0] && a[2] == b[1] && a[1] == b[2]) ? 0.9 : 0.0;
        return Math.max(weighted, daySwappedWithMonth);
    }

    private static double compare(int a, int b) {
        if (a == b) {
            return 1.0;
        }
        return isTransposition(a, b) ? 0.6 : 0.0;
    }

    private static boolean isTransposition(int a, int b) {
        if (a > 31 && b > 31) {
            // Years: only the last two digits may be transposed.
            String sa = String.valueOf(a);
            String sb = String.valueOf(b);
            if (sa.charAt(0) != sb.charAt(0) || sa.charAt(1) != sb.charAt(1)) {
                return false;
            }
            a = Integer.parseInt(sa.substring(2));
            b = Integer.parseInt(sb.substring(2));
        }
        return a % 10 == b / 10 && a / 10 == b % 10;
    }

    private static int[] components(String date) {
        String[] parts = date.split("-");
        return new int[] {Integer.parseInt(parts[0]), Integer.parseInt(parts[1]), Integer.parseInt(parts[2])};
    }
}
