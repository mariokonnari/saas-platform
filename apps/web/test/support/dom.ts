// Shared setup for the component tests (decision note N97). Every test file that imports this one must start
// with the `// @vitest-environment jsdom` docblock: the base environment stays node.
//
// No polyfill is installed. The spike tried stand-ins for ResizeObserver and scrollIntoView (the two APIs
// that React Aria feature-detects) and found that jsdom 30.1.3 with react-aria-components 1.22.1 passes
// every test without them; what jsdom cannot do is layout, so sizes and positions are always zero.
import { cleanup, render, type RenderResult } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach } from "vitest";

afterEach(cleanup);

/** Renders an element and returns a user-event instance that shares the document. */
export function setup(ui: ReactElement): RenderResult & { user: UserEvent } {
  const user = userEvent.setup();
  const view = render(ui);
  return { user, ...view };
}
