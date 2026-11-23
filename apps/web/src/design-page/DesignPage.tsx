import { useId, useState, type ReactNode } from "react";
import {
  compositeOver,
  contrastRatio,
  formatHex,
  formatRatio,
  parseDeclarations,
  resolveColor,
  semanticTokens,
} from "../design/contrast.js";
import {
  IDENTITY_B_CLASS,
  IDENTITY_B_NEW_PAIRS,
  pairKey,
  readIdentityPreview,
} from "../design/identity.js";
import { checkPairs, DERIVED_STATES, PAIRS } from "../design/pairs.js";
import { fontStack, radii, spacingScale, typeScale } from "../design/scales.js";
import { Aria } from "./Aria.js";
import { Components } from "./Components.js";
import { Identity } from "./Identity.js";
import { Section } from "./Section.js";

// The /design page (step d3, decision note N99): the tokens, the scales and the focus ring, read from
// tokens.css and utilities.css. Every colour number is computed by checkPairs, the function the contrast
// test uses, so a changed token shows its new ratio here, and a failing pair shows the word "Fail".
// Dev only: Vite builds index.html and nothing imports this page, and test/design/design-page-build.test.ts
// scans the production build for this marker.
export const DESIGN_PAGE_MARKER = "design-page-marker-7b3f0a";

// Tailwind finds classes by reading source text, so each class is written out in full here. A class built
// at run time (`bg-${token}`) would produce no CSS. test/design/design-page.test.tsx checks that every
// token, step and radius of the stylesheets has an entry, and that every class makes a rule.
export const SWATCH_CLASS: Readonly<Record<string, string>> = {
  surface: "bg-surface",
  text: "bg-text",
  muted: "bg-muted",
  hairline: "bg-hairline",
  "control-border": "bg-control-border",
  accent: "bg-accent",
  danger: "bg-danger",
  "hover-tint": "bg-text/6",
  "pressed-tint": "bg-text/10",
  "selected-tint": "bg-accent/10",
  "accent-hover": "bg-accent/90",
  "danger-hover": "bg-danger/90",
  scrim: "bg-text/50",
  wash: "bg-accent/4",
};

export const TYPE_CLASS: Readonly<Record<string, string>> = {
  caption: "text-caption",
  small: "text-small",
  body: "text-body",
  "heading-sm": "text-heading-sm",
  heading: "text-heading",
  display: "text-display",
};

export const SPACE_CLASS: Readonly<Record<string, string>> = {
  "0": "w-0",
  "1": "w-1",
  "2": "w-2",
  "3": "w-3",
  "4": "w-4",
  "6": "w-6",
  "8": "w-8",
  "12": "w-12",
  "16": "w-16",
};

export const RADIUS_CLASS: Readonly<Record<string, string>> = {
  control: "rounded-control",
  card: "rounded-card",
  pill: "rounded-pill",
};

const cell = "border-b border-hairline px-3 py-2 text-left align-top";
const head = `${cell} font-medium text-muted`;

