# Design principles

The frontend direction (`CLAUDE.md` rule 11). It turns "Apple-like" from ADR 0009 into rules a reviewer can check against a screen, and it says which rules a machine already checks. Read it before any UI change.

**Status: version 2.** Version 1 (sub-step d1) covered the tokens, type, spacing, motion, focus and the guards. The fonts (d3a), the `/design` page (d3b) and our own components (d3c: Button, Input, Card, Badge, Table and Icon; rules R18 to R21 and section 4) are in. The rules for the React Aria components and for permission-gated controls follow in d4 (see "Still to be written" at the end). Nothing here describes a component that does not exist yet.

Everyday analogy: a shop with a colour card. The card has seven swatches and nothing else. Anyone may paint with those seven, in the amounts listed, and a painter who brings a tin of their own is stopped at the door. This document is the shop's style guide; the lint and the tests are the doorman.

"Apple-like" means Apple's *principles*: restraint, spacing, hierarchy and thin lines. It does not mean Apple's assets. No SF font or SF Symbols file is ever shipped (ADR 0009 rule 3).

## 1. The rules, and how each is checked

"Machine" means a test or lint rule fails the build. "Review" means a person looks at the page; the review column says what to look for.

| # | Rule | Checked by |
|---|---|---|
| R1 | **Seven colours, no others.** surface, text, muted, hairline, control-border, accent, danger. A colour is written as a token class (`text-muted`), never as a value. | Machine: `design:color-literal` and `design:default-palette` (ESLint), the CSS scanner, and the palette test (the default palette makes no class). |
| R2 | **A state is a token at a fixed opacity.** The only mixes are hover-tint (`bg-text/6`), pressed-tint (`bg-text/10`), selected-tint (`bg-accent/10`), accent-hover (`bg-accent/90`), danger-hover (`bg-danger/90`) and scrim (`bg-text/50`, behind a dialog). | Machine: `design:opacity` allows exactly these, read from `derived-states.json`, and the contrast test classifies exactly these. |
| R3 | **Text is `text` or `muted`.** `accent` is text only for links and the selected item; `danger` is text only for errors. `hairline` and `control-border` are never a text colour. | Machine for the last part (`design:token-role`). Review for the rest. |
| R4 | **One primary action per region.** At most one accent-filled button in a card, dialog or page section. Everything else is secondary or ghost. | Review. |
| R5 | **Accent means "act here" or "this is selected".** It is not decoration. Danger appears only on destructive actions and on errors, and a destructive action is confirmed in a dialog. | Review. |
| R6 | **Colour never carries meaning alone.** A status has a word (a badge says "Active"), an error has a message, a required field says so. | Machine for the components (d3c): a Badge's label is a string and an empty one is refused, and an Input's error is text with an icon, linked to the field. Review for everything else. |
| R7 | **Lines are 1px.** `hairline` separates (card edge, divider, table rule) and has no contrast minimum. A control's own edge is `control-border`, which is held to 3:1. Using hairline on an input, select or outline button is a defect (ADR 0009 rule 19). | Machine for the colour roles (`design:token-role`, contrast test), and for the components (d3c) the rendered-class check: an interactive control's edge must be a classified UI-component pair, so a hairline edge on a button or an input fails. |
| R8 | **No shadow except on a floating layer.** `shadow-float` belongs to popovers, menus, dialogs and toasts. A card has a hairline, not a shadow, and never both. | Review. |
| R9 | **Hierarchy comes from size, weight and colour, not from boxes.** Before adding a border or a background to separate things, try space and type. A single view uses at most four sizes of the type scale. | Review. |
| R10 | **Type: the scale and nothing else.** caption 12/16, small 13/20, body 15/24, heading-sm 17/24, heading 22/28, display 28/36. Text weight is 400 or 500. Weight 600 exists only inside the three heading utilities. | Machine: the scales test (closed list, line heights on the 4px grid, 600 only in heading utilities). |
| R11 | **Space: the closed scale.** 0, 4, 8, 12, 16, 24, 32, 48, 64 px (`p-1` … `p-16`). A gap between groups is a multiple of 8. | Machine: the spacing scale is closed (`p-5` produces nothing) and each step is checked to be N × 4px. Review for the choice of step. |
| R12 | **Radius has three values.** control 8px, card 12px, pill. | Machine: no other radius class exists. |
| R13 | **Every interactive element has a visible focus ring.** A 2px accent outline with a 2px offset, from one global rule. Never remove it. It is an `outline`, so it survives Windows forced-colors mode. | Machine: the global rule (in `index.css`), the lint rule `design:outline-none` (d3c: `outline-none`, `outline-0` and `outline-hidden` are refused), and a component test that no class on the page removes it. |
| R14 | **Motion is short, and it stops when asked.** Durations are `duration-fast` (100ms), `duration-base` (150ms), `duration-slow` (250ms) and `duration-spin` (800ms, the loading spinner only). Only opacity, transform and colour change. `prefers-reduced-motion` sets every duration to 0. | Machine: every duration token has a reduced-motion override (scales test). Review for what animates. |
| R15 | **Fonts: SF by name, Inter as fallback.** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", system-ui, sans-serif`. No SF file ships. | Machine: the stack is in `tokens.css` and tested, and `fonts.test.ts` scans the production build and fails on any font that is not on the hash allowlist and on anything named like an SF font (d3a, note N111). |
| R16 | **Icons: one set, stroke 1.5, hidden unless they mean something.** An icon next to a label is `aria-hidden`. An icon alone has an accessible name. | Machine (d3c): `design:icon-import` lets only `components/icon.tsx` import the icon library; `<Icon>` fixes the stroke at 1.5, hides an icon from assistive technology unless it has a `label`, and names the closed set. Review for what an icon means. The decision is note N102. |
| R17 | **No inline style, no arbitrary value.** No `style` attribute, no `w-[13px]`, no `data-[open]:`, no `w-(--x)`. A state is written with a state variant (`data-selected:`), a size with the scale, and anything else is a named utility in `utilities.css`. | Machine: `design:inline-style`, `design:arbitrary-value`. |
| R18 | **A control that cannot be used right now says why.** A disabled Button or Input shows a reason as text next to it, linked with `aria-describedby`; the types require the reason and an empty one is refused. This is the component half of the rule; whether a control is hidden or disabled for a role is the permission rule (d4). | Machine: the types (`disabled` needs `reason`), a runtime refusal, component tests. |
| R19 | **The label is the name, and a caller cannot restyle.** Button and Input take no `className`, no `style`, no `aria-label` and no `aria-labelledby`; an Input's id is generated so its label is always attached; a Button's and a Badge's label is a string. | Machine: the types close `className`, `style`, `id` and non-string labels; the hyphenated aria attributes, which TypeScript does not check, are refused at run time. |
| R20 | **Loading is not disabled.** A loading Button is `aria-busy`, shows a spinner, keeps keyboard focus and ignores clicks, Enter and Space. A button that disables itself when pressed drops focus to the page. | Machine: component tests (focus stays, one call only, a loading submit does not submit twice). |
| R21 | **A state is matched by the real state and by an attribute.** Our own components use the variants `hovered:`, `pressed:` and `actionable:` (in `utilities.css`): they match `:hover` (where a pointer can hover), `:active` and the attributes `data-hovered` and `data-pressed`, and only an enabled, non-busy control reacts. The focus ring also matches `[data-focus-visible]`. Only the `/design` page sets these attributes, to show a state without a pointer; no component does. | Machine: `class-rules.test.tsx` (exact class lists, each compiled and checked for the selectors it makes) and `states.test.tsx`. |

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

