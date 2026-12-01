import { beforeEach, describe, expect, it, vi } from "vitest";
import { shallowMount } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  cookies: {}
}));
vi.mock("axios", () => ({ default: { get: mocks.get } }));
vi.mock("vue-cookies", () => ({ default: { get: name => mocks.cookies[name] || null } }));

import App from "@/App.vue";

const COUNT_PATHS = ["/ocrux/match/count-match-issues", "/ocrux/match/count-new-auto-matches"];

const mountApp = () => shallowMount(App, {
  mocks: {
    $store: {
      state: {
        auth: { token: "", userID: "", username: "", role: "" },
        alert: {},
        progress: {},
        denyAccess: true,
        clients: [],
        totalMatchIssues: 0,
        totalAutoMatches: 0
      }
    },
    $t: key => key,
    $i18n: { locale: "en" }
  },
  stubs: ["router-view", "router-link"]
});
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const requested = () => mocks.get.mock.calls.map(([path]) => path);

describe("App", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.get.mockResolvedValue({ data: {} });
    mocks.cookies = {};
  });

  it("does not request the match counts before anyone has logged in", async () => {
    mountApp();
    await flush();
    expect(requested()).toEqual([]);
  });

  it("requests the match counts once a stored login is confirmed", async () => {
    mocks.cookies = { token: "a-token", userID: "user-1", username: "root" };
    mountApp();
    await flush();
    expect(requested()).toEqual(expect.arrayContaining(["/ocrux/isTokenActive/", ...COUNT_PATHS]));
  });

  it("does not request the match counts when the stored login has expired", async () => {
    mocks.cookies = { token: "a-token", userID: "user-1", username: "root" };
    mocks.get.mockImplementation(path => (path === "/ocrux/isTokenActive/" ? Promise.reject(new Error("401")) : Promise.resolve({ data: {} })));
    mountApp();
    await flush();
    expect(requested()).toEqual(["/ocrux/isTokenActive/"]);
  });
});
