// @vitest-environment jsdom
import {
  Button,
  Text,
  UNSTABLE_Toast as Toast,
  UNSTABLE_ToastContent as ToastContent,
  UNSTABLE_ToastQueue as ToastQueue,
  UNSTABLE_ToastRegion as ToastRegion,
} from "react-aria-components";
import { describe, expect, it } from "vitest";
import { failingCriteria } from "./criterion.js";
import { toastCriteria, type ToastSubject } from "./criteria/toast.js";
import { NAIVE_CONTROL_TIMEOUT_MS } from "./suite.js";
import "../support/dom.js";

// The library toast, probed with the same criteria (this file is the evidence for the toast decision; the
// UNSTABLE_ import is allowed here because it is a test, and nowhere in apps/web/src, see the lint rule).
// React Aria's ToastRegion returns null while its queue is empty (node_modules/react-aria-components,
// private/Toast.mjs), so the landmark and the `role="alert"` content mount together with the first toast.

function libraryToast(): ToastSubject {
  const queue = new ToastQueue<{ title: string }>();
  return {
    element: (
      <ToastRegion queue={queue}>
        {({ toast }) => (
          <Toast toast={toast}>
            <ToastContent>
              <Text slot="title">{toast.content.title}</Text>
            </ToastContent>
            <Button slot="close">x</Button>
          </Toast>
        )}
      </ToastRegion>
    ),
    reset: () => queue.clear(),
    notify: (title, timeout) => {
      queue.add({ title }, timeout === undefined ? {} : { timeout });
    },
  };
}

describe("Toast: the UNSTABLE_ library toast, probed with the committed criteria", () => {
  const LIVE_REGION_CRITERIA = [
    "has a labelled landmark region before any toast exists",
    "announces into a live region that already exists",
  ];

  it(
    "fails both criteria that need the live region to exist before the toast (the decisive ones)",
    async () => {
      const failing = await failingCriteria(toastCriteria, libraryToast());
      expect(failing).toEqual(expect.arrayContaining(LIVE_REGION_CRITERIA));
    },
    NAIVE_CONTROL_TIMEOUT_MS,
  );

  it(
    "passes the dismiss button and the timer pause; F6 does not reach the region in jsdom (undetermined: jsdom or library)",
    async () => {
      const failing = await failingCriteria(toastCriteria, libraryToast());
      expect(failing).toEqual([...LIVE_REGION_CRITERIA, "is reached with F6"]);
    },
    NAIVE_CONTROL_TIMEOUT_MS,
  );
});
