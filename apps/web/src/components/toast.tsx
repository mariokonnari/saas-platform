import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toastClass, toastDismissClass, toastRegionClass } from "./classes.js";

// Our own toast, not React Aria's. The spike (test/spike/toast-library.test.tsx) shows the library's
// ToastRegion renders nothing until the first toast exists, so its landmark and its alert mount together
// with the message. Our region and its live region are always in the page, and a toast is added inside
// them: that is what lets a screen reader announce it (the criterion committed before the spike).

export interface ToastContent {
  title: string;
  description?: string;
}

export interface Toast extends ToastContent {
  id: number;
  /** Milliseconds before it closes by itself. 0 keeps it until it is dismissed. */
  timeout: number;
}

export interface ToastQueue {
  /** Adds a toast and returns its id. The default timeout is 5 seconds. */
  add(content: ToastContent, options?: { timeout?: number }): number;
  close(id: number): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly Toast[];
}

export const DEFAULT_TOAST_TIMEOUT_MS = 5000;

export function createToastQueue(): ToastQueue {
  let toasts: readonly Toast[] = [];
  let nextId = 1;
  const listeners = new Set<() => void>();
  const publish = (next: readonly Toast[]) => {
    toasts = next;
    for (const listener of listeners) listener();
  };
  return {
    add(content, options = {}) {
      const id = nextId++;
      publish([
        ...toasts,
        { ...content, id, timeout: options.timeout ?? DEFAULT_TOAST_TIMEOUT_MS },
      ]);
      return id;
    },
    close(id) {
      publish(toasts.filter((toast) => toast.id !== id));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => toasts,
  };
}

/**
 * Counts a toast's time down, and stops counting while `paused`. The time already spent is kept, so a
 * toast that was hovered for a minute still has what was left of its timeout when the pointer leaves.
 */
function useCountdown(timeout: number, paused: boolean, onDone: () => void) {
  const remaining = useRef(timeout);
  const startedAt = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    if (timeout === 0 || paused) return;
    startedAt.current = Date.now();
    const timer = setTimeout(() => done.current(), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
    };
  }, [timeout, paused]);
}

function ToastView({
  toast,
  paused,
  dismissLabel,
  onClose,
}: {
  toast: Toast;
  paused: boolean;
  dismissLabel: string;
  onClose: (id: number) => void;
}) {
  const close = useCallback(() => onClose(toast.id), [onClose, toast.id]);
  useCountdown(toast.timeout, paused, close);
  return (
    <li
      className={toastClass}
      onKeyDown={(event) => {
        if (event.key === "Escape") close();
      }}
    >
      {/* A long word wraps inside the toast (projects stop 6, as the Alert). */}
      <div className="flex min-w-0 flex-col wrap-anywhere">
        <p className="text-body font-medium">{toast.title}</p>
        {toast.description === undefined ? null : (
          <p className="text-small text-muted">{toast.description}</p>
        )}
      </div>
      <button type="button" className={toastDismissClass} onClick={close}>
        {dismissLabel}
      </button>
    </li>
  );
}

/**
 * Mount this once, near the root, and keep it mounted. The landmark (`region` with a name) and the polite
 * live region inside it exist from the first render, empty. F6 moves focus to the landmark when there is a
 * toast to reach; Escape closes the toast that holds focus; hover and focus pause every timer.
 */
export function ToastRegion({
  queue,
  label = "Notifications",
  dismissLabel = "Dismiss",
}: {
  queue: ToastQueue;
  label?: string;
  dismissLabel?: string;
}) {
  const toasts = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const region = useRef<HTMLElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const hasToasts = toasts.length > 0;

  useEffect(() => {
    if (!hasToasts) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "F6") {
        event.preventDefault();
        region.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hasToasts]);

  return (
    <section
      ref={region}
      aria-label={label}
      tabIndex={-1}
      className={toastRegionClass}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div aria-live="polite" aria-atomic="false">
        <ol className="flex flex-col gap-2">
          {toasts.map((toast) => (
            <ToastView
              key={toast.id}
              toast={toast}
              paused={hovered || focused}
              dismissLabel={dismissLabel}
              onClose={queue.close}
            />
          ))}
        </ol>
      </div>
    </section>
  );
}
