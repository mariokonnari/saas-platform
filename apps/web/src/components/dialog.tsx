import type { ReactNode } from "react";
import {
  Button,
  Dialog as AriaDialog,
  DialogTrigger,
  Heading,
  Modal,
  ModalOverlay,
} from "react-aria-components";
import { modalClass, overlayClass, triggerClass } from "./classes.js";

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
}: AppDialogProps) {
  return (
    <DialogTrigger>
      <Button className={triggerClass}>{triggerLabel}</Button>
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
                  <Button className={triggerClass} onPress={close}>
                    {closeLabel}
                  </Button>
                </div>
              </>
            )}
          </AriaDialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>
  );
}
