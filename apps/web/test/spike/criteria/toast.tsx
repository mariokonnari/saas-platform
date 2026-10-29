import { act, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Toast criteria (brief, "Sub-step d2"). The subject is a toast region that already holds no toast, and a
// function that adds one. The two criteria about the live region are the ones that decide between the
// library toast and our own (the rule committed before the spike).

export interface ToastSubject {
  element: ReactElement;
  /** Removes every toast: the queue of a subject outlives a render, so each criterion starts clean. */
  reset: () => void;
  /** Adds a toast with this title. `timeout` is in milliseconds. */
  notify: (title: string, timeout?: number) => void;
}

const region = () => screen.queryByRole("region", { name: /notifications/i });
const liveRegion = () => region()?.querySelector("[aria-live]") ?? null;

function startClean(subject: ToastSubject) {
  subject.reset();
  return setup(subject.element);
}

async function add(subject: ToastSubject, title: string, timeout?: number) {
  await act(async () => subject.notify(title, timeout));
}

/** Waits in real time inside act, so React state updates caused by a timer are flushed. */
async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export const toastCriteria: Criterion<ToastSubject>[] = [
  {
    name: "has a labelled landmark region before any toast exists",
    async run(subject) {
      startClean(subject);
      expect(region(), "a region named Notifications, with no toast yet").not.toBeNull();
    },
  },
  {
    name: "announces into a live region that already exists",
    async run(subject) {
      startClean(subject);
      const before = liveRegion();
      expect(before, "an aria-live element, with no toast yet").not.toBeNull();
      await add(subject, "Project saved");
      const text = await screen.findByText("Project saved");
      expect(before!.isConnected).toBe(true);
      expect(before!.contains(text), "the toast text is inside the live region from before").toBe(
        true,
      );
    },
  },
  {
    name: "has a labelled dismiss button that removes the toast",
    async run(subject) {
      const { user } = startClean(subject);
      await add(subject, "Project saved");
      await screen.findByText("Project saved");
      await user.click(screen.getByRole("button", { name: /dismiss|close/i }));
      expect(screen.queryByText("Project saved")).toBeNull();
    },
  },
  {
    name: "pauses its timer on hover and on focus",
    async run(subject) {
      // Real timers and short timeouts: fake timers do not mix with React's async act.
      const { user } = startClean(subject);

      // Hover: the toast outlives its timeout while the pointer is over it, and goes after it leaves.
      await add(subject, "Hovered", 300);
      await user.hover(screen.getByText("Hovered"));
      await wait(700);
      expect(screen.queryByText("Hovered"), "still there while hovered").not.toBeNull();
      await user.unhover(screen.getByText("Hovered"));
      await wait(700);
      expect(screen.queryByText("Hovered"), "gone after the pointer left").toBeNull();

      // Focus: the same while a control inside the toast has focus.
      await add(subject, "Focused", 300);
      act(() => screen.getByRole("button", { name: /dismiss|close/i }).focus());
      await wait(700);
      expect(screen.queryByText("Focused"), "still there while focused").not.toBeNull();
      act(() => (document.activeElement as HTMLElement).blur());
      await wait(700);
      expect(screen.queryByText("Focused"), "gone after focus left").toBeNull();
    },
  },
  {
    name: "is reached with F6",
    async run(subject) {
      const { user } = startClean(subject);
      await add(subject, "Project saved");
      await screen.findByText("Project saved");
      await user.keyboard("{F6}");
      expect(region()!.contains(document.activeElement)).toBe(true);
    },
  },
];
