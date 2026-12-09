import { describe, expect, test } from "bun:test";
import type { AdminEventType } from "../../web/src/lib/api";
import {
  activeEventTypeFilterCount,
  emptyEventTypeFilters,
  isFilteringEventTypes,
  matchesEventTypeFilters,
} from "../../web/src/lib/event-type-filters";

const eventType = (patch: Partial<AdminEventType>) => ({
  title: "TourGrid onboarding",
  slug: "tourgrid-onboarding",
  description: "Kickoff for new franchisees",
  mode: "group",
  hosts: [{ userId: "u1", role: "required", weight: 100, name: "Kai Kaapro", email: "kai@example.com" }],
  ...patch,
}) as unknown as AdminEventType;

describe("event type filters", () => {
  test("matches everything when no filter is set", () => {
    expect(matchesEventTypeFilters(eventType({}), emptyEventTypeFilters)).toBe(true);
    expect(isFilteringEventTypes(emptyEventTypeFilters)).toBe(false);
  });

  test("searches title, slug, description and hosts, case-insensitively, by every term", () => {
    const match = (search: string) => matchesEventTypeFilters(eventType({}), { ...emptyEventTypeFilters, search });
    expect(match("tourgrid")).toBe(true);
    expect(match("ONBOARDING kai")).toBe(true);
    expect(match("franchisees")).toBe(true);
    expect(match("kai@example")).toBe(true);
    expect(match("tourgrid demo")).toBe(false);
  });

  test("filters by mode and host", () => {
    const et = eventType({});
    expect(matchesEventTypeFilters(et, { ...emptyEventTypeFilters, mode: "group" })).toBe(true);
    expect(matchesEventTypeFilters(et, { ...emptyEventTypeFilters, mode: "solo" })).toBe(false);
    expect(matchesEventTypeFilters(et, { ...emptyEventTypeFilters, hostUserId: "u1" })).toBe(true);
    expect(matchesEventTypeFilters(et, { ...emptyEventTypeFilters, hostUserId: "u2" })).toBe(false);
  });

  test("counts only sheet filters as active", () => {
    expect(activeEventTypeFilterCount({ search: "x", mode: "solo", hostUserId: "u1" })).toBe(2);
    expect(isFilteringEventTypes({ ...emptyEventTypeFilters, search: " x " })).toBe(true);
  });
});
