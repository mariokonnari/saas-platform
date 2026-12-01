// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Alert } from "../../src/components/alert.js";
import { createToastQueue, ToastRegion } from "../../src/components/toast.js";
import { setup } from "../support/dom.js";

// A long word wraps inside its box (projects stop 6). The real-browser pass at 390 px found the success Alert "The project Harbour-xxx…
// is created." running past the Alert's right edge and cut at the window: the message's column had neither `min-w-0` (a flex child does not
// shrink below its content without it) nor `wrap-anywhere` (a word with no break point never wraps without it). The toast had the same
// column. jsdom has no layout, so this file holds the CLASSES; the browser pass (e2e/accessibility.spec.ts, the project screens at 390 px)
// holds the result, and failed before the fix with axe's `elmPartiallyObscured` on that paragraph.

const LONG = `Harbour-${"x".repeat(60)}`;
const classesOf = (element: Element | null) => (element?.className ?? "").split(" ");

describe("a long word wraps", () => {
  it("in an Alert: the message's column can shrink and breaks anywhere", () => {
    setup(<Alert tone="success">{`The project ${LONG} is created.`}</Alert>);
    const column = screen.getByText(`The project ${LONG} is created.`).parentElement;
    expect(classesOf(column)).toEqual(expect.arrayContaining(["min-w-0", "wrap-anywhere"]));
  });

  it("in a toast: the same", () => {
    const queue = createToastQueue();
    setup(<ToastRegion queue={queue} />);
    act(() => void queue.add({ title: `The project ${LONG} is deleted.` }, { timeout: 0 }));
    const column = screen.getByText(`The project ${LONG} is deleted.`).parentElement;
    expect(classesOf(column)).toEqual(expect.arrayContaining(["min-w-0", "wrap-anywhere"]));
  });
});
