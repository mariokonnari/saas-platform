import type { FormEvent, ReactNode, Ref } from "react";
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

export interface FormDialogProps {
  /** The text of the button that opens the dialog. */
  triggerLabel: string;
  /** The dialog's accessible name, shown as its heading. */
  title: string;
  /** The form's fields and its alerts. */
  children: ReactNode;
  /** The label of the submit Button, which says the action ("Send invitation"). */
  submitLabel: string;
  /** While the request runs: the submit Button is loading (R20) and the dialog stays open. */
  pending: boolean;
  /** Open state, controlled by the screen: it closes the dialog only after a submit that succeeded. */
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** The form, for the submission hook (focus on the first invalid field after a failed submit). */
  formRef?: Ref<HTMLFormElement>;
}

/**
 * A modal dialog that holds a form (orgs-and-invites stop 6b: the invite dialog). Unlike AppDialog it does not close when its button is
 * pressed: the submit runs, and the screen closes it (`onOpenChange(false)`) only when the request succeeded, so a refusal (a 409 in
 * words) is shown inside it, next to what the person typed. Focus moves into the dialog and returns to the trigger, as AppDialog's does.
 */
export function FormDialog({
  triggerLabel,
  title,
  children,
  submitLabel,
  pending,
  isOpen,
  onOpenChange,
  onSubmit,
  formRef,
}: FormDialogProps) {
  return (
    <DialogTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
      <Button className={triggerClass}>{triggerLabel}</Button>
      <ModalOverlay isDismissable className={overlayClass}>
        <Modal className={modalClass}>
          <AriaDialog className="flex flex-col gap-4">
            {({ close }) => (
              <>
                <Heading slot="title" className="text-heading-sm">
                  {title}
                </Heading>
                <form ref={formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
                  {children}
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button className={triggerClass} onPress={close}>
                      Cancel
                    </Button>
                    <ActionButton type="submit" variant="primary" loading={pending}>
                      {submitLabel}
                    </ActionButton>
                  </div>
                </form>
              </>
            )}
          </AriaDialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>
  );
}
