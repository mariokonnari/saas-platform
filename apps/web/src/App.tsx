import { useEffect, useState } from "react";
import { fetchHealth } from "./health.js";

type ApiStatus = "checking" | "ok" | "unreachable";

// Still a placeholder page: no product screens before the design foundation is finished. It now takes
// its look from the tokens (docs/design-principles.md), only through semantic token classes.
export function App() {
  const [status, setStatus] = useState<ApiStatus>("checking");

  useEffect(() => {
    let active = true;
    fetchHealth().then(
      () => active && setStatus("ok"),
      () => active && setStatus("unreachable"),
    );
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="mx-auto flex max-w-page flex-col gap-4 px-4 py-12">
      <h1 className="text-display">SaaS platform</h1>
      <p className="text-body text-muted">Scaffold placeholder. No features yet.</p>
      <p className="text-small border-t border-hairline pt-4 font-medium">
        API status:{" "}
        <span className={status === "unreachable" ? "text-danger" : "text-accent"}>{status}</span>
      </p>
    </main>
  );
}
