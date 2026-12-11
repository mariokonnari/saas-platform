// First, before any module that defines or parses a schema: Zod without its eval probe, which the production CSP refuses (zod-config.ts).
import "./zod-config.js";
import { startApp } from "./start.js";
import "./styles/index.css";

const container = document.getElementById("root");
if (container === null) throw new Error("the page has no #root element");

startApp(container);
