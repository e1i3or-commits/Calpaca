import { FilterButton } from "@/components/ui/filter-button";

/** The search box above a dashboard list, with an optional Filters button beside it. */
export function ListSearch({
  label,
  placeholder,
  value,
  onChange,
  filterCount,
  onOpenFilters,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  filterCount?: number;
  onOpenFilters?: () => void;
}) {
  return (
    <div className="flex gap-2">
      <label className="min-w-0 flex-1">
        <span className="sr-only">{label}</span>
        <input
          type="search"
          className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {onOpenFilters && <FilterButton activeCount={filterCount ?? 0} onClick={onOpenFilters} />}
    </div>
  );
}

export function NoListMatches() {
  return (
    <div role="status" className="rounded-xl border border-dashed border-border p-8 text-center">
      <p className="font-medium">No matches</p>
      <p className="mt-1 text-sm text-muted-foreground">Try another search or clear the filters.</p>
    </div>
  );
}