function Swatch({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-6 w-12 rounded-control border border-hairline ${SWATCH_CLASS[name] ?? ""}`}
    />
  );
}

// The scroll box is focusable and named by the caption, as the Table component's is (design principles section 3): at 390 px these tables
// scroll sideways, and a keyboard user must be able to reach them to scroll (axe scrollable-region-focusable, found by the real-browser
// pass of auth stop 8a; jsdom has no layout, so no scroll, so no finding).
function Table({ caption, children }: { caption: string; children: ReactNode }) {
  const captionId = useId();
  return (
    <div role="group" aria-labelledby={captionId} tabIndex={0} className="overflow-x-auto">
      <table className="w-full border-collapse text-small">
        <caption id={captionId} className="pb-2 text-left text-muted">
          {caption}
        </caption>
        {children}
      </table>
    </div>
  );
}

/** The stylesheet's declarations with the identity's overrides applied, as the scoped rule does in the browser. */
function declarationsFor(tokens: string, overrides: string): Map<string, string[]> {
  const declarations = parseDeclarations(tokens);
  for (const [name, values] of parseDeclarations(overrides)) declarations.set(name, values);
  return declarations;
}

function Colours({
  tokens,
  previewBody,
  showPreview,
}: {
  tokens: string;
  previewBody: string;
  showPreview: boolean;
}) {
  const declarations = declarationsFor(tokens, showPreview ? previewBody : "");
  const names = semanticTokens(declarations);
  const current = checkPairs(tokens);
  const proposal = checkPairs(tokens, PAIRS, DERIVED_STATES, previewBody);
  const results = current.results;
  const problems = [...new Set([...current.problems, ...proposal.problems])];
  const proposalByKey = new Map(proposal.results.map((pair) => [pairKey(pair), pair]));
  const surface = resolveColor("--color-surface", declarations);
  return (
    <Section id="colours" title="Colours">
      {problems.length > 0 && (
        <ul className="flex flex-col gap-1 text-small text-danger">
          {problems.map((problem) => (
            <li key={problem}>Problem with the tokens: {problem}</li>
          ))}
        </ul>
      )}
      <Table
        caption={`The seven semantic tokens, ${showPreview ? "as proposal B sets them" : "as the app uses them today"}. Contrast is against the surface.`}
      >
        <thead>
          <tr>
            <th scope="col" className={head}>
              Token
            </th>
            <th scope="col" className={head}>
              Colour
            </th>
            <th scope="col" className={head}>
              Value
            </th>
            <th scope="col" className={head}>
              On surface
            </th>
            <th scope="col" className={head}>
              Used as
            </th>
          </tr>
        </thead>
        <tbody>
          {names.map((name) => {
            const colour = resolveColor(`--color-${name}`, declarations);
            const uses = PAIRS.filter(
              (pair) => pair.foreground === name && pair.background === "surface",
            ).map((pair) => `${pair.class}: ${pair.use}`);
            return (
              <tr key={name}>
                <th scope="row" className={`${cell} font-medium`}>
                  {name}
                </th>
                <td className={cell}>
                  <Swatch name={name} />
                </td>
                <td className={cell}>{formatHex(colour)}</td>
                <td className={cell}>
                  {name === "surface"
                    ? "the background"
                    : formatRatio(contrastRatio(colour, surface))}
                </td>
                <td className={`${cell} text-muted`}>
                  {name === "surface" ? "the page, cards and popovers" : uses.join("; ")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>

      <Table caption="Derived states: a token at a fixed opacity over the surface, rounded to whole channels as a screen does.">
        <thead>
          <tr>
            <th scope="col" className={head}>
              State
            </th>
            <th scope="col" className={head}>
              Colour
            </th>
            <th scope="col" className={head}>
              Recipe
            </th>
            <th scope="col" className={head}>
              Value
            </th>
          </tr>
        </thead>
        <tbody>
          {DERIVED_STATES.map((state) => {
            const base = resolveColor(`--color-${state.token}`, declarations);
            const shown = compositeOver(base, state.percent / 100, surface);
            return (
              <tr key={state.name}>
                <th scope="row" className={`${cell} font-medium`}>
                  {state.name}
                </th>
                <td className={cell}>
                  <Swatch name={state.name} />
                </td>
                <td className={`${cell} text-muted`}>
                  {state.token} at {state.percent}%
                </td>
                <td className={cell}>{formatHex(shown)}</td>
              </tr>
            );
          })}
        </tbody>
      </Table>

      <Table caption="Every classified pair, measured for today's identity and for proposal B. Text needs 4.5:1, a control edge or focus ring 3:1, decoration nothing.">
        <thead>
          <tr>
            <th scope="col" className={head}>
              Foreground
            </th>
            <th scope="col" className={head}>
              Background
            </th>
            <th scope="col" className={head}>
              Used for
            </th>
            <th scope="col" className={head}>
              Class
            </th>
            <th scope="col" className={head}>
              Ratio today
            </th>
            <th scope="col" className={head}>
              Result today
            </th>
            <th scope="col" className={head}>
              Ratio, proposal B
            </th>
            <th scope="col" className={head}>
              Result, proposal B
            </th>
            <th scope="col" className={head}>
              Minimum
            </th>
            <th scope="col" className={head}>
              Added
            </th>
          </tr>
        </thead>
        <tbody>
          {results.map((pair) => {
            const key = pairKey(pair);
            const b = proposalByKey.get(key);
            const bPasses = b !== undefined && b.passes;
            return (
              <tr key={key}>
                <th scope="row" className={`${cell} font-medium`}>
                  {pair.foreground}
                </th>
                <td className={cell}>{pair.background}</td>
                <td className={`${cell} text-muted`}>{pair.use}</td>
                <td className={cell}>{pair.class}</td>
                <td className={cell}>{formatRatio(pair.ratio)}</td>
                <td className={`${cell} ${pair.passes ? "" : "text-danger font-medium"}`}>
                  {pair.passes ? "Pass" : "Fail"}
                </td>
                <td className={cell}>{b === undefined ? "not measured" : formatRatio(b.ratio)}</td>
                <td className={`${cell} ${bPasses ? "" : "text-danger font-medium"}`}>
                  {bPasses ? "Pass" : "Fail"}
                </td>
                <td className={cell}>{pair.minimum === 0 ? "none" : `${pair.minimum}:1`}</td>
                <td className={cell}>{IDENTITY_B_NEW_PAIRS.includes(key) ? "New" : ""}</td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Section>
  );
}

function Typography({ tokens, utilities }: { tokens: string; utilities: string }) {
  return (
    <Section id="type" title="Type">
      <p className="text-body text-muted">
        The stack names SF first, so a device that has it uses it; Inter Variable is the self-hosted
        fallback; then the system font.
      </p>
      <p className="text-small">{fontStack(tokens)}</p>
      <Table caption="The type scale. Weight 600 exists only in the three headings.">
        <thead>
          <tr>
            <th scope="col" className={head}>
              Class
            </th>
            <th scope="col" className={head}>
              Size and line height
            </th>
            <th scope="col" className={head}>
              Weight
            </th>
            <th scope="col" className={head}>
              Sample
            </th>
          </tr>
        </thead>
        <tbody>
          {typeScale(tokens, utilities).map((step) => (
            <tr key={step.name}>
              <th scope="row" className={`${cell} font-medium`}>
                text-{step.name}
              </th>
              <td className={cell}>
                {step.size} / {step.lineHeight}
              </td>
              <td className={cell}>{step.weight}</td>
              <td className={cell}>
                <span className={TYPE_CLASS[step.name] ?? ""}>Quarterly invoices, paid</span>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="flex flex-col gap-1">
        <p className="text-body font-normal">
          Regular 400: the quick brown fox jumps over the lazy dog.
        </p>
        <p className="text-body font-medium">
          Medium 500: the quick brown fox jumps over the lazy dog.
        </p>
        <p className="text-body" lang="el">
          Greek, from the Greek file: Καλημέρα κόσμε, Ελληνικά.
        </p>
        <p className="text-body" lang="pl">
          Latin Extended, from its own file: Zażółć gęślą jaźń, ąęłńśźż.
        </p>
      </div>
    </Section>
  );
}

function Spacing({ tokens }: { tokens: string }) {
  return (
    <Section id="spacing" title="Spacing and radii">
      <Table caption="The spacing scale is closed: a step that is not here makes no class.">
        <thead>
          <tr>
            <th scope="col" className={head}>
              Step
            </th>
            <th scope="col" className={head}>
              Size
            </th>
            <th scope="col" className={head}>
              Shown
            </th>
          </tr>
        </thead>
        <tbody>
          {spacingScale(tokens).map((step) => (
            <tr key={step.name}>
              <th scope="row" className={`${cell} font-medium`}>
                {step.name}
              </th>
              <td className={cell}>{step.value}</td>
              <td className={cell}>
                <span
                  aria-hidden="true"
                  className={`inline-block h-2 bg-muted ${SPACE_CLASS[step.name] ?? ""}`}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      <ul className="flex flex-wrap gap-4">
        {radii(tokens).map((radius) => (
          <li key={radius.name} className="flex flex-col items-start gap-2 text-small">
            <span
              aria-hidden="true"
              className={`inline-block h-12 w-16 border border-control-border ${RADIUS_CLASS[radius.name] ?? ""}`}
            />
            <span className="font-medium">{radius.name}</span>
            <span className="text-muted">{radius.value}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function FocusRing() {
  return (
    <Section id="focus" title="Focus ring">
      <p className="text-body text-muted">
        One rule for every interactive element: a 2px accent outline with a 2px offset. Press Tab to
        move through the three controls below. The fourth box is not focusable: it draws the same
        outline all the time, to show what the rule draws. It is an outline, not a shadow, so it
        survives Windows forced-colors mode.
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <a href="#focus" className="rounded-control px-3 py-2 text-small text-accent">
          A link
        </a>
        <button
          type="button"
          className="rounded-control border border-control-border px-3 py-2 text-small"
        >
          A button
        </button>
        <label className="flex items-center gap-2 text-small">
          A text field
          <input
            type="text"
            className="rounded-control border border-control-border px-3 py-2 text-small"
          />
        </label>
        <div
          aria-hidden="true"
          className="rounded-control border border-control-border px-3 py-2 text-small outline-2 outline-offset-2 outline-accent"
        >
          The ring, always drawn
        </div>
      </div>
    </Section>
  );
}

export type IdentityShown = "proposal-b" | "current";

/** Which identity paints the page. Proposal B is the default while it is under review (orgs-and-invites stop 1). */
function IdentitySwitch({
  shown,
  onChange,
}: {
  shown: IdentityShown;
  onChange: (shown: IdentityShown) => void;
}) {
  const options: { value: IdentityShown; label: string }[] = [
    { value: "proposal-b", label: "Proposal B: indigo, for review" },
    { value: "current", label: "Today: blue, what the app uses" },
  ];
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="pb-2 text-small font-medium">Identity shown on this page</legend>
      {options.map((option) => (
        <label key={option.value} className="flex items-center gap-2 text-body">
          <input
            type="radio"
            name="identity"
            value={option.value}
            checked={shown === option.value}
            onChange={() => onChange(option.value)}
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The page. `tokens`, `utilities` and `preview` are the text of tokens.css, utilities.css and
 * design-page/identity-preview.css.
 */
export function DesignPage({
  tokens,
  utilities,
  preview,
}: {
  tokens: string;
  utilities: string;
  preview: string;
}) {
  const [shown, setShown] = useState<IdentityShown>("proposal-b");
  const identity = readIdentityPreview(preview);
  const showPreview = shown === "proposal-b";
  return (
    <main
      data-design={DESIGN_PAGE_MARKER}
      data-identity={shown}
      className={`mx-auto flex max-w-page flex-col gap-12 px-4 py-12 ${showPreview ? IDENTITY_B_CLASS : ""}`}
    >
      <header className="flex flex-col gap-4">
        <h1 className="text-display">Design foundation</h1>
        <p className="text-body text-muted">
          Dev only. Every value on this page is read from the stylesheets, and every colour ratio is
          computed by the same function as the contrast test.
        </p>
        <IdentitySwitch shown={shown} onChange={setShown} />
        {identity.problems.length > 0 && (
          <ul className="flex flex-col gap-1 text-small text-danger">
            {identity.problems.map((problem) => (
              <li key={problem}>Problem with the identity preview: {problem}</li>
            ))}
          </ul>
        )}
      </header>
      <Identity />
      <Colours tokens={tokens} previewBody={identity.body} showPreview={showPreview} />
      <Typography tokens={tokens} utilities={utilities} />
      <Spacing tokens={tokens} />
      <FocusRing />
      <Components />
      <Aria tokens={tokens} />
    </main>
  );
}
