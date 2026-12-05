import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("axios", () => ({ default: { get: vi.fn(), post: vi.fn() } }));

import axios from "axios";
import Vue from "vue";
import Vuetify from "vuetify";
import VueI18n from "vue-i18n";
import { mount } from "@vue/test-utils";
import en from "@/locales/en.json";
import fr from "@/locales/fr.json";
import formatDate from "@/filters/formatDate";
import { generalMixin } from "@/mixins/generalMixin";
import Resolve from "@/views/Resolve.vue";
import Review from "@/views/Review.vue";

Vue.use(Vuetify);
Vue.use(VueI18n);
Vue.filter("formatDate", formatDate);

// stands in for vue-i18n with the English messages
const i18n = {
  $te: (key) => key in en,
  $t: (key, values = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => values[name]),
};

describe("flagReasonLabel", () => {
  it("gives a reason's short label", () => {
    expect(generalMixin.methods.flagReasonLabel.call(i18n, "golden-record-move-tie")).toBe("Move tie");
  });

  it("falls back to the code for a reason it doesn't know", () => {
    expect(generalMixin.methods.flagReasonLabel.call(i18n, "something-new")).toBe("something-new");
  });
});

describe("flagReasonDetail", () => {
  const ctx = (nickname = {}) => ({
    ...i18n,
    nickname,
    cridDisplay: (crid) => `nick-${nickname[crid]}`,
  });
  const flag = (reason, record = { id: "B", source: "OpenMRS", source_id: "src-B" }) => ({ reason, record, from: "G1", to: "G2" });

  it("names the record by source and a CR ID on the page by its nickname", () => {
    const detail = Resolve.methods.flagReasonDetail.call(ctx({ G1: "Copper" }), flag("golden-record-member-moved"));
    expect(detail).toBe("OpenMRS src-B moved from CR ID nick-Copper to CR ID G2.");
  });

  it("falls back to the record's id when it couldn't be described", () => {
    const detail = Resolve.methods.flagReasonDetail.call(ctx(), flag("broken-match-prevents-merge", { id: "B" }));
    expect(detail).toBe("This record would have moved to CR ID G2, but a reviewer broke its match with B.");
  });

  it("is empty for a reason it doesn't know", () => {
    expect(Resolve.methods.flagReasonDetail.call(ctx(), flag("something-new"))).toBe("");
  });
});

describe("Actions Required list", () => {
  beforeEach(() => axios.get.mockReset());

  it("shows a flagged record's reason in place of its tag's", async () => {
    axios.get.mockResolvedValue({ data: [
      { id: "A", reason: "Conflict On Match", flagReason: "golden-record-move-tie" },
      { id: "C", reason: "Potential Matches" },
    ] });
    const ctx = { ...i18n, flagReasonLabel: generalMixin.methods.flagReasonLabel };
    Review.methods.getReviews.call(ctx);
    await vi.waitFor(() => expect(ctx.reviews).toBeDefined());

    expect(ctx.reviews.map((review) => review.reason)).toEqual(["Move tie", "Potential Matches"]);
  });
});

// the codes the server's FLAG_REASONS can record
const REASONS = [
  "confirmed-record-matches-elsewhere",
  "golden-record-member-moved",
  "golden-record-member-split",
  "broken-match-prevents-merge",
  "golden-record-move-tie",
];

describe.each(["en", "fr"])("flag reason text in %s", (locale) => {
  const vm = new Vue({
    i18n: new VueI18n({ locale, messages: { en, fr } }),
    mixins: [generalMixin],
    data: () => ({ nickname: {}, useNickname: true, includeCRID: false }),
    methods: { flagReasonDetail: Resolve.methods.flagReasonDetail, cridDisplay: Resolve.methods.cridDisplay },
  });

  it.each(REASONS)("has a label and a complete sentence for %s", (reason) => {
    expect(vm.flagReasonLabel(reason)).not.toBe(reason);
    const detail = vm.flagReasonDetail({ reason, record: { id: "B", source: "OpenMRS", source_id: "src-B" }, from: "G1", to: "G2" });
    expect(detail).not.toBe("");
    expect(detail).not.toMatch(/\{|undefined/);
  });
});

describe("flag reason CR IDs follow the page's naming options", () => {
  const vm = new Vue({
    i18n: new VueI18n({ locale: "en", messages: { en } }),
    data: () => ({ nickname: { G1: "Copper" }, useNickname: true, includeCRID: false }),
    methods: { flagReasonDetail: Resolve.methods.flagReasonDetail, cridDisplay: Resolve.methods.cridDisplay },
  });
  const detail = () => vm.flagReasonDetail({ reason: "golden-record-member-moved", record: { id: "B" }, from: "G1", to: "G2" });

  it("adds the real CR ID when asked to", () => {
    vm.useNickname = true;
    vm.includeCRID = true;
    expect(detail()).toBe("B moved from CR ID Copper (G1) to CR ID G2.");
  });

  it("uses real CR IDs when nicknames are off", () => {
    vm.useNickname = false;
    vm.includeCRID = false;
    expect(detail()).toBe("B moved from CR ID G1 to CR ID G2.");
  });
});

describe("resolve page full-view cards", () => {
  const rows = [
    { id: "A", uid: "G1", source: "OpenMRS", source_id: "src-A", scores: { "src-B": 10 }, matchTypes: {},
      flagReasons: [{ reason: "golden-record-member-moved", record: { id: "B", source: "OpenMRS", source_id: "src-B" },
        from: "G1", to: "G2", date: "2026-12-04T15:36:02-05:00" }] },
    // as an older server sends it, without flagReasons
    { id: "B", uid: "G2", source: "OpenMRS", source_id: "src-B", scores: { "src-A": 10 }, matchTypes: {} },
  ];

  it("show a record's flag reasons, and no section for a record without any", async () => {
    axios.get.mockResolvedValue({ data: JSON.parse(JSON.stringify(rows)) });
    const wrapper = mount(Resolve, {
      vuetify: new Vuetify(),
      i18n: new VueI18n({ locale: "en", messages: { en } }),
      mocks: { $store: { state: { progress: {}, alert: {}, clients: [] } }, $route: { params: { clientId: "A" }, query: {} } },
    });
    await vi.waitFor(() => expect(wrapper.vm.resolves.length).toBe(2));
    wrapper.vm.showCard = { "src-A": true, "src-B": true };
    await wrapper.vm.$nextTick();

    const flagged = wrapper.find('[id="OpenMRSsrc-A"]').text();
    expect(flagged).toContain("Flag reasons");
    expect(flagged).toContain("Group member moved");
    expect(flagged).toMatch(/OpenMRS src-B moved from CR ID \w+ to CR ID \w+\./);
    expect(wrapper.find('[id="OpenMRSsrc-B"]').text()).not.toContain("Flag reasons");
  });
});
