import { describe, expect, it } from "vitest";
import formatDate from "@/filters/formatDate";

// Expected strings are what the views rendered with vue-moment before it was replaced,
// computed in America/New_York (see vite.config.js test.env) so date-only and offset
// handling across time zones is covered.
const views = {
  "MMMM dd yyyy HH:mm:ssxxx": "AutoMatches, CSVReport, Review",
  "do MMM yyyy h:mm:ss aaa": "Client history",
  "MMMM dd yyyy": "Resolve birth dates",
  "MMMM do yyyy": "Resolve field values"
};

const cases = [
  ["2026-11-18T15:04:05.123+03:00", ["November 18 2026 07:04:05-05:00", "18th Nov 2026 7:04:05 am", "November 18 2026", "November 18th 2026"]],
  ["2026-11-18T09:04:05+00:00", ["November 18 2026 04:04:05-05:00", "18th Nov 2026 4:04:05 am", "November 18 2026", "November 18th 2026"]],
  ["2026-01-02T03:04:05Z", ["January 01 2026 22:04:05-05:00", "1st Jan 2026 10:04:05 pm", "January 01 2026", "January 1st 2026"]],
  ["1990-05-01", ["May 01 1990 00:00:00-04:00", "1st May 1990 12:00:00 am", "May 01 1990", "May 1st 1990"]],
  ["1990-05-01T00:00:00", ["May 01 1990 00:00:00-04:00", "1st May 1990 12:00:00 am", "May 01 1990", "May 1st 1990"]],
  ["2026-11-18 15:04:05", ["November 18 2026 15:04:05-05:00", "18th Nov 2026 3:04:05 pm", "November 18 2026", "November 18th 2026"]]
];

describe("formatDate", () => {
  Object.keys(views).forEach((pattern, i) => {
    it.each(cases)(`formats %s with "${pattern}" (${views[pattern]})`, (input, expected) => {
      expect(formatDate(input, pattern)).toBe(expected[i]);
    });
  });

  it.each(["", null, undefined, "not a date", "2026-13-45"])("returns %j unchanged", (input) => {
    expect(formatDate(input, "MMMM dd yyyy")).toBe(input);
  });
});