hover-tint, pressed-tint, selected-tint, accent-hover and danger-hover are a token at an opacity over the surface (`derived-states.json`). They are not new tokens (ADR 0009 allows seven). The contrast test composites each over the surface, **rounded to whole channel values as an 8-bit screen does**, and checks every pair that uses it.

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

Source: [docs/diagrams/d1-design-guards.mmd](diagrams/d1-design-guards.mmd).

| Guard | Where | Proven by |
|---|---|---|
| Contrast of every classified pair; a token or derived state in no pair fails | `apps/web/test/design/contrast.test.ts` | The real file with a pale grey, an extra token, an unused derived state: each fails |
| 4px grid, weights, reduced motion | `apps/web/test/design/scales.test.ts` | A 10px step, a 600 theme weight, a missing override: each fails |
| The default Tailwind palette and scales make no class | `apps/web/test/design/palette.test.ts` | The same tokens with the default theme imported make `bg-red-500` and `p-5`; without `--color-*: initial` they also make the palette |
| String rules in TSX (colours, arbitrary values, default palette, token roles, opacity, inline style) | `eslint.config.js`, proven by `tools/test/lint-design.test.ts` and fixtures | annotated expectations that must fail (one per form each rule has to catch), scope controls, bypass attempts, mutations of the real config |
| Colours in CSS and HTML | `tools/src/design/css-colours.ts`, proven by `tools/test/design-css.test.ts` | Injected colours in the real `index.css` and `index.html` |
| The focus ring is kept, and the icon library is imported in one file | `design:outline-none` and `design:icon-import` in `eslint.config.js`, proven by `tools/test/lint-design.test.ts` and its fixtures | Every spelling of each violation must fail; `components/icon.tsx` is allowed by its exact path and still obeys every other rule; mutations of the real config |
| Every colour combination of the own components, read from the rendered page (text on its background in each state; a border against what is outside it) | `apps/web/test/components/class-rules.test.tsx` with `test/support/rendered-pairs.ts` | Muted text on an accent fill, a hairline edge on a button, an unclassified opacity and a hover tint on a disabled button must each be reported; mutations of the real components |

