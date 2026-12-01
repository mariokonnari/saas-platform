# Design principles

The frontend direction (`CLAUDE.md` rule 11). It turns "Apple-like" from ADR 0009 into rules a reviewer can check against a screen, and it says which rules a machine already checks. Read it before any UI change.

**Status: version 3, the close of the design foundation (step d), with the visual identity (proposal B, previewed in orgs-and-invites stop 1 and made the app's identity in stop 6a, ADR 0009 amendments of 2026-11-20 and 2026-11-25) and the first permission-gated screen (stop 6a).** Version 1 (d1) covered the tokens, type, spacing, motion, focus and the guards. Version 2 added the fonts (d3a), the `/design` page (d3b) and our own components (d3c). Version 3 adds the React Aria components and our toast (section 5), the rule for permission-gated controls (section 6), the dialog scrim decision (section 7), the do and don't lists (section 8) and how to run the checks (section 9). Auth stop 7a added two components (Alert and Link) and the rule for forms to section 4, and auth stop 7b the focus of a result and the first screen with a destructive confirmation, and auth stop 8a the focus after a page change (section 4) and the real-browser checks (section 3), and orgs-and-invites stop 6a the navigation link, the auth frame (section 4) and the first screen that gates a control (section 6), without a version change. Nothing here describes a component that does not exist. Two things are still rules on paper, and the text says so where they appear: the upgrade prompt of R24 has no screen yet (section 6), and several checks wait for a real browser or a person (section 10).

Everyday analogy: a shop with a colour card. The card has seven swatches and nothing else. Anyone may paint with those seven, in the amounts listed, and a painter who brings a tin of their own is stopped at the door. This document is the shop's style guide; the lint and the tests are the doorman.

"Apple-like" means Apple's *principles*: restraint, spacing, hierarchy and thin lines. It does not mean Apple's assets. No SF font or SF Symbols file is ever shipped (ADR 0009 rule 3).

## 1. The rules, and how each is checked

"Machine" means a test or lint rule fails the build. "Review" means a person looks at the page; the review column says what to look for.

| # | Rule | Checked by |
|---|---|---|
| R1 | **Seven colours, no others.** surface, text, muted, hairline, control-border, accent, danger. A colour is written as a token class (`text-muted`), never as a value. | Machine: `design:color-literal` and `design:default-palette` (ESLint), the CSS scanner, and the palette test (the default palette makes no class). |
| R2 | **A state is a token at a fixed opacity.** The only mixes are hover-tint (`bg-text/6`), pressed-tint (`bg-text/10`), selected-tint (`bg-accent/10`), accent-hover (`bg-accent/90`), danger-hover (`bg-danger/90`), scrim (`bg-text/50`, behind a dialog; section 7) and wash (`bg-accent/4`, behind the auth pages only; section 11). | Machine: `design:opacity` allows exactly these, read from `derived-states.json`, and the contrast test classifies exactly these. |
| R3 | **Text is `text` or `muted`.** `accent` is text only for links and the selected item; `danger` is text only for errors. `hairline` and `control-border` are never a text colour. | Machine for the last part (`design:token-role`). Review for the rest. |
| R4 | **One primary action per region.** At most one accent-filled button in a card, dialog or page section. Everything else is secondary or ghost. | Review. |
| R5 | **Accent means "act here" or "this is selected".** It is not decoration. Danger appears only on destructive actions and on errors, and a destructive action is confirmed in a dialog (R25). | Review. |
| R6 | **Colour never carries meaning alone.** A status has a word (a badge says "Active"), an error has a message, a required field says so. | Machine for the components (d3c): a Badge's label is a string and an empty one is refused, and an Input's error is text with an icon, linked to the field. Review for everything else. |
| R7 | **Lines are 1px.** `hairline` separates (card edge, divider, table rule) and has no contrast minimum. A control's own edge is `control-border`, which is held to 3:1. Using hairline on an input, select or outline button is a defect (ADR 0009 rule 19). | Machine for the colour roles (`design:token-role`, contrast test), and for the components (d3c) the rendered-class check: an interactive control's edge must be a classified UI-component pair, so a hairline edge on a button or an input fails. |
| R8 | **No shadow except on a floating layer.** `shadow-float` belongs to popovers, menus, dialogs, tooltips and toasts. A card has a hairline, not a shadow, and never both. | Review. |
| R9 | **Hierarchy comes from size, weight and colour, not from boxes.** Before adding a border or a background to separate things, try space and type. A single view uses at most four sizes of the type scale. | Review. |
| R10 | **Type: the scale and nothing else.** caption 12/16, small 13/20, body 15/24, heading-sm 17/24, heading 22/28, display 28/36. Text weight is 400 or 500. Weight 600 exists only inside the three heading utilities. | Machine: the scales test (closed list, line heights on the 4px grid, 600 only in heading utilities). |
| R11 | **Space: the closed scale.** 0, 4, 8, 12, 16, 24, 32, 48, 64 px (`p-1` … `p-16`). A gap between groups is a multiple of 8. | Machine: the spacing scale is closed (`p-5` produces nothing) and each step is checked to be N × 4px. Review for the choice of step. |
| R12 | **Radius has three values.** control 8px, card 12px, pill. | Machine: no other radius class exists. |
| R13 | **Every interactive element has a visible focus ring.** A 2px accent outline with a 2px offset, from one global rule. Never remove it. It is an `outline`, so it survives Windows forced-colors mode. | Machine: the global rule (in `index.css`), the lint rule `design:outline-none` (d3c: `outline-none`, `outline-0` and `outline-hidden` are refused), and a component test that no class on the page removes it. |
| R14 | **Motion is short, and it stops when asked.** Durations are `duration-fast` (100ms), `duration-base` (150ms), `duration-slow` (250ms) and `duration-spin` (800ms, the loading spinner only). Only opacity, transform and colour change. `prefers-reduced-motion` sets every duration to 0. | Machine: every duration token has a reduced-motion override (scales test). Review for what animates. |
| R15 | **Fonts: SF by name, Inter as fallback.** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", system-ui, sans-serif`. No SF file ships. | Machine: the stack is in `tokens.css` and tested, and `fonts.test.ts` scans the production build and fails on any font that is not on the hash allowlist and on anything named like an SF font (d3a, note N111). |
| R16 | **Icons: one set, stroke 1.5, hidden unless they mean something.** An icon next to a label is `aria-hidden`. An icon alone has an accessible name. | Machine (d3c): `design:icon-import` lets only `components/icon.tsx` import the icon library; `<Icon>` fixes the stroke at 1.5, hides an icon from assistive technology unless it has a `label`, and names the closed set. Review for what an icon means. The decision is note N102. |
| R17 | **No inline style, no arbitrary value.** No `style` attribute, no `w-[13px]`, no `data-[open]:`, no `w-(--x)`. A state is written with a state variant (`data-selected:`), a size with the scale, and anything else is a named utility in `utilities.css`. | Machine: `design:inline-style`, `design:arbitrary-value`. |
| R18 | **A control that cannot be used right now says why.** A disabled Button or Input shows a reason as text next to it, linked with `aria-describedby`; the types require the reason and an empty one is refused. Whether a control is hidden or disabled for a role is R23. | Machine for Button and Input: the types (`disabled` needs `reason`), a runtime refusal, component tests. **Not covered:** a disabled option, menu item or tab (section 3, known gaps). |
| R19 | **The label is the name, and a caller cannot restyle.** Button and Input take no `className`, no `style`, no `aria-label` and no `aria-labelledby`; an Input's id is generated so its label is always attached; a Button's and a Badge's label is a string. | Machine: the types close `className`, `style`, `id` and non-string labels; the hyphenated aria attributes, which TypeScript does not check, are refused at run time. |
| R20 | **Loading is not disabled.** A loading Button is `aria-busy`, shows a spinner, keeps keyboard focus and ignores clicks, Enter and Space. A button that disables itself when pressed drops focus to the page. | Machine: component tests (focus stays, one call only, a loading submit does not submit twice). |
| R21 | **A state is matched by the real state and by an attribute.** Our own components use the variants `hovered:`, `pressed:` and `actionable:` (in `utilities.css`): they match `:hover` (where a pointer can hover), `:active` and the attributes `data-hovered` and `data-pressed`, and only an enabled, non-busy control reacts. The focus ring also matches `[data-focus-visible]`. Only the `/design` page sets these attributes, to show a state without a pointer; no component does. | Machine: `class-rules.test.tsx` (exact class lists, each compiled and checked for the selectors it makes) and `states.test.tsx`. |
| R22 | **Closed props, everywhere.** A component of ours, including the React Aria wrappers and the toast, has a closed list of props: content (a string, or children where the component is a container) and behaviour (a callback). It takes no `className`, no `style` and no id. A look that does not exist is added to the component, with a decision, and not passed in by one screen. | Machine for Button and Input: `@ts-expect-error` tests (class, style, id) that `tsc -b` checks, and the run-time refusals of R19. For Card, Badge, Table, Icon and the wrappers the prop types simply have no class or style, so TypeScript refuses one, but **no test says so** (review); the lint (R17, R26) closes the other doors. |
| R23 | **A control the role can never use is hidden; one that is only unavailable now is disabled, with its reason.** The server decides, always. Section 6. | **Machine for the first gated screen (orgs-and-invites stop 6a):** component tests that the Settings link and the rename field are hidden without the permission and that Save is disabled with its reason while the name is unchanged, all from the membership's `permissions` and never a role (`test/screens/organization-settings.test.tsx`); since stop 6b the member and invitation rows show only the actions the server computed (a row the caller can never act on has no control at all) and Leave is disabled with its reason for the only owner (`test/screens/members.test.tsx`, `test/screens/invitations.test.tsx`); each with the server's 403 or 409 test beside it. Review for every new screen. |
| R24 | **An upgrade prompt is shown only to a role with the billing permission.** Every other role sees the reason and is told to ask an owner. Section 6. | Review only: no plan limit and no billing screen exist yet (the billing step). |
| R25 | **A destructive action is a danger Button that opens an alert dialog, and the dialog starts on Cancel.** The dialog says what will be lost, the confirm Button is danger, a click outside does not dismiss it. | Machine: `aria-page.test.tsx` (it is an `alertdialog`, focus starts on Cancel, the trigger and the confirm Button are danger, a click outside does not close it) and mutations 1 to 6 of d4a. |
| R26 | **React Aria is imported inside `components/` only, and its `UNSTABLE_` exports are never used.** A screen imports our wrappers. | Machine: `design:react-aria` and `design:unstable-api`, with fixtures, scope controls and mutations of the real config (notes N107 and N108). |

## 2. The tokens

The values live in **one file**, [`apps/web/src/styles/tokens.css`](../apps/web/src/styles/tokens.css). This document does not repeat them, so it cannot go stale; the `/design` page shows every token with its value and its computed contrast ratio, from the same function as the test. See it with `pnpm dev`, then open http://127.0.0.1:5180/design. It exists in the dev server only and is not in the production build (note N99, N112).

There are two layers and no third (ADR 0009 rule 2):

1. **Primitives** are plain variables (`--gray-900`, `--blue-600`, …). They are not in Tailwind's theme, so no class is made from them.
2. **Semantic tokens** are the seven `--color-*` variables in `@theme`, each pointing at a primitive. These are the only colours a class can name.

The default Tailwind theme is never imported (`index.css` imports only the reset and the utilities), so the default palette, spacing, radii and type scale do not exist. `--color-*: initial` is a second guard against a later import.

| Token | Job | Contrast class |
|---|---|---|
| surface | The page, cards, popovers, and the text on filled buttons | n/a (it is the background) |
| text | Body text | text, 4.5:1 |
| muted | Secondary text, and the reason shown beside a disabled control | text, 4.5:1 |
| hairline | Card edges, dividers, table rules | decorative, none |
| control-border | The edge of an input, select or outline button | UI component, 3:1 |
| accent | Primary action, links, the selected item, the focus ring | text 4.5:1, UI 3:1 |
| danger | Destructive actions, errors, an invalid control's edge | text 4.5:1, UI 3:1 |

`control-border` is tuned to meet 3:1 and no more, so it stays as close to the Apple look as accessibility allows. On the hover tint, the darkest background it touches, it is the binding constraint. Do not darken it without a reason, and do not lighten it at all: the test will fail.

### Derived states

hover-tint, pressed-tint, selected-tint, accent-hover, danger-hover, scrim and wash are a token at an opacity over the surface (`derived-states.json`). They are not new tokens (ADR 0009 allows seven). The contrast test composites each over the surface, **rounded to whole channel values as an 8-bit screen does**, and checks every pair that uses it.

### Changing a value, a token or a derived state

- **A value** (a primitive in `tokens.css`): change it, then run the tests. If a pair drops below its minimum, the contrast test names it. The owner reviews the look on the `/design` page.
- **A new derived state**: add it to `derived-states.json` and add its pairs to `pairs.ts`. The lint rule and the contrast test both read the file. A state in the file with no pair fails the test.
- **A new semantic token**: it needs an amendment of ADR 0009 (the number seven is the decision). The test fails until every pair it can join is classified.

## 3. What is enforced, and what is not

```mermaid
flowchart TD
    tokens["tokens.css<br/>primitives and the seven tokens"]
    derived["derived-states.json<br/>the six allowed tints"]
    pairs["pairs.ts<br/>every pair, classified"]
    classes["Classes in TSX under apps/web/src"]
    styles["CSS and HTML of apps/web"]

    tokens --> contrast["Contrast test<br/>each pair meets its class"]
    derived --> contrast
    pairs --> contrast
    tokens --> scales["Scales test<br/>4px grid, weights, reduced motion"]
    tokens --> palette["Palette test<br/>Tailwind compiles the real entry:<br/>default palette and scales make no class"]
    derived --> lint["ESLint design rules<br/>colour literals, arbitrary values,<br/>default palette, token roles, opacity, inline style"]
    classes --> lint
    styles --> scanner["CSS scanner<br/>no colour outside tokens.css"]

    contrast --> ci["CI: check and guard jobs"]
    scales --> ci
    palette --> ci
    lint --> ci
    scanner --> ci

    fixtures["Violating fixtures and mutations of the real files<br/>prove each guard can fail"] -.-> lint
    fixtures -.-> scanner
    fixtures -.-> contrast
```

Source: [docs/diagrams/d1-design-guards.mmd](diagrams/d1-design-guards.mmd). The guards added after d1 (the rendered-class check, the icon and React Aria import rules, the font scan) are in the table below and in [docs/diagrams/d3-design-page.mmd](diagrams/d3-design-page.mmd).

| Guard | Where | Proven by |
|---|---|---|
| Contrast of every classified pair; a token or derived state in no pair fails | `apps/web/test/design/contrast.test.ts` | The real file with a pale grey, an extra token, an unused derived state: each fails |
| 4px grid, weights, reduced motion | `apps/web/test/design/scales.test.ts` | A 10px step, a 600 theme weight, a missing override: each fails |
| The default Tailwind palette and scales make no class | `apps/web/test/design/palette.test.ts` | The same tokens with the default theme imported make `bg-red-500` and `p-5`; without `--color-*: initial` they also make the palette |
| String rules in TSX (colours, arbitrary values, default palette, token roles, opacity, inline style) | `eslint.config.js`, proven by `tools/test/lint-design.test.ts` and fixtures | annotated expectations that must fail (one per form each rule has to catch), scope controls, bypass attempts, mutations of the real config |
| Colours in CSS and HTML | `tools/src/design/css-colours.ts`, proven by `tools/test/design-css.test.ts` | Injected colours in the real `index.css` and `index.html` |
| The focus ring is kept, and the icon library is imported in one file | `design:outline-none` and `design:icon-import` in `eslint.config.js`, proven by `tools/test/lint-design.test.ts` and its fixtures | Every spelling of each violation must fail; `components/icon.tsx` is allowed by its exact path and still obeys every other rule; mutations of the real config |
| Every colour combination of the components, read from the rendered page (text on its background in each state; a border against what is outside it) | `apps/web/test/components/class-rules.test.tsx` and `test/design/aria-page.test.tsx`, with `test/support/rendered-pairs.ts` | Muted text on an accent fill, a hairline edge on a button, an unclassified opacity and a hover tint on a disabled button must each be reported; mutations of the real components |
| React Aria stays inside `components/`; no `UNSTABLE_` export | `design:react-aria` and `design:unstable-api` in `eslint.config.js`, proven by `tools/test/lint-design.test.ts` | Fixtures, scope controls, mutations of the real config (d2) |
| The wrappers behave: focus, keys, roles, announcements | `apps/web/test/spike/` (the d2 criteria, 37 of them) and `test/design/aria-page.test.tsx` (the wrappers on `/design`, every open state, with axe) | Each criterion also runs against a naive hand-rolled version that must fail; mutations of the real wrappers |
| The scrim is one value in one place | `apps/web/test/design/scrim.test.ts` and `contrast.test.ts` | The overlay and `scrimClass` must agree and match `derived-states.json`; lowering the 3:1 bar or leaving the dialog edge unclassified turns tests red |

**Tailwind cannot switch off arbitrary values.** `p-[13px]` and `bg-text/40` produce a rule (shown in `palette.test.ts`). For them the lint is the only guard, not a second one (ADR 0009, Amendments, A17).

### Known gaps

- **Lint reads strings, not classes.** A class assembled at run time (`"bg-" + name`, or an interpolation inside a template string) is not seen. A string that merely looks like a violation (prose containing `#abcdef`) is flagged, and there is no inline exception (note N26): reword it.
- **No dead-class detector.** A class that names nothing (a typo such as `text-mutted`, or a removed palette class) is silently ignored by Tailwind and not detected (decision note N101). The one exception is the `/design` page, whose test renders the page and checks that every class on it makes a rule.
- **The contrast test checks the pair table, not the rendered page.** For our own components and the wrappers the rendered classes are also checked, so a combination they use that nobody classified is reported. It still cannot see a page's own markup that is not on `/design`, an image, a shadow, or forced-colors mode. **Since auth stop 8a a real-browser pass exists** (`apps/web/e2e/accessibility.spec.ts`, run with `pnpm e2e`, locally; in CI from stop 8b): axe with `color-contrast` on every auth screen and state at 390 and 760 px and on `/design`, no horizontal scroll, and a visible focus ring on every Tab stop, each with a control page that must fail. Its limits: axe cannot decide the contrast of a modal dialog's own text (it lies over the page: reasons `bgOverlap` and `elmPartiallyObscuring`) or of a symbol glyph (`nonBmp`), so those stay with the pair table; it runs Chromium only; it checks the production build (served by `vite preview`), and only `/design` on the dev server. It found one defect jsdom could not: the colour tables of `/design` scrolled sideways at 390 px with no way to reach them by keyboard (now focusable, as the Table component's scroll box is).
- **jsdom cannot show layout, rendered contrast, hover timing, animation or speech.** A layout bug (the tab preview overflowing at 390 px, F-W6) was found only by a screenshot from a real browser. Every test of a wrapper is attribute-level.
- **A filled button cannot get darker when pressed.** The closed palette only makes a fill lighter (a token at an opacity over the surface), and a lighter accent or danger fill fails the 4.5:1 of its white label. Pressed on Primary and Danger is the hover colour plus a 1px press-down (`translate-y-px`); on Secondary and Ghost it is the pressed tint. A new derived state would need its own contrast row and a decision.
- **A disabled option, menu item or tab has no visible reason.** R18 is enforced for Button and Input only. The select and the tabs have no disabled state of their own, and a disabled option or menu item is only greyed. A screen that needs one must first add reason support to the wrapper, which is a decision; until then a thing the role can never use is hidden (R23).
- **A table's scroll box is an extra Tab stop.** It is focusable so a keyboard user can scroll a wide table (axe: scrollable-region-focusable), on every table, wide or not.
- **A loading Button announces nothing by itself.** It is `aria-busy` and shows a spinner, but `aria-busy` on a button is weakly supported by screen readers; the screen should say what is happening in a live region or a toast.
- **Our toast has not been heard in a screen reader.** Its region and live region are always mounted and the tests prove the attributes and the focus, but speech is the manual pass (section 10).
- **A frozen state shows the CSS, not the behaviour.** `/design` shows hover, pressed and focus-visible with attributes. It cannot show hover timing, touch, or that the real pointer triggers them; the component tests prove the selectors, and a person tries the live samples.
- **The static previews can drift from the live components.** The option, menu-item, tab, tooltip and toast previews on `/design` use the same class lists with a state attribute set by hand; they are tested for being present and for their colours, not for markup equal to what opens (note N115).
- **Dev-only rules ship in the production stylesheet.** Tailwind scans every source file, so the rules of `/design` and of components the application does not use yet are in the production CSS (25.7 kB). It is bytes only; narrowing the scan is a row of the landing table (finding F-C6).
- **Appearance is reviewed by eye.** There is no visual regression test, and the Apple look is checked on an Apple device at the polish phase.

## 4. Our own components

Plain elements over the seven tokens, in `apps/web/src/components/`. The React Aria components are in section 5. Every one is shown in every state on `/design`; the states are listed in `apps/web/test/components/states.test.tsx`. The decisions are notes N113 and N114 of the brief; the flow is [docs/diagrams/d3-design-page.mmd](diagrams/d3-design-page.mmd).

| Component | What it is | States | What it establishes |
|---|---|---|---|
| **Button** | A `<button>` with a string label. Variants: primary (accent fill), secondary (control-border edge), danger (danger fill), ghost (no edge). | default, hover, pressed, focus-visible, disabled with its reason, loading | R4 and R5 by review (one primary per region; danger only for destructive actions). R18, R19, R20, R21. The edge of a secondary button is `control-border`. |
| **Input** | A labelled `<input>`; the label, hint, error and reason are text attached to it. | default, focus-visible, invalid with its message, disabled with its reason, required | An error is text with an icon in a live region that is mounted before the message (R6). The edge is `control-border`, or `danger` when invalid; never hairline (R7). |
| **Card** | A group named by its heading, hairline edge, no shadow. | default (with or without a footer) | R7 and R8. The heading level is the caller's choice. A card is not clickable: a card that acts holds a Button. |
| **Badge** | A short status; its label is a string and may not be empty. | neutral, accent, danger | R6: colour only adds to the word. Danger is an outline, because the closed palette has no danger tint. |
| **Table** | A real `<table>` with a required caption and scoped header cells. | default | Real table semantics; rules are hairline; rows have no hover tint because they are not interactive. |
| **Icon** | One of a closed set (`alert`, `check`, `loading`, `mail`, `plus`), stroke 1.5, in two closed sizes: `small` (16px, the default, beside text) and `large` (24px, only in an empty state's circle). | decorative (hidden) or labelled (an image with a name) | R16. The only file that imports the icon library. |
| **Alert** (auth stop 7a) | A message about a whole form or page: a tone, an optional title, a string message. Focusable by script only (`tabIndex -1`), so a form can move focus to it. | error (`role="alert"`, danger edge and icon, text in `text`), info and success (`role="status"`, hairline edge) | R3 and R6: danger is the edge and the icon, the words carry the meaning. A field's own error stays on the Input; the Alert is for what belongs to no field (a refused login, a busy server). |
| **NavLink** (orgs-and-invites stop 6a) | A link of the shell's navigation: the router's NavLink, closed props like Link (a path on this site and a string label). | current (`aria-current="page"` from the router: the accent on the selected tint, weight 500), other (text, the hover tint under a pointer), focus-visible | R3 (accent is text for the selected item) and R6 (the current page is marked by `aria-current` and weight as well as colour). No underline: a navigation list is recognised by its place and its name. |
| **Link** (auth stop 7a) | The router's link to a path on this site, accent text with an underline. Closed props: a path starting with one `/` and a string label; anything else is refused at run time. | default, focus-visible | R3 (accent is text for links) and R6 (the underline, so a link is not told apart by colour alone). It cannot point off the site. |

**Forms (auth stop 7a).** A form of the app uses the Input above (it is the "text field": label, hint, error, `aria-describedby`, `aria-invalid`), is `noValidate` (the page checks its fields and shows each error with the field), submits through one hook (`src/forms/use-submission.ts`) that sends **one request at a time** and, after a failed submit, moves focus to the first invalid field or else to the form's Alert, and has one primary Button that is `loading` while the request runs (R20). **After a submit that succeeds and stays on the page (stop 7b: forgot password, resend, change password), focus moves to the Alert that shows the result**, so it is read out although it was not on the page before; a submit that navigates moves focus to the new page's heading, as every page change does (below).

**The auth frame and the app shell (orgs-and-invites stop 6a).** The auth pages (login, sign-up, check your email, forgot password, verify, reset) use `AuthPage` (`screens/page.tsx`): the wash fills the viewport, the wordmark stands on it, and the page is a surface panel with a hairline edge, so no field, button or link meets the wash (control-border on wash is not a classified pair). The pages of an organization are framed by the app shell (`shell/app-shell.tsx`): a `<header>` with the wordmark, the organization switcher (a Select: choosing a value), the navigation (NavLink), and the person (the initials avatar beside a Menu named by the person's name); a sidebar from the md breakpoint, stacked above the page below it, so nothing scrolls sideways at 390 px. Every data screen has its loading state (`Loading`, a polite status), its error state (`ErrorPage`: the fixed sentence and Try again) and, for a list, its own empty state.

**Focus after a page change (auth stop 8a).** After a client-side page change (a link, a redirect, a submit that navigates, Back and Forward) focus moves to the new page's `<h1>`, which `Page` makes focusable by script only (`tabIndex -1`); on the **first page of a document load** nothing moves, because the browser already starts there. **A change of the query string alone, on the same path, is not a page change** (projects stop 5: applying the audit log's filters writes them to the address); focus stays where the person is. A page never moves focus itself: `Page` does it, through `navigation/page-focus.tsx`, so a new screen gets it by using `Page`. The heading draws the focus ring when the page change came from the keyboard (R13). **Why the heading and not an announced route change** (a live region saying "Log in, page loaded"): the announcement tells a screen reader but leaves keyboard focus on `<body>`, so the next Tab starts wherever the browser decides; the heading does both. **Not proven yet:** what a screen reader actually says (only that the heading is focused and named), and whether a notice under the heading ("You are logged out.") is read without the person moving on; that is the polish phase's screen-reader pass.

**The first destructive confirmation (stop 7b).** "Log out everywhere" on the account page is `AppDialog` with `destructive` and `closeLabel="Cancel"` (R25): a danger trigger, an alert dialog that starts on Cancel, a danger confirm Button, no dismissal by a click outside. Tested on the screen in `test/screens/logout-everywhere.test.tsx`. While a modal is open, React Aria hides the rest of the page from assistive technology (`aria-hidden`), so the axe control of a screen test goes inside the dialog.

**Rules a reviewer applies to a screen that uses them:** one primary Button per region (R4); a Button's label says the action ("Save changes", not "OK"); a disabled control gets a reason that a person can act on (R18); a destructive action is a danger Button that opens a confirmation (R25). The stroke width is 1.5 in the icon library's 24px grid, so a 16px icon draws a stroke of about 1px.

## 5. The React Aria components and our toast

React Aria Components (ADR 0009 rule 12, verified in the d2 spike) supplies the behaviour that is easy to get wrong: focus trap and restore, keyboard navigation, typeahead, roles and announcements. We supply only the look, through the same seven tokens, in `apps/web/src/components/` (`dialog`, `select`, `menu`, `tooltip`, `tabs`, `toast`, with the class lists in `classes.ts`). A state is styled with Tailwind's native `data-hovered:`, `data-pressed:`, `data-selected:`, `data-focused:`, `data-disabled:` and `aria-expanded:` variants: no brackets and no plugin (note N110). A screen imports these wrappers and never `react-aria-components` (R26). The decisions are notes N107 to N110 and N115; the flow is [docs/diagrams/d2-react-aria-spike.mmd](diagrams/d2-react-aria-spike.mmd). Every one is on `/design`, live and as static previews of the states that need a pointer or a key.

| Component | What it is, and what it does for you | What a screen must still do |
|---|---|---|
| **Form dialog** (`FormDialog`, orgs-and-invites stop 6b) | A modal that holds a form: Cancel and a primary submit Button (loading while the request runs), focus in and back to the trigger. It does NOT close when the button is pressed: the screen closes it after a request that succeeded, so a refusal is shown inside it, next to what was typed. | Control its open state; put the refusal in an Alert inside the form; one primary action (R4). |
| **Dialog** (`AppDialog`) | A modal: focus moves in and is trapped, Escape closes, focus returns to the trigger, the page behind is inert. With `destructive` it is an `alertdialog` with a danger trigger and a danger confirm Button, focus starts on Cancel, and a click outside does not dismiss it. The optional `confirm` is the action it asks about. A plain dialog starts focus on the dialog itself (React Aria's default). | Give it a title that names the decision, and say in the body what will be lost (R25). One primary action (R4). |
| **Select** (`AppSelect`) | A label, a button and a listbox popover: arrows, Home, End, typeahead, Enter selects and closes. A hidden native `<select>` submits the value in a form. Uncontrolled (`defaultSelectedKey`) or, since projects stop 5, controlled (`selectedKey`), never both. | Always pass a `label`. Control it when its value lives elsewhere (the audit filters, in the address), so a value changed by Back is shown without remounting it. It has no disabled state of its own (section 3). |
| **Menu** (`AppMenu`) | A button that opens a menu: arrows, typeahead, disabled items are skipped, Escape returns focus, `onAction` is called once with the id. | A menu is for actions; to choose a value use a Select. A disabled item has no visible reason (section 3). |
| **Tabs** (`AppTabs`) | A tab list named by its `label`, a roving tabindex, arrows, Home and End, one panel reachable at a time. | Tabs switch views of one thing; they do not navigate between pages. |
| **Tooltip** (`AppTooltip`) | A button with a tooltip that describes it: it shows at once on keyboard focus, after a short delay on hover, never on touch, and Escape dismisses it without moving focus. | A tooltip never carries information needed to finish a task (it does not appear on touch), and never replaces the button's own name. |
| **Toast** (`ToastRegion`, our own) | A labelled region and a polite live region that are always in the page, a toast added inside them, F6 to reach the region, Escape to close a toast, hover and focus pause the timers, a dismiss button with a text name. A toast closes by itself after 5 seconds unless its timeout is 0. | A toast confirms something that already happened, in words. It is never the only place an error appears: an error a person must act on stays on the page next to the field (R6). |

## 6. Permission-gated controls

*Status: built for the first gated screen (orgs-and-invites stop 6a). The page reads the `permissions` that `GET …/membership` returns (the ones the shared `authorize` granted on the server) through one function, `can`, and never a role. Hidden: the Settings link and the page's field and button for a role without `settings:read` or `settings:update`; since stop 6b, the Invitations link without `invitation:read`, and on the member and invitation rows every action the server did not offer (the server computes them with the shared rules and sends them with each row: the ADR 0014 amendment of 2026-11-26). Disabled with its reason: Save while the name is unchanged, and Leave for the only owner. The upgrade prompt rows wait for billing.*

Everyday analogy: a hotel key card. The card opens the doors you may use and nothing else. You are not shown the door of a room you can never enter, but if the room is yours and the cleaner is inside right now, you see a sign on it saying why you cannot go in yet.

The rule comes from ADR 0009 (confirmed defaults and the upgrade-prompt gap). It has two parts and a boundary.

| Situation | The control is | What the person sees | Example |
|---|---|---|---|
| The role can **never** use it | **Hidden** (not rendered) | Nothing: no disabled button that can only fail | A member does not see "Delete organization" or the billing page link |
| It is **unavailable only for now**, and the person can change that | **Disabled with a visible reason** (R18) | The control, greyed, with the reason as text beside it | "Invite member" while the plan limit is reached: "Your plan allows 5 members." |
| A plan limit, and the role **has the billing permission** (R24) | Disabled, with the reason and an upgrade Button | The reason and "Upgrade plan" | The owner at the member limit |
| A plan limit, and the role **lacks the billing permission** (R24) | Disabled, with the reason and no upgrade Button | The reason and "Ask an owner of this organization to upgrade." | A member or admin at the member limit |

**The boundary.** "Never" means never *for this role*. A role that an owner could change is still hidden: the owner changing someone's role is a different moment, not a temporary state of the control. "Temporarily" means a state of the account or the data that changes by an action the person can take or ask for (a limit, an empty required field, a request already running).

**The server is the source of truth (ADR 0004).** Hiding a control is display, not security. The page reads permissions only to decide what to show. The route behind a hidden control still refuses a role without the permission (a 403 for a member who lacks it, a 404 for a non-member, ADR 0011), and that refusal has its own negative test (`CLAUDE.md` rule 6). A UI test that a button is hidden never replaces it.

**The strongest argument against hiding.** A person cannot ask for what they cannot see, and a hidden control makes the product look smaller than it is; many design systems show a disabled control with an explanation for exactly that reason. The answer here is that a disabled control whose reason is "your role is not allowed" gives the person nothing to do, adds clutter on every screen for every member, and invites the support request it was meant to prevent. The case where a person can act (a limit, with an owner to ask) is the case that keeps the visible control. If a screen finds a case that fits neither row, that is a decision for the owner and a note in the brief, not a choice made in a component.

## 7. The dialog scrim

The dimmed layer behind a dialog is the derived state **`scrim`: the `text` token at 50%** (owner's decision C of 2026-10-29, note N116), and its class is the constant `scrimClass` (`bg-text/50`). The reason is arithmetic, shown live on `/design` from the contrast function: at the 10% the spike inherited (the pressed tint), the dialog's hairline edge was 1.02:1 from the page and the white dialog 1.22:1, so a dialog stood out by its shadow alone. At 50% the dialog surface is **3.27:1** against the scrim (a UI-component boundary, held to 3:1, so the test fails if someone lightens the scrim) and the hairline edge 2.60:1 (decorative). 50% was the first of the five candidates (10, 20, 30, 40, 50) to reach 3:1.

Two honest limits. WCAG 2.2 has no criterion for a scrim: 3:1 is our own bar, borrowed from the rule for a UI component's boundary. And 50% is the heaviest option and the least Apple-like; it costs nothing in legibility, because the content behind a modal is inert, but it costs lightness. If the dim is judged too heavy on a real device, the fallback is 40% with the surface pair reclassified as decorative, which is a decision and not an edit.

## 8. Apple-like restraint: do and don't

Each line is a rule from section 1, or a review habit that follows from one. A reviewer can say "this breaks R9" and be right.

**Do**

- Separate things with space and type first; reach for a line or a background only when that fails (R9).
- Give each region one primary action and let everything else be quiet (R4).
- Use `muted` for secondary text and keep the body at 15/24 (R3, R10).
- Draw a card with a hairline and nothing else (R7, R8). Keep the shadow for what floats (R8).
- Say what a control does in its label: "Save changes", "Invite member" (section 4).
- Say why a control is unavailable, in words next to it (R18).
- Keep icons small, thin and few, and give a lone icon a name (R16).
- Use the space scale, and a multiple of 8 between groups (R11).
- Let motion be a short fade or move that stops when asked (R14).

**Don't**

- Don't add a colour, a gradient or a tinted section background. Seven colours (R1, R2). The one exception is the wash behind the auth pages (section 11).
- Don't use accent as decoration, or danger for anything but a destructive action or an error (R5).
- Don't put a shadow on a card, or a border and a shadow on the same thing (R8).
- Don't use more than four type sizes in one view, or a bold weight outside a heading (R9, R10).
- Don't mark a state with colour alone: a status gets a word, an error gets a message (R6).
- Don't use a hairline on an input, a select or an outline button (R7).
- Don't remove or hide the focus ring, and don't write `outline-none` (R13).
- Don't pass `className`, `style` or a size in brackets to a component or a class list (R17, R22).
- Don't ship, name or imitate an SF font or an SF Symbol (R15).
- Don't show a disabled button that can never be enabled for the role (R23).

## 9. Running the checks

- **`pnpm test`, then `pnpm guard`, in that order, and only after a full `pnpm test`.** The skipped-test guard reads the reports that the last full test run wrote (`reports/vitest/*.json`) and requires the protected tests to be in them. A filtered run of one test file overwrites that file's report, and the guard then reports `file-not-in-report` and `too-few-tests`. The guard is right to; the mistake is running it after a filtered run, or in a chain that runs it before the full `pnpm test`. Reproduced 10 of 10 in d3c.
- **`pnpm dev`, then `/design`**, to look at every token, scale, component and state, with the computed contrast.
- **Run the web tests once in the pinned Linux Node container at the end of a UI step** (a copy of the repository, installed with the frozen lockfile). In d2 it found three timing races that passed on Windows by luck (focus returning after a popover closes, finding F-T1).
- **A UI change also needs the look checked by a person.** The tests prove structure and contrast, not appearance (sections 3 and 10).

## 10. Left for later

These are not forgotten; each is a row of the guardrail landing table in [the brief](project-brief.md#guardrail-landing-table-completed-in-b6), with where it lands and what must exist when it does:

- the real-browser pass in CI (the `e2e` job, auth stop 8b; the pass itself is built and runs locally since stop 8a), and the same pass in Firefox and WebKit;
- the Apple device check and a manual screen-reader pass, at the polish phase;
- narrowing Tailwind's source scan, at the polish step;
- the upgrade-prompt test of R24, with the first plan limit (the billing step); the hidden and disabled cases of R23 are tested since orgs-and-invites stop 6a.

## 11. The visual identity

Decided as D1 = B at the orgs-and-invites plan (2026-11-20), previewed on `/design` in stop 1, approved by the owner there (2026-11-23), and made the app's identity in stop 6a (the ADR 0009 amendments of 2026-11-20 and 2026-11-25). `/design` shows every element of it in the accent the app uses (section 2).

| Element | What it is | Rule |
|---|---|---|
| **Brand colour** | Indigo `#4338ca` as the value of `accent`. It is not a new token: R1 still names seven. | Every accent pair is measured once and the identity's values are pinned (`test/design/identity.test.ts`). The blue it replaced is deleted. |
| **Monogram and wordmark** (`components/brand.tsx`) | An S drawn as two arcs in the surface colour on an accent square, and the product's name beside it as real text (weight 500, not a heading). | The monogram is decorative and hidden. The name is read once. In the shell's header and above every auth page. |
| **Avatar** (`components/avatar.tsx`) | Initials (first and last word, whole graphemes) in the accent on the selected tint, 24 or 32px. | Always next to the person's name, so it is hidden. No Gravatar and no picture. |
| **Empty state** (`components/empty-state.tsx`) | A large icon in a soft circle, a heading at the caller's level, one sentence, at most one action. | The heading carries the meaning (R6); the icon is hidden (R16); one action (R4). |
| **Wash** | The accent at 4% (`bg-accent/4`), a derived state, behind the auth pages only (`AuthPage`). | The one tinted background. Only the wordmark's text is on it; the page is a surface panel. A test pins that only `AuthPage` and `/design` paint it. |

**Περίληψη:** Αυτό το έγγραφο μετατρέπει το «Apple-like» σε κανόνες που ελέγχονται: επτά χρώματα (tokens) και τίποτε άλλο, κλειστές κλίμακες για απόσταση, γραμματοσειρά και κίνηση, ορατό focus ring, και ανώτατο όριο αντίθεσης ανά ζεύγος. Ό,τι μπορεί να ελεγχθεί από μηχανή (lint, tests) ελέγχεται, και ό,τι όχι αναφέρεται ρητά ως γνωστό κενό. Στην έκδοση 3 (κλείσιμο του βήματος d) προστέθηκαν: τα components του React Aria και το δικό μας toast· ο κανόνας για κουμπιά που εξαρτώνται από δικαιώματα (κρύβεται ό,τι ο ρόλος δεν μπορεί ποτέ να χρησιμοποιήσει, απενεργοποιείται με ορατό λόγο ό,τι είναι προσωρινά μη διαθέσιμο, το upgrade prompt το βλέπει μόνο ρόλος με δικαίωμα billing, και ο server αποφασίζει πάντα)· η απόφαση για το scrim των dialogs (50%, 3.27:1)· οι λίστες «κάνε» και «μην κάνεις» για την Apple-like λιτότητα· και η σημείωση να τρέχει το `pnpm guard` μόνο μετά από πλήρες `pnpm test`. Ο κανόνας για τα δικαιώματα είναι προς το παρόν κανόνας στο χαρτί, χωρίς οθόνη και χωρίς test· οι έλεγχοι σε πραγματικό browser και σε συσκευή Apple μένουν για αργότερα. Στο βήμα 6a των οργανισμών η ταυτότητα B έγινε η ταυτότητα της εφαρμογής, και ο κανόνας για τα δικαιώματα απέκτησε την πρώτη του οθόνη και tests (κρυφό ό,τι ο ρόλος δεν μπορεί ποτέ να χρησιμοποιήσει, απενεργοποιημένο με λόγο ό,τι είναι προσωρινά μη διαθέσιμο).
