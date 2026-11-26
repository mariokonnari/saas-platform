// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetOrganization,
  forgetOrganizationIf,
  LAST_ORGANIZATION_KEY,
  rememberedOrganization,
  rememberOrganization,
} from "../../src/organizations/last-used.js";

// The last-used organization (orgs-and-invites stop 6a; ADR 0011 rule 8; the owner's decision N373): one key, {userId, organizationId},
// read only for the person it was written for, a value of any other shape ignored, and a storage that throws is "nothing remembered".

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the last-used organization", () => {
  it("is written as {userId, organizationId} under the one key, and read back for that person", () => {
    rememberOrganization(ME, ORG);
    expect(localStorage.length).toBe(1);
    expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY)!)).toEqual({
      userId: ME,
      organizationId: ORG,
    });
    expect(LAST_ORGANIZATION_KEY).toBe("saas.lastOrganization");
    expect(rememberedOrganization(ME)).toBe(ORG);
  });

  it("is ignored for another person", () => {
    rememberOrganization(ME, ORG);
    expect(rememberedOrganization(OTHER)).toBeNull();
  });

  it("a value of any other shape is ignored (not JSON, not an object, not two uuids, extra text)", () => {
    for (const raw of [
      "not json",
      "null",
      "42",
      JSON.stringify({ userId: ME }),
      JSON.stringify({ userId: ME, organizationId: "../auth" }),
      JSON.stringify({ userId: ME, organizationId: `${ORG}/settings` }),
    ]) {
      localStorage.setItem(LAST_ORGANIZATION_KEY, raw);
      expect(rememberedOrganization(ME), raw).toBeNull();
    }
  });

  it("nothing that is not a uuid is ever written", () => {
    rememberOrganization(ME, "not-a-uuid");
    rememberOrganization("someone", ORG);
    expect(localStorage.length).toBe(0);
  });

  it("forget removes it; forgetOrganizationIf removes it only when it names that organization", () => {
    rememberOrganization(ME, ORG);
    forgetOrganizationIf("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(rememberedOrganization(ME)).toBe(ORG);
    forgetOrganizationIf(ORG);
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    rememberOrganization(ME, ORG);
    forgetOrganization();
    expect(localStorage.length).toBe(0);
  });

  it("a storage that throws (blocked, full, private mode) means nothing remembered, and never an error", () => {
    const fail = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(fail);
    expect(() => rememberOrganization(ME, ORG)).not.toThrow();
    expect(rememberedOrganization(ME)).toBeNull();
    expect(() => forgetOrganization()).not.toThrow();
    expect(() => forgetOrganizationIf(ORG)).not.toThrow();
  });
});
