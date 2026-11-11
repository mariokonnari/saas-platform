import { startApp } from "./start.js";
import "./styles/index.css";

const container = document.getElementById("root");
if (container === null) throw new Error("the page has no #root element");

startApp(container);