**Tailwind cannot switch off arbitrary values.** `p-[13px]` and `bg-text/50` produce a rule (shown in `palette.test.ts`). For them the lint is the only guard, not a second one.

### Known gaps

- **Lint reads strings, not classes.** A class assembled at run time (`"bg-" + name`, or an interpolation inside a template string) is not seen. A string that merely looks like a violation (prose containing `#abcdef`) is flagged, and there is no inline exception (note N26): reword it.
- **No dead-class detector.** A class that names nothing (a typo such as `text-mutted`, or a removed palette class) is silently ignored by Tailwind and not detected (decision note N101). The one exception is the `/design` page, whose test renders the page and checks that every class on it makes a rule.
- **The contrast test checks the pair table, not the rendered page.** For our own components the rendered classes are also checked (d3c), so a combination they use that nobody classified is reported. It still cannot see a page's own markup that is not on `/design`, an image, a shadow, or forced-colors mode. A real-browser axe pass (colour-contrast, layout, focus) is planned for the auth step, when Playwright arrives (note N97).
- **A filled button cannot get darker when pressed.** The closed palette only makes a fill lighter (a token at an opacity over the surface), and a lighter accent or danger fill fails the 4.5:1 of its white label. Pressed on Primary and Danger is the hover colour plus a 1px press-down (`translate-y-px`); on Secondary and Ghost it is the pressed tint. A new derived state would need its own contrast row and a decision.
- **A table's scroll box is an extra Tab stop.** It is focusable so a keyboard user can scroll a wide table (axe: scrollable-region-focusable), on every table, wide or not.
- **A loading Button announces nothing by itself.** It is `aria-busy` and shows a spinner, but `aria-busy` on a button is weakly supported by screen readers; the screen should say what is happening in a live region or a toast.
- **A frozen state shows the CSS, not the behaviour.** `/design` shows hover, pressed and focus-visible with attributes. It cannot show hover timing, touch, or that the real pointer triggers them; the component tests prove the selectors, and a person tries the Default samples.
- **Appearance is reviewed by eye.** There is no visual regression test, and the Apple look is checked on an Apple device at the polish phase.

