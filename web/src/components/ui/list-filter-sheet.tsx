import { Button } from "@/components/ui/button";
import { ChoiceList, FormSection, choiceRowClass } from "@/components/ui/form-section";
import { Sheet } from "@/components/ui/sheet";

export type ListFilterGroup = {
  name: string;
  title: string;
  description?: string;
  /** The first option should be the "all" choice, with value "". */
  options: Array<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
};

export function activeListFilterCount(groups: ListFilterGroup[]): number {
  return groups.filter((group) => group.value !== "").length;
}

/** A Filters sheet of single-choice groups, each starting from an "all" choice. */
export function ListFilterSheet({
  open,
  groups,
  onReset,
  onClose,
}: {
  open: boolean;
  groups: ListFilterGroup[];
  onReset: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet
      open={open}
      title="Filters"
      onClose={onClose}
      footer={<>
        <Button
          variant="outline"
          disabled={activeListFilterCount(groups) === 0}
          onClick={onReset}
        >
          Reset
        </Button>
        <Button onClick={onClose}>Done</Button>
      </>}
    >
      <div className="flex flex-col gap-6">
        {groups.map((group) => (
          <FormSection key={group.name} title={group.title} description={group.description}>
            <ChoiceList>
              {group.options.map((option) => (
                <label key={option.value || "all"} className={choiceRowClass}>
                  <input
                    type="radio"
                    name={group.name}
                    checked={group.value === option.value}
                    onChange={() => group.onChange(option.value)}
                  />
                  {option.label}
                </label>
              ))}
            </ChoiceList>
          </FormSection>
        ))}
      </div>
    </Sheet>
  );
}
