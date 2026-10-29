import { useState } from "react";
import type { ToastSubject } from "../criteria/toast.js";

// The negative control for the toast: the common first attempt. A container with the live-region attribute
// that is only rendered while there is something to show, so it appears together with its first message
// (many screen readers then say nothing). It has a dismiss button, no timer pause and no keyboard route.
export function naiveToast(): ToastSubject {
  let add: (title: string) => void = () => {};
  function NaiveToastRegion() {
    const [titles, setTitles] = useState<string[]>([]);
    add = (title) => setTitles((current) => [...current, title]);
    return titles.length === 0 ? null : (
      <section aria-label="Notifications" aria-live="polite">
        {titles.map((title) => (
          <div key={title}>
            <p>{title}</p>
            <button
              type="button"
              onClick={() => setTitles((current) => current.filter((t) => t !== title))}
            >
              Dismiss
            </button>
          </div>
        ))}
      </section>
    );
  }
  return { element: <NaiveToastRegion />, reset: () => {}, notify: (title) => add(title) };
}
