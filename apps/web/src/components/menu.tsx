import { Button, Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { itemClass, popoverClass, triggerClass } from "./classes.js";

export interface MenuAction {
  id: string;
  label: string;
  isDisabled?: boolean;
}

export interface AppMenuProps {
  /** The text of the button that opens the menu. */
  label: string;
  actions: readonly MenuAction[];
  /** Called once with the id of the chosen action. */
  onAction: (id: string) => void;
}

/** An actions menu (React Aria): arrow keys, typeahead, disabled items skipped, Escape returns focus. */
export function AppMenu({ label, actions, onAction }: AppMenuProps) {
  return (
    <MenuTrigger>
      <Button className={triggerClass}>{label}</Button>
      <Popover className={popoverClass}>
        <Menu className="flex flex-col" onAction={(key) => onAction(String(key))}>
          {actions.map((action) => (
            <MenuItem
              key={action.id}
              id={action.id}
              textValue={action.label}
              isDisabled={action.isDisabled ?? false}
              className={itemClass}
            >
              {action.label}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
