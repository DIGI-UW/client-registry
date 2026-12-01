import { describe, expect, it, vi } from "vitest";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));

import { generalMixin } from "@/mixins/generalMixin";
import Client from "@/views/Client.vue";

const CLIENTID = "http://openclientregistry.org/fhir/clientid";

describe("getSubmittingSystems", () => {
  const ctx = {
    $store: { state: { clients: [{ id: "openmrs", displayName: "OpenMRS" }, { id: "dhis2", displayName: "DHIS2" }] } },
    getClientDisplayName: generalMixin.methods.getClientDisplayName
  };
  const systems = source => generalMixin.methods.getSubmittingSystems.call(ctx, source);

  it("names every system that submitted a record, once each", () => {
    const record = {
      meta: {
        tag: [
          { system: CLIENTID, code: "openmrs" },
          { system: "http://openclientregistry.org/fhir/matchIssues", code: "potentialMatches" },
          { system: CLIENTID, code: "dhis2" },
          { system: CLIENTID, code: "openmrs" }
        ]
      }
    };
    expect(systems(record)).toBe("OpenMRS, DHIS2");
  });

  it("accepts a list of client ids or a single one, showing an unknown id as it is", () => {
    expect(systems(["dhis2", "lab"])).toBe("DHIS2, lab");
    expect(systems("openmrs")).toBe("OpenMRS");
    expect(systems(undefined)).toBe("");
  });

  it.each([
    ["no tags", { resourceType: "Patient", id: "1", meta: { versionId: "1" } }],
    ["no meta", { resourceType: "Patient", id: "1" }]
  ])("names no system for a record with %s", (label, record) => {
    expect(systems(record)).toBe("");
  });
});

describe("Client extensionValue", () => {
  const ctx = { ...Client.methods };
  const value = ext => Client.methods.extensionValue.call(ctx, ext);

  it.each([
    [{ valueString: "a" }, "a"],
    [{ valueBoolean: false }, "false"],
    [{ valueInteger: 0 }, "0"],
    [{ valueCodeableConcept: { coding: [{ code: "c", display: "Code" }] } }, "Code"],
    [{ valueReference: { reference: "Patient/1" } }, "Patient/1"],
    [{ valuePeriod: { start: "2020-01-01" } }, "2020-01-01"],
    [{ valueQuantity: { value: 0, unit: "kg" } }, "0 kg"],
    [{ valueAddress: { text: "1 Main St, Town" } }, "1 Main St, Town"],
    [{ extension: [{ valueString: "a" }, { valueCode: "b" }] }, "a, b"]
  ])("renders %j as %j", (ext, expected) => {
    expect(value(ext)).toBe(expected);
  });

  it("renders an address most specific part first, starting with its own extensions", () => {
    const address = {
      extension: [{ extension: [{ valueString: "Locality" }] }],
      line: ["1 Main St"],
      city: "Town",
      country: "HT"
    };
    expect(value({ valueAddress: address })).toBe("Locality, 1 Main St, Town, HT");
  });
});
