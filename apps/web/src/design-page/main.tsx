import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/index.css";
import "./identity-preview.css";
import tokens from "../styles/tokens.css?raw";
import utilities from "../styles/utilities.css?raw";
import preview from "./identity-preview.css?raw";
import { DesignPage } from "./DesignPage.js";

// The entry of the dev-only /design page (decision note N99). Not part of the production build: Vite builds
// only index.html, the dev server serves /design from design.html with its own HTML fallback (no plugin), and
// test/design/design-page-build.test.ts builds the app and scans the output for this page.
// identity-preview.css (orgs-and-invites stop 1) is imported here and nowhere else: it is applied to the page, and
// its text is passed in so the page measures exactly the rule that paints it.
const container = document.getElementById("root");
if (container === null) throw new Error("the page has no #root element");

createRoot(container).render(
  <StrictMode>
    <DesignPage tokens={tokens} utilities={utilities} preview={preview} />
  </StrictMode>,
);
