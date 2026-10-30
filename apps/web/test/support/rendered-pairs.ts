import { DERIVED_STATES, PAIRS } from "../../src/design/pairs.js";
import { parseDeclarations, semanticTokens } from "../../src/design/contrast.js";
import { readStyle } from "./tailwind.js";

// The contrast test checks a table of pairs. This reads the classes of RENDERED elements and checks that every
// colour combination a component actually uses is in that table: the text colour on its background, in each
// state, and the colour of a border against what is outside it. A combination nobody classified is reported,
// so a component cannot quietly use a pair the contrast test never looked at (the known gap in the design
// principles, section 3). It reads class names only: it cannot see layout, an image or forced-colors mode.
//
// A state is the variant prefix of a class (`hovered:`, `disabled:`, `actionable:pressed:`). Each prefix is one
// state; an element's value in a state is its class with that prefix, or else its value with no prefix.

const TOKENS = semanticTokens(parseDeclarations(readStyle("tokens.css")));
const FALLBACK_TEXT = "text";
const FALLBACK_BACKGROUND = "surface";

type ByState = Map<string, string>;

const derivedName = (token: string, percent: string | undefined): string => {
  if (percent === undefined) return token;
  const state = DERIVED_STATES.find((s) => s.token === token && String(s.percent) === percent);
  return state?.name ?? `${token}/${percent}`;
};

/** The text colour, background and border colour of an element, by state. */
function readClasses(element: Element): { text: ByState; background: ByState; border: ByState } {
  const text: ByState = new Map();
  const background: ByState = new Map();
  const border: ByState = new Map();
  const names = TOKENS.join("|");
  for (const token of (element.getAttribute("class") ?? "").split(/\s+/)) {
    if (token === "") continue;
    const parts = token.split(":");
    const utility = parts.pop()!;
    const state = parts.join(":");
    const t = new RegExp(`^text-(${names})$`).exec(utility);
    if (t) text.set(state, t[1]!);
    const bg = new RegExp(`^bg-(${names})(?:/(\\d+))?$`).exec(utility);
    if (bg) background.set(state, derivedName(bg[1]!, bg[2]));
    const b = new RegExp(`^border-(${names}|transparent)$`).exec(utility);
    if (b) border.set(state, b[1]!);
  }
  return { text, background, border };
}

/** The nearest element from `start` upwards that sets something, and what it sets. */
function nearest(
  start: Element | null,
  pick: (read: ReturnType<typeof readClasses>) => ByState,
): ByState | null {
  for (let element = start; element !== null; element = element.parentElement) {
    const map = pick(readClasses(element));
    if (map.size > 0) return map;
  }
  return null;
}

const hasOwnText = (element: Element) =>
  [...element.childNodes].some(
    (node) => node.nodeType === 3 && (node.textContent ?? "").trim() !== "",
  );

// tabindex="-1" is a container that code can focus (React Aria puts it on popovers and dialogs): not a control.
const INTERACTIVE = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';

const label = (element: Element) =>
  `<${element.tagName.toLowerCase()} class="${element.getAttribute("class") ?? ""}">`;

const classified = (foreground: string, background: string, classes: readonly string[]) =>
  PAIRS.some(
    (pair) =>
      pair.foreground === foreground &&
      pair.background === background &&
      classes.includes(pair.class),
  );

/** Everything wrong with the colour combinations under `root`; empty when each one is classified. */
export function renderedPairProblems(root: Element): string[] {
  const problems = new Set<string>();
  for (const element of [root, ...root.querySelectorAll("*")]) {
    if (element.closest("svg") !== null && element.tagName.toLowerCase() !== "svg") continue;
    const own = readClasses(element);

    // Text: its colour on the background it sits on, in every state either of them has.
    if (hasOwnText(element) || element.matches("input, textarea")) {
      const text = nearest(element, (read) => read.text) ?? new Map<string, string>();
      const background = nearest(element, (read) => read.background) ?? new Map<string, string>();
      for (const state of new Set(["", ...text.keys(), ...background.keys()])) {
        const foreground = text.get(state) ?? text.get("") ?? FALLBACK_TEXT;
        const behind = background.get(state) ?? background.get("") ?? FALLBACK_BACKGROUND;
        if (!classified(foreground, behind, ["text"])) {
          problems.add(
            `${label(element)} in state "${state || "default"}": ${foreground} text on ${behind} is not a classified text pair`,
          );
        }
      }
    }

    // A border is judged against what is outside the element: the background of its parent.
    const outside =
      nearest(element.parentElement, (read) => read.background) ?? new Map<string, string>();
    for (const [borderState, colour] of own.border) {
      if (colour === "transparent") continue;
      for (const state of new Set([borderState, ...outside.keys()])) {
        const behind = outside.get(state) ?? outside.get("") ?? FALLBACK_BACKGROUND;
        const interactive = element.matches(INTERACTIVE);
        const accepted = interactive ? ["ui"] : ["ui", "decorative"];
        if (!classified(colour, behind, accepted)) {
          problems.add(
            `${label(element)}: a ${colour} border on ${behind} is not a classified ${accepted.join(" or ")} pair${interactive ? " (an interactive control needs a UI-component edge, 3:1; hairline is decorative)" : ""}`,
          );
        }
      }
    }
  }
  return [...problems].sort();
}
