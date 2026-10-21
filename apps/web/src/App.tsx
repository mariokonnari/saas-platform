import { useEffect, useState } from "react";
import { fetchHealth } from "./health.js";

type ApiStatus = "checking" | "ok" | "unreachable";

// A placeholder page. No styling and no design decisions: those belong to the design-foundation step
// (CLAUDE.md rule 11; docs/design-principles.md does not exist yet).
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
    <main>
      <h1>SaaS platform</h1>
      <p>Scaffold placeholder. No features yet.</p>
      <p>API status: {status}</p>
    </main>
  );
}
