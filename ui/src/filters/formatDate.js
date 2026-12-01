import { format, isValid, parseISO } from "date-fns";

/**
 * Formats a date for display with a date-fns `pattern` (https://date-fns.org/docs/format),
 * in the browser's time zone. Strings are parsed as ISO 8601, so a date-only value such as
 * a birth date stays on the same calendar day in every time zone.
 *
 * Empty or unparseable input is returned unchanged, so missing data renders as-is instead
 * of throwing inside a template.
 */
export default function formatDate(input, pattern) {
  if (!input) {
    return input;
  }
  const date = typeof input === "string" ? parseISO(input) : new Date(input);
  return isValid(date) ? format(date, pattern) : input;
}
