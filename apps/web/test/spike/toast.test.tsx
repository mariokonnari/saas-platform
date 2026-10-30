// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { createToastQueue, ToastRegion } from "../../src/components/toast.js";
import { setup } from "../support/dom.js";
import { toastCriteria, type ToastSubject } from "./criteria/toast.js";
import { naiveToast } from "./naive/naive-toast.js";
import { axeChecks, spikeSuite } from "./suite.js";

function ownToast(): ToastSubject {
  const queue = createToastQueue();
  return {
    element: <ToastRegion queue={queue} />,
    reset: () => queue.getSnapshot().forEach((toast) => queue.close(toast.id)),
    notify: (title, timeout) => {
      queue.add({ title }, timeout === undefined ? {} : { timeout });
    },
  };
}

const wrapper = ownToast();

spikeSuite({
  component: "Toast (our own)",
  criteria: toastCriteria,
  wrapper,
  naive: naiveToast(),
  naiveFails: [
    "has a labelled landmark region before any toast exists",
    "announces into a live region that already exists",
    "pauses its timer on hover and on focus",
    "is reached with F6",
  ],
});

axeChecks({
  component: "Toast (our own)",
  render: async () => {
    const subject = ownToast();
    setup(subject.element);
    subject.notify("Project saved");
    await screen.findByText("Project saved");
  },
});
