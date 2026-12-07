import { describe, expect, it, vi } from "vitest";

vi.mock("axios", () => ({ default: { get: vi.fn(), post: vi.fn() } }));

import Resolve from "@/views/Resolve.vue";

describe("isPotentialMatchOnSameCRID", () => {
  const row = (id, uid, ouid = uid) => ({ id, source_id: `src-${id}`, uid, ouid });
  const check = (opened, item) => {
    const ctx = { resolves: [opened, item], $route: { params: { clientId: opened.id } } };
    return Resolve.methods.isPotentialMatchOnSameCRID.call(ctx, item);
  };
  const opened = (matchType, uid = "G1", ouid = uid) => ({ ...row("A", uid, ouid), matchTypes: { "src-B": matchType } });

  it("marks a potential match on the opened record's CR ID", () => {
    expect(check(opened("potential"), row("B", "G1"))).toBe(true);
  });

  it("doesn't mark an auto match on the same CR ID", () => {
    expect(check(opened("auto"), row("B", "G1"))).toBe(false);
  });

  it("doesn't mark a potential match on another CR ID", () => {
    expect(check(opened("potential"), row("B", "G2"))).toBe(false);
  });

  it("doesn't mark the records once the reviewer has moved either of them", () => {
    expect(check(opened("potential"), row("B", "G2", "G1"))).toBe(false);
    expect(check(opened("potential", "G2", "G1"), row("B", "G1"))).toBe(false);
  });

  it("doesn't mark anything when the server gave no match types", () => {
    expect(check(row("A", "G1"), row("B", "G1"))).toBe(false);
  });
});
