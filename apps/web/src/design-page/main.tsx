import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/index.css";
import tokens from "../styles/tokens.css?raw";
import utilities from "../styles/utilities.css?raw";
import { DesignPage } from "./DesignPage.js";

// The entry of the dev-only /design page (decision note N99). Not part of the production build: Vite builds
// only index.html, the dev server serves /design from design.html with its own HTML fallback (no plugin), and
// test/design/design-page-build.test.ts builds the app and scans the output for this page.
const container = document.getElementById("root");
if (container === null) throw new Error("the page has no #root element");

createRoot(container).render(
  <StrictMode>
    <DesignPage tokens={tokens} utilities={utilities} />
  </StrictMode>,
);
