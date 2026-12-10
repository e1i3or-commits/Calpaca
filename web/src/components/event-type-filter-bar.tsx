import { useState } from "react";
import type { DirectoryUser } from "@/lib/api";
import {
  activeEventTypeFilterCount,
  emptyEventTypeFilters,
  eventTypeModeOptions,
  type EventTypeFilters,
} from "@/lib/event-type-filters";
import { ListSearch } from "@/components/ui/list-search";
import { ListFilterSheet } from "@/components/ui/list-filter-sheet";

export function EventTypeFilterBar({
  filters,
  users,
  onChange,
}: {
  filters: EventTypeFilters;
  users: DirectoryUser[];
  onChange: (filters: EventTypeFilters) => void;
}) {
  const [open, setOpen] = useState(false);
  const hostOptions = [
    { value: "", label: "All hosts" },
    ...[...users].sort((a, b) => a.name.localeCompare(b.name)).map((user) => ({ value: user.id, label: user.name })),
  ];

  return (
    <>
      <ListSearch
        label="Search event types"
        placeholder="Search by name, link or host"
        value={filters.search}
        onChange={(search) => onChange({ ...filters, search })}
        filterCount={activeEventTypeFilterCount(filters)}
        onOpenFilters={() => setOpen(true)}
      />
      <ListFilterSheet
        open={open}
        onClose={() => setOpen(false)}
        onReset={() => onChange({ ...emptyEventTypeFilters, search: filters.search })}
        groups={[
          {
            name: "event-type-mode",
            title: "Mode",
            description: "How hosts are assigned to a booking.",
            options: eventTypeModeOptions,
            value: filters.mode,
            onChange: (mode) => onChange({ ...filters, mode: mode as EventTypeFilters["mode"] }),
          },
          {
            name: "event-type-host",
            title: "Host",
            description: "Event types this person hosts or attends.",
            options: hostOptions,
            value: filters.hostUserId,
            onChange: (hostUserId) => onChange({ ...filters, hostUserId }),
          },
        ]}
      />
    </>
  );
}