## 4. Our own components

Plain elements over the seven tokens, in `apps/web/src/components/` (React Aria is for d4). Every one is shown in every state on `/design`; the states are listed in `apps/web/test/components/states.test.tsx`. The decisions are notes N113 and N114 of the brief; the flow is [docs/diagrams/d3-design-page.mmd](diagrams/d3-design-page.mmd).

| Component | What it is | States | What it establishes |
|---|---|---|---|
| **Button** | A `<button>` with a string label. Variants: primary (accent fill), secondary (control-border edge), danger (danger fill), ghost (no edge). | default, hover, pressed, focus-visible, disabled with its reason, loading | R4 and R5 by review (one primary per region; danger only for destructive actions). R18, R19, R20, R21. The edge of a secondary button is `control-border`. |
| **Input** | A labelled `<input>`; the label, hint, error and reason are text attached to it. | default, focus-visible, invalid with its message, disabled with its reason, required | An error is text with an icon in a live region that is mounted before the message (R6). The edge is `control-border`, or `danger` when invalid; never hairline (R7). |
| **Card** | A group named by its heading, hairline edge, no shadow. | default (with or without a footer) | R7 and R8. The heading level is the caller's choice. A card is not clickable: a card that acts holds a Button. |
| **Badge** | A short status; its label is a string and may not be empty. | neutral, accent, danger | R6: colour only adds to the word. Danger is an outline, because the closed palette has no danger tint. |
| **Table** | A real `<table>` with a required caption and scoped header cells. | default | Real table semantics; rules are hairline; rows have no hover tint because they are not interactive. |
| **Icon** | One of a closed set (`alert`, `check`, `loading`, `plus`), 16px, stroke 1.5. | decorative (hidden) or labelled (an image with a name) | R16. The only file that imports the icon library. |

**Rules a reviewer applies to a screen that uses them:** one primary Button per region (R4); a Button's label says the action ("Save changes", not "OK"); a disabled control gets a reason that a person can act on (R18); a destructive action is a danger Button that opens a confirmation (R5, d4). The stroke width is 1.5 in the icon library's 24px grid, so a 16px icon draws a stroke of about 1px.

## Still to be written

Added in later sub-steps, so that this document never describes something that does not exist:

- **d4:** the rules for the React Aria components (Dialog, Menu, Select, Tabs, Tooltip, Toast), and **the rule for permission-gated controls** (ADR 0009, confirmed defaults): a control the role can never use is hidden; a control that is only temporarily unavailable (a plan limit) is disabled with a visible reason; an upgrade prompt is shown only to a role with the billing permission, and other roles are told to ask an owner. The server stays the source of truth (ADR 0004).

**Περίληψη:** Αυτό το έγγραφο μετατρέπει το «Apple-like» σε κανόνες που ελέγχονται: επτά χρώματα (tokens) και τίποτε άλλο, κλειστές κλίμακες για απόσταση, γραμματοσειρά και κίνηση, ορατό focus ring, και ανώτατο όριο αντίθεσης ανά ζεύγος. Ό,τι μπορεί να ελεγχθεί από μηχανή (lint, tests) ελέγχεται, και ό,τι όχι αναφέρεται ρητά ως γνωστό κενό. Στο d3c προστέθηκαν τα δικά μας components (Button, Input, Card, Badge, Table, Icon) με κανόνες R18 έως R21: ένα απενεργοποιημένο στοιχείο λέει πάντα γιατί, το label είναι το όνομα, το loading δεν είναι disabled, και κάθε κατάσταση ελέγχεται από πραγματικό και από «παγωμένο» χαρακτηριστικό. Οι κανόνες για τα components και για τα κουμπιά που εξαρτώνται από δικαιώματα προστίθενται στα d3 και d4.
