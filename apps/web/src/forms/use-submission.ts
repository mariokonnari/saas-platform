import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";

// How every form of the app submits (auth stop 7a; stop 7b added rule 4b). One hook, so the rules hold on every screen:
//   1. ONE request at a time. A ref, not state, decides it: a second submit in the same tick (a double click, Enter pressed twice, Enter in
//      a field while the button is busy) sees the ref at once, before React has re-rendered. The submit Button is also `loading`
//      (aria-busy, ignores clicks, keeps focus: design principles R20), which is what a person sees.
//   2. The form is `noValidate`: the browser's own bubbles are not announced the same way everywhere and cannot be styled, so the screen
//      checks its fields and shows each error with the field (Input: aria-invalid, aria-describedby, a live region).
//   3. After a submit that FAILED, focus moves to the first invalid field, or, when no field is invalid, to the form's alert, so a
//      keyboard or screen-reader user lands on the problem. It runs after the render that shows the errors.
//   4. After a submit that SUCCEEDED:
//      a. a screen that navigates away moves nothing here (it leaves `resultRef` unattached);
//      b. a screen that stays and shows a result (forgot password, resend, change password) attaches `resultRef` to that result's Alert,
//         and focus moves to it after the render that shows it, so the result is read out even though it was not on the page before.

export interface Submission {
  pending: boolean;
  formRef: RefObject<HTMLFormElement | null>;
  alertRef: RefObject<HTMLDivElement | null>;
  /** The Alert that shows the result of a submit that succeeded and stayed on the page (rule 4b). */
  resultRef: RefObject<HTMLDivElement | null>;
  /** The form's onSubmit. `attempt` returns true when it succeeded, false when the screen now shows a problem. */
  handle(attempt: () => Promise<boolean>): (event: FormEvent<HTMLFormElement>) => void;
}

export function useSubmission(): Submission {
  const inFlight = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const alertRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const [pending, setPending] = useState(false);
  const [failures, setFailures] = useState(0);
  const [successes, setSuccesses] = useState(0);

  useEffect(() => {
    if (failures === 0) return;
    const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    (invalid ?? alertRef.current)?.focus();
  }, [failures]);

  useEffect(() => {
    if (successes === 0) return;
    resultRef.current?.focus();
  }, [successes]);

  const handle = useCallback(
    (attempt: () => Promise<boolean>) => (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (inFlight.current) return;
      inFlight.current = true;
      setPending(true);
      void attempt()
        .then(
          (succeeded) => {
            if (succeeded) setSuccesses((n) => n + 1);
            else setFailures((n) => n + 1);
          },
          () => setFailures((n) => n + 1),
        )
        .finally(() => {
          inFlight.current = false;
          setPending(false);
        });
    },
    [],
  );

  return { pending, formRef, alertRef, resultRef, handle };
}
