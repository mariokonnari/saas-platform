import {
  Button,
  Label,
  ListBox,
  ListBoxItem,
  Popover,
  Select,
  SelectValue,
} from "react-aria-components";
import { itemClass, labelClass, popoverClass, selectTriggerClass } from "./classes.js";

export interface SelectOption {
  id: string;
  label: string;
  isDisabled?: boolean;
}

export interface AppSelectProps {
  label: string;
  options: readonly SelectOption[];
  /** The form field name. React Aria renders a hidden native select with it, so a form submits the value. */
  name?: string;
  placeholder?: string;
  defaultSelectedKey?: string;
  /**
   * The selected option, CONTROLLED by the caller (projects stop 5: the audit filters, whose values live in the address). Give either this
   * or `defaultSelectedKey`, not both: with this, the Select shows what the caller says, so a value changed elsewhere (Back, "Clear
   * filters") is shown without remounting the Select and losing focus.
   */
  selectedKey?: string;
  onSelectionChange?: (id: string) => void;
}

/** A select (React Aria): button, listbox popover, keyboard navigation and typeahead. */
export function AppSelect({
  label,
  options,
  name,
  placeholder,
  defaultSelectedKey,
  selectedKey,
  onSelectionChange,
}: AppSelectProps) {
  if (selectedKey !== undefined && defaultSelectedKey !== undefined)
    throw new Error(
      "An AppSelect is controlled (selectedKey) or not (defaultSelectedKey), not both.",
    );
  return (
    <Select
      className="flex flex-col gap-1"
      {...(name === undefined ? {} : { name })}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(defaultSelectedKey === undefined ? {} : { defaultSelectedKey })}
      {...(selectedKey === undefined ? {} : { selectedKey })}
      {...(onSelectionChange === undefined
        ? {}
        : { onSelectionChange: (key) => onSelectionChange(String(key)) })}
    >
      <Label className={labelClass}>{label}</Label>
      <Button className={selectTriggerClass}>
        <SelectValue />
        <span aria-hidden="true">▾</span>
      </Button>
      <Popover className={popoverClass}>
        <ListBox className="flex flex-col">
          {options.map((option) => (
            <ListBoxItem
              key={option.id}
              id={option.id}
              textValue={option.label}
              isDisabled={option.isDisabled ?? false}
              className={itemClass}
            >
              {option.label}
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}
