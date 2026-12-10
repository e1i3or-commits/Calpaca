import type { AdminEventType } from "./api";
import { matchesSearch } from "./list-search";

export type EventTypeFilters = {
  search: string;
  mode: AdminEventType["mode"] | "";
  hostUserId: string;
};

export const emptyEventTypeFilters: EventTypeFilters = { search: "", mode: "", hostUserId: "" };

export const eventTypeModeOptions: Array<{ value: EventTypeFilters["mode"]; label: string }> = [
  { value: "", label: "All modes" },
  { value: "solo", label: "Solo" },
  { value: "round_robin", label: "Round robin" },
  { value: "group", label: "Group" },
];

/** Counts the filter-sheet choices in use; the search box is shown separately. */
export function activeEventTypeFilterCount(filters: EventTypeFilters): number {
  return (filters.mode ? 1 : 0) + (filters.hostUserId ? 1 : 0);
}

export function isFilteringEventTypes(filters: EventTypeFilters): boolean {
  return filters.search.trim() !== "" || activeEventTypeFilterCount(filters) > 0;
}

/** Search covers title, slug, description and host names or emails. */
export function matchesEventTypeFilters(eventType: AdminEventType, filters: EventTypeFilters): boolean {
  if (filters.mode && eventType.mode !== filters.mode) return false;
  if (filters.hostUserId && !eventType.hosts.some((host) => host.userId === filters.hostUserId)) return false;
  return matchesSearch([
    eventType.title,
    eventType.slug,
    eventType.description,
    ...eventType.hosts.flatMap((host) => [host.name, host.email]),
  ], filters.search);
}
