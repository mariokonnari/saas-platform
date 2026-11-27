import { createContext, useContext, useState, type ReactNode } from "react";
import { createToastQueue, ToastRegion, type ToastQueue } from "../components/toast.js";

// The app's toasts (projects stop 4: the first screen that needs one, a delete that leaves the page it was on). The design principles
// (section 5) chose our own toast over React Aria's because its region is in the page from the first render, empty, so a screen reader
// announces a toast added to it; that only holds if the region is mounted ONCE, near the root, and never with the page that adds the
// toast. So: one queue per app, made here, and the region beside the router; a screen asks `useToasts()` for the queue and adds to it.
// A toast says what happened in words. It never carries the only way to do something (it closes by itself after 5 seconds).

const ToastContext = createContext<ToastQueue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [queue] = useState(createToastQueue);
  return (
    <ToastContext.Provider value={queue}>
      {children}
      <ToastRegion queue={queue} />
    </ToastContext.Provider>
  );
}

export function useToasts(): ToastQueue {
  const queue = useContext(ToastContext);
  if (queue === null) throw new Error("useToasts is used outside the ToastProvider");
  return queue;
}
