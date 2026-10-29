import type { ReactNode } from "react";
import {
  Button,
  Dialog as AriaDialog,
  DialogTrigger,
  Heading,
  Modal,
  ModalOverlay,
} from "react-aria-components";
import { Button as ActionButton } from "./button.js";
import { dangerTriggerClass, modalClass, overlayClass, triggerClass } from "./classes.js";

export interface AppDialogProps {
  /** The text of the button that opens the dialog. */
  triggerLabel: string;
  /** The dialog's accessible name, shown as its heading. */
  title: string;
  children: ReactNode;
  /**
   * A destructive confirmation is an `alertdialog`: it is announced as needing a decision, and a click
   * outside does not dismiss it.
   */
  destructive?: boolean;
  closeLabel?: string;
  /**
   * The action the dialog asks about. A destructive dialog confirms a destructive action (design principles R5):
   * the trigger is a danger button, the confirm button is a danger Button, and focus starts on the close
   * button, the safe choice (React Aria's default, which a plain dialog keeps, is the dialog itself). Without it the dialog only informs and has a close button.
   */
  confirm?: { label: string; onConfirm: () => void };
}

/**
 * A modal dialog (React Aria). It traps focus, closes on Escape, returns focus to its trigger and makes the
 * page behind it inert. The wrapper only adds the look and the destructive variant.
 */
export function AppDialog({
  triggerLabel,
  title,
  children,
  destructive = false,
  closeLabel = "Close",
  confirm,
}: AppDialogProps) {
  return (
    <DialogTrigger>
      <Button className={destructive ? dangerTriggerClass : triggerClass}>{triggerLabel}</Button>
      <ModalOverlay isDismissable={!destructive} className={overlayClass}>
        <Modal className={modalClass}>
          <AriaDialog role={destructive ? "alertdialog" : "dialog"} className="flex flex-col gap-4">
            {({ close }) => (
              <>
                <Heading slot="title" className="text-heading-sm">
                  {title}
                </Heading>
                <div className="text-body text-muted">{children}</div>
                <div className="flex justify-end gap-2">
                  <Button className={triggerClass} onPress={close} autoFocus={destructive}>
                    {closeLabel}
                  </Button>
                  {confirm === undefined ? null : (
                    <ActionButton
                      variant={destructive ? "danger" : "primary"}
                      onClick={() => {
                        close();
                        confirm.onConfirm();
                      }}
                    >
                      {confirm.label}
                    </ActionButton>
                  )}
                </div>
              </>
            )}
          </AriaDialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>
  );
}
