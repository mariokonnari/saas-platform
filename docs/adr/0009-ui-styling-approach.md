# ADR 0009: UI styling approach

- **Status:** Accepted
- **Date:** 2026-10-21

## Context

This ADR decides how the interface is styled and how its hard-to-get-right components are made accessible. The visual direction is **Apple-like**: restraint, spacing, clear hierarchy, thin hairline borders, clean typography, and accessible. `docs/design-principles.md` is created in the design-foundation step; this ADR sets the constraints that document must follow (`CLAUDE.md` rule 11).

Constraints from earlier ADRs:

- **ADR 0007:** React, Vite and TypeScript with TanStack Query; the router is chosen in the design-foundation step; `apps/web` imports only `packages/shared`, so tokens and components live inside `apps/web` (no UI package).
- **ADR 0004:** the UI uses permissions for display only; the server decides.
- **ADR 0008:** integration-first tests with a small Playwright smoke suite; unit tests are for pure logic; test seams are injected, with no test branches in application code.

Everyday analogy: fitting out a shop interior. **Design tokens** are the paint swatches and fabric samples: a small fixed palette everything is chosen from. **The styling method** is how the painters apply them. **Accessible primitives** are the building-code parts you should not improvise: door widths, ramps, fire exits. Dialogs, menus and comboboxes have keyboard and screen-reader behavior that is very easy to get wrong.

"Apple-like" here means Apple's *principles* (restraint, spacing, hierarchy, hairlines), not Apple's assets. The SF fonts and SF Symbols cannot be shipped on the web under Apple's licence. The font stack below refers to SF by name only, so it is used where the device already has it, and no SF file is ever bundled.

## Options

### Styling method

**A: Tailwind CSS with restricted semantic tokens.**
- Pros: fast and consistent, small output, very widely recognized.
- Cons: easy to drift from Apple-like restraint with arbitrary values; class-name soup in JSX; its configuration style has changed between major versions.

**B: CSS Modules + CSS custom properties.**
- Pros: best control over hairlines and typography; no lock-in; shows real CSS skill; the design system sits in one reviewable place.
- Cons: more handwritten CSS; slower to build.

**C: A full component library (MUI, Mantine, Chakra), restyled.**
- Pros: fastest start; accessibility built in.
- Cons: the Apple-like look needs heavy overriding; generic result; largest bundle and lock-in.

### Accessible primitives

**A: React Aria Components.** Strongest accessibility track record; unstyled; larger API. **B: Radix UI Primitives.** Simpler and better known (the base of shadcn), but I have seen unverified talk of slowed maintenance. **C: Build our own.** Full control, but dialogs, menus and comboboxes are hard to make accessible.

### Dark mode

**A: Light only, tokens dark-ready. B: Light and dark following the system setting. C: Light and dark with a manual toggle.**

## Decision

**Tailwind with restricted semantic tokens (A), React Aria Components only where accessibility is hard (A), and light only for the core scope with dark mode as a listed stretch (A).**

- **Recommendation at the time:** A, A, A.
- **Strongest argument against Tailwind:** Apple-style restraint is a discipline problem, and utility classes make drift easy. One arbitrary value or off-palette colour and the look decays. The rules would live in configuration and lint rather than in structure. CSS Modules plus a token file puts the whole design system in one reviewable place.
- **Strongest argument against React Aria:** a larger API and steeper learning curve than Radix, and fewer ready-made examples because the shadcn ecosystem is built on Radix. Radix is simpler and better known in interviews.
- **Strongest argument against light-only:** dark mode is a visible Apple trait, and retrofitting it means re-checking every contrast pair including the hairlines.
- **Why we accepted these risks:** the UI must not consume the effort that belongs to tenancy, auth and billing; the restrictions below turn the discipline problem into build and lint failures; React Aria covers exactly the components where accessibility mistakes are costly; and semantic tokens make dark mode a bounded later step.

### Rules: styling

1. **Tailwind's default palette and arbitrary values are disabled or linted**, so only the semantic tokens are usable: **surface, text, muted, hairline border, control-border, accent, danger** (seven).
2. **Tokens have two layers only: primitive, then semantic.** There is no component-level token layer and no full design system.
3. **Font stack: `-apple-system, BlinkMacSystemFont, "SF Pro Text"`, with self-hosted Inter as the fallback.** SF is referenced by name only. **No SF font file may ship** (confirmed); a build-output check enforces it. Inter (an open licence) is shipped for devices without SF.
4. **Borders are 1px.** The `hairline border` token is a low-contrast hairline used for decoration only (cards, dividers, table rules). Interactive controls use `control-border` (rule 19 below).
5. **Text weights are 400 and 500; 600 is allowed for headings only.**
6. **Spacing uses a 4px base with an 8px default rhythm.**
7. **Focus rings are visible** on every interactive element.
8. **WCAG AA contrast is checked for every semantic pair, in three classes:** *decorative* (no minimum), *UI component or focus indicator* (3:1) and *text* (4.5:1). Every pair must be classified.
9. **`prefers-reduced-motion` is respected.**
10. **A dev-only `/design` page shows the tokens and the base components.** It is excluded from the production build.
11. **Every color goes through semantic tokens, and lint blocks hard-coded colors.**

### Rules: components

12. **React Aria Components is used only where accessibility is hard:** dialog, menu, select, tabs, tooltip and toast.
13. **Simple components are our own:** button, badge, card and table. They must still use the right native elements (a real `<button>`, real table semantics), keep visible focus, and never rely on color alone to carry meaning.
14. **Verification spike at the design-foundation step, before any screens.** A short spike builds a Dialog, a Select and a Menu with React Aria and Tailwind and checks keyboard and focus behavior. It verifies the current API, the Tailwind integration and the maintenance status of React Aria Components (assumption 27), and Tailwind's token restriction (assumption 28). If it fails, **Radix is the fallback**, after its own maintenance status is checked.
15. **Why not Radix:** it is simpler and better known, but its maintenance status is unverified, and React Aria's accessibility track record is stronger as far as I know. It stays as the fallback.
16. **Why not build our own for the hard components:** dialog focus management, menu keyboard navigation, select and combobox semantics, tooltips and toast live regions are exactly where homemade components fail users, which would contradict the accessibility goal. Simple components do not carry that risk, so they stay ours.

### Rules: dark mode

17. **Light only for the core scope.** Every color goes through semantic tokens so a dark mapping can be added later (rule 11 keeps hard-coded colors out).
18. **Dark mode is a listed stretch item.** It would involve: a second value set for each semantic token (under a class or `prefers-color-scheme`), contrast re-checks for every pair in the dark set, hairline retuning (hairlines behave differently on dark surfaces), a review of shadows and images, a toggle and its persistence if manual, and axe and Playwright runs in both themes.

### The hairline versus accessibility tension (decided)

Pale hairlines usually fail the WCAG 2.2 non-text contrast requirement (3:1) when they are the only thing marking a control's edge, for example an input. The decision:

- **The `hairline border` token is decorative only** (cards, dividers, table rules). It has no contrast minimum.
- **A seventh semantic token, `control-border`, marks interactive control boundaries** (inputs, selects, outline buttons). It is tuned to meet 3:1 against its surface and **no more**, so it stays as close to the Apple-like restraint as accessibility allows.
- **The contrast test classifies every semantic pair** as *decorative* (no minimum), *UI component or focus indicator* (3:1) or *text* (4.5:1), and fails on an unclassified pair.

19. **Interactive control boundaries use `control-border`.** Using the hairline token on an interactive control is a defect.

### When B or C would be the right call instead

- **B (CSS Modules + custom properties):** the design system itself is meant to be the showcase; markup readability matters more than speed; or Tailwind's token restriction cannot be held by config and lint (assumption 28 in the brief fails). Cost of switching: component class names are rewritten one by one, while the CSS-variable tokens carry over unchanged, which keeps the move bounded.
- **C (full component library):** internal tools where speed matters more than a distinct identity; a small team without design skills; or many complex components (data grids, date pickers) needed quickly. Cost of switching: the Apple-like identity is largely given up.

### Confirmed defaults

- **Mechanical accessibility checks:** a unit test over the semantic token pairs (pure logic, fits ADR 0008), plus automated axe checks in component tests and the Playwright smoke suite (tooling to verify), and a **manual screen-reader pass at the polish phase** on the core flows.
- **One open-licence icon set**, chosen in the design-foundation step. No Storybook.
- **Permission-gated controls:** a control is **hidden** when the role can never use it, and **disabled with a reason** when it is only temporarily unavailable (for example a plan limit, with an upgrade prompt). This is written into `docs/design-principles.md`. The server remains the source of truth (ADR 0004).
- **The Apple look is checked on an Apple device at the polish phase.**

## Consequences

**Easier**
- A consistent, restrained look enforced by build and lint, not by memory.
- Hard accessibility behavior comes from a library built for it; simple components stay light and readable.
- Dark mode, or a move to CSS Modules, is bounded work because everything flows from tokens.

**Harder**
- Tailwind's token restriction depends on tooling whose availability I have not verified; if it cannot be held, B is the fallback.
- The 4px base, weights 400 and 500 (600 for headings only) leave little room: dense tables and strong hierarchy must be solved mostly with size, colour and spacing.
- Two kinds of component (React Aria and our own) must feel like one family.

**Known gaps (named, not hidden)**
- **The upgrade prompt must respect permissions.** Billing is owner-only (ADR 0004), so a member who hits a plan limit sees the reason and a prompt to ask an owner, not an upgrade button. This is for the design principles to specify.
- **Maintenance status** of React Aria Components, Tailwind's current configuration approach and Radix (the fallback) is unverified until the design-foundation spike.
- **"Apple-like" is subjective.** The design principles must turn it into rules a reviewer can check.
- **No visual regression testing.** Contrast and structure are tested; appearance is reviewed by eye.
- **Accessibility automation catches only part of the problem.** The manual keyboard and screen-reader pass is part of the plan, not optional.
- **Inter self-hosting** has a loading cost and a flash-of-fallback risk on non-Apple devices; the loading strategy is decided at implementation.
- **No full design system** (by choice): consistency across a growing UI rests on tokens and review.
- **Windows reality:** you will see the Inter fallback on your own machine, not SF, so the Apple look is checked on an Apple device at the polish phase (confirmed).

**Required tests** (`CLAUDE.md` rule 6 and ADR 0008)
- **Contrast:** a unit test computes the contrast ratio for every semantic pair against its class (text 4.5:1, UI components and focus indicators 3:1, decorative no minimum) and fails on an unclassified pair. It covers `control-border` against its surface (at least 3:1) and classifies `hairline border` as decorative.
- **Control borders:** a component test or lint check fails if an interactive control uses the hairline token instead of `control-border`.
- **Permission-gated display (ADR 0008 component tests):** a control is hidden for a role that can never use it, disabled with a visible reason when temporarily unavailable, and the upgrade prompt appears only for a role with the billing permission.
- **Token discipline:** a violating fixture with a hard-coded color (hex, rgb, hsl or named, in CSS, inline styles and Tailwind arbitrary values) fails lint; a fixture using a default Tailwind palette class fails the build or lint (meta-tests, ADR 0008).
- **Accessibility checks:** axe finds no violations at the chosen standard on the `/design` page and the core pages (tooling to verify).
- **Keyboard:** our compositions of dialog, menu, select, tabs, tooltip and toast are keyboard operable, trap and restore focus correctly, and announce toasts.
- **Own components:** the button is a real button, the table has table semantics, a badge carries a text label (never color alone), and every interactive own component shows a visible focus indicator.
- **Reduced motion:** with `prefers-reduced-motion`, motion is removed or reduced.
- **`/design` page:** the production build does not contain the route.
- **Fonts:** no SF font files are present in the build output; Inter is self-hosted.

## Diagram

Decision flow (source: [docs/diagrams/0009-styling-decision.mmd](../diagrams/0009-styling-decision.mmd)):

```mermaid
flowchart TD
    Q{"How is the UI styled and<br/>made accessible?"}
    Q --> S["Styling method"]
    Q --> P["Accessible primitives"]
    Q --> M["Dark mode"]

    S --> SA["A. Tailwind with restricted semantic tokens"]
    S --> SO["B. CSS Modules + custom properties<br/>C. Full component library"]
    P --> PA["A. React Aria Components,<br/>only where accessibility is hard"]
    P --> PO["B. Radix UI Primitives<br/>C. Build our own"]
    M --> MA["A. Light only, dark-ready tokens"]
    M --> MO["B. Light + dark by system setting<br/>C. Light + dark with a toggle"]

    SA ==>|"chosen (ADR 0009)"| RS["Default palette and arbitrary values blocked<br/>seven semantic tokens in two layers, 4px base with 8px rhythm<br/>weights 400 and 500 (600 for headings), 1px borders, visible focus rings"]
    PA ==>|"chosen"| RP["Dialog, menu, select, tabs, tooltip, toast from React Aria<br/>button, badge, card, table are our own"]
    MA ==>|"chosen"| RM["Every color goes through semantic tokens<br/>lint blocks hard-coded colors"]

    SO -.->|"revisit if"| TS["B: the design system is the showcase or token discipline cannot be held<br/>C: internal tools where speed beats identity"]
    PO -.->|"fallback"| TP["B: if React Aria fails verification, after checking maintenance<br/>C: not for hard components"]
    MO -.->|"listed stretch"| TM["Dark mapping, contrast re-checks, hairline retuning"]

    classDef chosen stroke-width:3px
    class SA,PA,MA chosen
```

Token layers and the checks around them (source: [docs/diagrams/0009-token-layers.mmd](../diagrams/0009-token-layers.mmd)). There is deliberately no component-level token layer.

```mermaid
flowchart TD
    prim["Primitive tokens<br/>raw values: palette steps, 4px base spacing with 8px rhythm,<br/>type sizes, weights 400 and 500 (600 for headings), radius"]
    sem["Semantic tokens<br/>surface, text, muted, hairline border (decorative),<br/>control-border, accent, danger"]
    tw["Tailwind theme<br/>default palette off, arbitrary values blocked"]
    comp["Components<br/>React Aria for the hard ones, our own for the simple ones"]
    app["Pages in apps/web"]
    design["Dev-only /design page<br/>shows the tokens and base components"]
    test["Contrast test over every semantic pair<br/>text 4.5:1, controls and focus 3:1, decorative no minimum"]
    lint["Lint blocks hard-coded colors"]
    dark["Stretch: dark mapping<br/>a second value set for the semantic tokens"]

    prim --> sem --> tw --> comp --> app
    comp --> design
    sem --> test
    lint -.-> comp
    lint -.-> app
    dark -.-> sem
```

Who builds which component (source: [docs/diagrams/0009-component-ownership.mmd](../diagrams/0009-component-ownership.mmd)):

```mermaid
flowchart LR
    subgraph RA["React Aria Components, where accessibility is hard"]
        d["Dialog"]
        m["Menu"]
        s["Select"]
        t["Tabs"]
        tt["Tooltip"]
        to["Toast"]
    end
    subgraph own["Our own components, simple semantics"]
        b["Button"]
        bd["Badge"]
        c["Card"]
        tb["Table"]
    end
    RA --> styled["Styled with Tailwind and the semantic tokens"]
    own --> styled
    RA -.->|"fallback if verification fails"| radix["Radix UI, after checking its maintenance status"]
```

This ADR defines no data model and no request flow, so it has no ER or sequence diagram.

## How I'd explain this in an interview

"The styling is Tailwind, but locked down: the default palette and arbitrary values are disabled or linted, so the only colours available are seven semantic tokens, surface, text, muted, hairline, control-border, accent and danger, built in two layers, primitive then semantic. That keeps the Apple-like restraint a build rule instead of a habit. For accessibility I use React Aria Components only for the components where it's genuinely hard, dialogs, menus, selects, tabs, tooltips and toasts, and write the simple ones myself with real button and table elements. Every semantic colour pair is contrast-checked in a unit test, and I had to face a real tension: pale hairline borders look right but fail the 3:1 contrast requirement for control boundaries, so hairlines are decorative only and controls use a separate control-border token tuned to exactly 3:1. Dark mode is deliberately out of the core scope, but because everything goes through semantic tokens it's a bounded step later. The honest weaknesses are that Tailwind's discipline depends on tooling I verify in a spike before building any screens, and that I develop on Windows, so I check the SF look on an Apple device at the polish phase."

**Περίληψη:** Επιλέξαμε Tailwind με απενεργοποιημένη την προεπιλεγμένη παλέτα και τα arbitrary values, επτά σημασιολογικά tokens (συμπεριλαμβανομένου του control-border) σε δύο επίπεδα, React Aria Components μόνο για τα δύσκολα προσβάσιμα στοιχεία (dialog, menu, select, tabs, tooltip, toast) και δικά μας απλά components. Στόχος είναι WCAG AA με έλεγχο αντίθεσης για κάθε ζεύγος tokens, ενώ το dark mode μένει stretch με ήδη έτοιμα tokens. Η βασική ένταση είναι ότι τα αχνά hairline περιγράμματα αποτυγχάνουν στην αντίθεση 3:1 για τα πεδία, γι' αυτό είναι διακοσμητικά μόνο και τα πεδία χρησιμοποιούν το token control-border, ρυθμισμένο ακριβώς στο 3:1. Η συντήρηση του React Aria και οι δυνατότητες lint του Tailwind θα επαληθευτούν σε spike πριν από οποιαδήποτε οθόνη.

## Amendments

Appended, dated entries. The original text above is never edited; each entry names the rule it refines, what changed, and the evidence. The evidence is a decision note of the [project brief](../project-brief.md) and a test that fails when the claim is false. All three come from step (d), the design foundation, and are applied at its close.

### 2026-10-30: the toast is our own, not React Aria's (A5)

- **Original rule refined:** rule 12 ("React Aria Components is used only where accessibility is hard: dialog, menu, select, tabs, tooltip and toast"), rule 16 (toast live regions are where homemade components fail), the keyboard line of "Required tests" as it concerns the toast, and the component-ownership diagram.
- **What changed:** five of the six components of rule 12 are React Aria wrappers (`apps/web/src/components/{dialog,select,menu,tabs,tooltip}.tsx`, `react-aria-components` pinned exactly at 1.22.1). **The toast is our own** (`components/toast.tsx`): a labelled region and a polite live region that are in the page from the start, a toast added inside them, F6 to reach the region, Escape to close a toast, hover and focus pausing every timer, and a dismiss button with a text name. React Aria's toast is an `UNSTABLE_` export, and its region renders nothing while the queue is empty, so its landmark and its alert appear together with the first message; that fails the live-region criteria that were committed before the spike, and the pre-registered rule then said to build our own. No `UNSTABLE_` export is used anywhere: lint (`design:unstable-api`) bans them in `apps/web/src` with no exception, and `design:react-aria` keeps every React Aria import inside `components/`. The candidate amendment said "pin the version and keep the fallback"; the result was stronger than that, so the wording became "our own toast". **Rule 16's warning now applies to our code:** we own about 170 lines of live-region logic, which is what rule 16 said not to improvise. It is covered by five criteria with a naive version that fails, and by mutations, but a screen reader has not yet been run against it. Rule 13's list (button, badge, card, table) is not amended here; step d3c also built Input and Icon as our own components (notes N113 and N114), and the amended diagram below shows them so that it is true.
- **Evidence:** notes N107 and N108. `apps/web/test/spike/toast-library.test.tsx` runs the library toast through the committed criteria and it fails both live-region ones ("a labelled landmark region exists before any toast", "announces into a live region that already exists"). `apps/web/test/spike/toast.test.tsx` runs our toast through five criteria, all passing, and a naive toast whose container exists only with its first message fails four. Mutations of `toast.tsx`, each turning tests red and restored: the region rendered only with a toast (2), focus no longer pausing the timers (1), F6 listening for F7 (1), a dismiss button without text (3). `apps/web/test/spike/pins.test.ts` holds the exact pin. **Limits:** jsdom can show attributes and focus, not speech; whether F6 reaches the library's region is undetermined in jsdom; the manual screen-reader pass is a row of the landing table.
- **What the spike showed:** The ready-made toast only puts its announcement area on the page at the same moment as the first message, so a screen reader can miss it; a small version of our own that keeps the area on the page from the start passed the same checks.
- **Amended diagram** (source: [docs/diagrams/0009-component-ownership-amended.mmd](../diagrams/0009-component-ownership-amended.mmd)). The original ownership diagram above is not edited:

```mermaid
flowchart LR
    %% ADR 0009, amended 2026-10-30 (candidate amendment A5): the toast is our own, not React Aria's.
    %% Source of the diagram embedded in the Amendments section of docs/adr/0009-ui-styling-approach.md.
    %% The original diagram, 0009-component-ownership.mmd, is unchanged. Keep this one and its embedded copy in sync.
    subgraph RA["React Aria Components, where accessibility is hard"]
        d["Dialog"]
        m["Menu"]
        s["Select"]
        t["Tabs"]
        tt["Tooltip"]
    end
    subgraph own["Our own components"]
        b["Button"]
        i["Input"]
        bd["Badge"]
        c["Card"]
        tb["Table"]
        ic["Icon"]
        to["Toast<br/>always-mounted region and live region"]
    end
    RA --> styled["Styled with Tailwind and the semantic tokens"]
    own --> styled
    lib["React Aria UNSTABLE_ toast<br/>fails the live-region criteria<br/>banned by lint in apps/web/src"] -.->|"not used"| to
    RA -.->|"fallback if verification fails (not needed for these five)"| radix["Radix UI, after checking its maintenance status"]
```

- **Caused by:** candidate amendment A5 of the project brief, raised by assumption 27 and checklist S12 (sub-step d2).

### 2026-10-30: the reason for React Aria is its accessibility record, not a Radix maintenance concern (A12)

- **Original rule refined:** the options text for accessible primitives ("B. Radix UI Primitives ... I have seen unverified talk of slowed maintenance"), rule 15 ("Why not Radix: ... its maintenance status is unverified, and React Aria's accessibility track record is stronger as far as I know"), and the known gap "Maintenance status of React Aria Components, Tailwind's current configuration approach and Radix (the fallback) is unverified".
- **What changed:** the maintenance concern about Radix is **withdrawn**: it was talk I could not verify, and the release data does not support it. The reason for choosing React Aria is its accessibility record and that it is unstyled, so Tailwind styles it through its own `data-hovered:`, `data-selected:` and similar variants with no plugin. The spike checked both claims for our cases: five of the six components passed all 32 criteria, and `tailwindcss-react-aria-components` was not needed. **What this does not show:** Radix was never run against the same criteria, so the spike shows that React Aria is sufficient, not that it is better. Radix stays the fallback of rule 14, now with a maintenance check on record, and it is untested against our criteria.
- **Evidence:** the "Maintenance (27h)" row of "Sub-step d2: results" in the brief, checked on 2026-10-29. `react-aria-components` 1.22.1 (2026-10-09): 5 stable releases in the last 90 days, 2 in the 90 before, 12 in 12 months; `adobe/react-spectrum` not archived, last push 2026-10-28. `radix-ui` 1.8.1 (2026-10-12): 3 stable releases in the last 90 days (5 were counted on 2026-10-21; the window moved); `radix-ui/primitives` not archived, last push 2026-10-14. Tests: the criteria files under `apps/web/test/spike/` (dialog, select, menu, tooltip and tabs, each with a naive version that fails), `state-styling.test.ts` (every state is styled with native variants, no brackets, and a test fails if the plugin appears in `package.json`) and `pins.test.ts` (exact pin, with a caret as the control). Notes N107 to N110.
- **What the spike showed:** I had written that Radix might be neglected, and the numbers say it is not; React Aria wins on its accessibility record and on how cleanly it takes our styling, not because the alternative is abandoned.
- **Caused by:** candidate amendment A12 of the project brief, applicable after S12 confirmed the choice (sub-step d2).
- **No diagram changes:** the decision flow is unchanged (React Aria chosen, Radix the fallback); only the stated reason changed.

### 2026-10-30: Tailwind cannot switch off arbitrary values, so lint is their only guard (A17)

- **Original rule refined:** rule 1 ("Tailwind's default palette and arbitrary values are disabled or linted"), rule 11 (lint blocks hard-coded colors), the decision's "Strongest argument against Tailwind", and the consequence "Tailwind's token restriction depends on tooling whose availability I have not verified". The words "disabled or linted" **hold as written**; this entry says which of the two is true for each thing.
- **What changed:** **Disabled, by construction:** the default palette, spacing, radii and type scale. `index.css` imports only `tailwindcss/preflight.css` and `tailwindcss/utilities.css`, never the default theme, so those classes do not exist; `--color-*: initial` is a second guard if a later import brings the theme back. **Linted, and only linted:** arbitrary values (`p-[13px]`, `bg-[#ff0000]`, `data-[open]:`, `w-(--x)`) and arbitrary opacity (`bg-text/40`). Tailwind compiles every one of them into a rule even with the default theme absent, so there is no second guard: if the lint rule is removed, the class works. The guards are `design:arbitrary-value`, `design:opacity` (an opacity is allowed only for a derived state listed in `derived-states.json`), `design:color-literal`, `design:token-role` and `design:inline-style` in `eslint.config.js`, and a scanner in `tools/` for CSS and HTML, which core ESLint cannot read. The fallback condition of "When B or C would be the right call" (Tailwind's token restriction cannot be held by config and lint) did not occur. **Limits, recorded in `docs/design-principles.md`:** lint reads strings, not classes, so a class assembled at run time is not seen, and there is no detector for a class that names nothing (note N101).
- **Evidence:** notes N103 and N105. `apps/web/test/design/palette.test.ts` compiles the real stylesheet entry with Tailwind: the default palette and `p-5` make no class, the same tokens with the default theme imported make `bg-red-500` and `p-5`, and the block "known limits of Tailwind itself" shows `p-[13px]`, `bg-[#ff0000]`, `bg-text/40` and `data-[selected]:bg-accent` each producing a rule. `tools/test/lint-design.test.ts` proves each lint rule fails on its violating fixtures (75 annotated expectations in five fixtures, scope controls, bypass attempts) and on mutations of the real config, each caught and restored; `tools/test/design-css.test.ts` does the same for the scanner (a colour injected into the real `index.css` is flagged).
- **What the spike showed:** Tailwind can remove its ready-made colours and sizes, but it cannot refuse a value you type in yourself, so the rule against typing one is enforced by our own lint and by nothing else.
- **Caused by:** candidate amendment A17 of the project brief, raised by assumption 28 (step d1).
- **No diagram changes:** "arbitrary values blocked" in the original diagrams stays true, because lint blocks them; this entry only says that lint is what blocks them.

**The original text above is unchanged.**

### 2026-11-20: the visual identity, proposal B, previewed on `/design` only (orgs-and-invites stop 1)

- **What was decided.** The owner's decision D1 = B of the orgs-and-invites plan (brief note N323): an indigo brand colour as the accent, a monogram and a wordmark, initials avatars, empty states with the icon in a soft circle, and a tinted wash behind the auth pages. No dark mode (rules 17 and 18 unchanged). **Nothing is used by a screen of the app until the owner approves it on `/design`, where the hue may still change.**
- **What it changes in this ADR, and what it does not.**
  - **Rule 1 (seven tokens) is unchanged.** The brand colour is a new value for `accent`, not an eighth token.
  - **The wash is a derived state** (`accent` at 4% over the surface, `derived-states.json`), like the six that already exist. It is the one tinted background. It goes behind the auth pages only, and it is the single exception to the design principles' "Don't add a tinted section background".
  - **Rule 11 holds.** The one new raw colour, the primitive `--indigo-700: #4338ca`, is in `tokens.css`, the only file allowed to hold one.
- **How the preview works** (the diagram below):
  - No token names the primitive yet, so today's accent is still `#0066cc` everywhere in the app.
  - The dev-only `/design` page imports `design-page/identity-preview.css`. That file holds one rule: `.identity-b { --color-accent: var(--indigo-700); }`.
  - A switch at the top of the page puts that class on the page's `<main>`, with proposal B as the default. Every utility that names the accent reads `var(--color-accent)`, so every use of the accent inside turns indigo: fills, links, the tints, the focus ring, the wash, the monogram, avatars and empty states.
  - The page and the contrast test measure exactly that rule. `src/design/identity.ts` reads the file, and `checkPairs` takes the rule's body as overrides.
- **New components** (closed props, each refusing an empty label):
  - `components/brand.tsx`: the monogram, an S drawn as two arcs in the surface colour on an accent square, decorative; the wordmark, the monogram and the product's name `APP_NAME` as real text.
  - `components/avatar.tsx`: initials, the first grapheme of the first and last words, upper-cased without the machine's locale; the accent on the selected tint, hidden next to the name. No Gravatar, which would send a hash of the address to a third party.
  - `components/empty-state.tsx`: an icon in a soft circle (the selected tint), a heading at the caller's level, one sentence, at most one action.
  - The icon set gains `mail` and a closed `large` size (24px), for the empty state.
- **The new pairs and the accent pairs, measured** (the ratio cut to two decimals, as `/design` shows it; text 4.5:1, UI 3:1, decorative none):

  | Pair | Class | Today (blue) | Proposal B (indigo) |
  |---|---|---|---|
  | text on wash (new) | text | 15.90:1 | 15.77:1 |
  | muted on wash (new) | text | 5.66:1 | 5.61:1 |
  | accent on wash (new) | text, and ui for the focus ring | 5.26:1 | 7.40:1 |
  | hairline on wash (new) | decorative | 1.18:1 | 1.17:1 |
  | selected-tint on surface (new) | decorative | 1.15:1 | 1.17:1 |
  | accent on surface | text and ui | 5.56:1 | 7.90:1 |
  | surface on accent-hover | text | 4.66:1 | 6.30:1 |
  | accent on selected-tint | text | 4.82:1 | 6.71:1 |
  | accent on hover-tint | text | 4.93:1 | 7.00:1 |
  | accent on pressed-tint | text | 4.54:1 | 6.45:1 |

- **Guards** (each with a control or a mutation of the real file; brief note N329):
  - **The preview rule:** it is exactly one rule for `.identity-b` that sets the accent and nothing else. `checkPairs` refuses an override that is not an existing semantic token.
  - **Contrast:** every pair passes in both identities, and the values of proposal B are pinned. Each new text or UI pair turns red under a mutation that crosses its minimum.
  - **The scoped rule reaches every accent use:** every accent utility compiles to `var(--color-accent)`. The control, with the tokens inlined, shows a rule the preview could not reach.
  - **No screen uses it:**
    - no declaration of `tokens.css` refers to the primitive;
    - only the `/design` entry imports the rule, and the class appears in no other source file;
    - the production build holds no `.identity-b` and no `var(--indigo-700)`.
  - **The rendered colour check** covers the new section, the wash included.
- **Strongest argument against (from the plan):** it breaks two written rules for the sake of identity, every accent pair has to be re-checked, and the colour is a matter of taste, not engineering.
- **Stated limit:** the primitive's own declaration, unused, ships in the production stylesheet until the approval. A test pins that it is declared once and used nowhere.
- **What follows the owner's approval** (a later stop, before the first screen uses any of it):
  1. One line in `tokens.css`: the accent becomes `var(--indigo-700)`.
  2. The preview rule, its class and the switch are deleted.
  3. The wash goes behind the auth pages.
  4. The design principles lose the word "proposal".
- **Caused by:** the orgs-and-invites plan, decision D1 (brief notes N322 to N323), and the instruction for stop 1 (N327).
- **Diagram:** the preview and its guards (source: [docs/diagrams/0009-identity-preview.mmd](../diagrams/0009-identity-preview.mmd)).

```mermaid
%% ADR 0009 amendment of 2026-11-20: the visual identity, proposal B, previewed on /design only (orgs-and-invites stop 1).
%% Source of the diagram embedded in docs/adr/0009-ui-styling-approach.md. Keep the copies in sync.
flowchart TD
    P["tokens.css: the primitive --indigo-700<br/>(the only new raw colour; no token names it)"]
    T["tokens.css: --color-accent = var(--blue-600)<br/>(today's accent, unchanged)"]
    R["design-page/identity-preview.css:<br/>.identity-b, --color-accent = var(--indigo-700)<br/>(one rule, the accent only)"]
    D["design-page/main.tsx<br/>(the /design entry, dev only)"]
    A["src/main.tsx<br/>(the app: every screen)"]
    S{"The switch on /design:<br/>proposal B or today?"}
    PB["main.identity-b: every accent use in the page<br/>(fills, links, tints, the focus ring, the wash,<br/>the monogram, avatars, empty state) is indigo"]
    TD2["Today's blue, as the app shows it"]
    C["checkPairs(tokens, pairs, states, rule body):<br/>every pair measured twice, today and proposal B,<br/>shown live on /design and asserted by the tests"]
    G1["Guard: no declaration of tokens.css refers to the primitive"]
    G2["Guard: only the /design entry imports the rule,<br/>and the production build holds no .identity-b"]
    G3["Guard: every accent utility reads var(--color-accent),<br/>so the scoped rule reaches it"]
    OK{"The owner approves<br/>proposal B on /design?"}
    PRO["Later stop: --color-accent = var(--indigo-700)<br/>in tokens.css, the preview rule and its class deleted,<br/>the wash used behind the auth pages"]
    HUE["The owner changes the hue: one value of the primitive,<br/>every ratio on /design and in the tests recomputed"]

    P --> R
    T --> A
    R --> D
    D --> S
    S -->|"proposal B (default)"| PB
    S -->|today| TD2
    R --> C
    T --> C
    T -.-> G1
    D -.-> G2
    A -.-> G2
    R -.-> G3
    PB --> OK
    OK -->|yes| PRO
    OK -->|"another hue"| HUE
    HUE --> PB
```

- **Περίληψη:** η πρόταση B της οπτικής ταυτότητας υπάρχει μόνο στη σελίδα `/design`. Ένας κανόνας με scope βάφει indigo κάθε χρήση του accent, ενώ η εφαρμογή μένει μπλε. Τα tokens μένουν επτά. Το wash είναι νέο derived state (accent στο 4%), μόνο πίσω από τις σελίδες auth. Κάθε νέο ζεύγος μετριέται και για τις δύο ταυτότητες και έχει mutation proof. Η αλλαγή στην εφαρμογή είναι μία γραμμή, μετά την έγκριση του owner.

**The original text above is unchanged.**

### 2026-11-25: proposal B is the app's identity (orgs-and-invites stop 6a)

- **What was decided.** The owner approved proposal B as shown on `/design` on 2026-11-23 (brief note N333), and the instruction for stop 6a made it the app's identity: the indigo is no longer a preview but the value of `accent` for every screen. This amendment records what the amendment of 2026-11-20 listed under "What follows the owner's approval", as done.
- **What changed, item by item** (the four steps of the 2026-11-20 amendment):
  1. **One line in `tokens.css`:** `--color-accent: var(--indigo-700)`. The blue primitive `--blue-600` is **deleted**, not kept beside it, so no second accent value is left to drift back. Rule 1 (seven tokens) and rule 11 (raw colours only in `tokens.css`) hold.
  2. **The preview is deleted:** the rule `design-page/identity-preview.css`, the class `identity-b`, the module `src/design/identity.ts` (its `pairKey` moved to `pairs.ts`) and the switch on `/design`. `checkPairs` loses its `overrides` parameter, which existed only for the preview. `/design` shows the identity the app uses, with one ratio and one result per pair (no "today" column).
  3. **The wash goes behind the auth pages:** a frame `AuthPage` in `screens/page.tsx`, used by login, sign-up, check your email, forgot password, verify and reset. The wash fills the viewport, the wordmark stands on it, and the page itself is a surface panel with a hairline edge, as the `/design` sample showed. **Why a panel and not the form straight on the wash:** an input's or a secondary button's `control-border` edge on the wash is not a classified pair, so every field, button and link stays on the surface; only the wordmark's text (`text on wash`) is on the wash. The rendered-pair check would report a field put on the wash (a control in `test/screens/auth-frame.test.tsx`).
  4. **The design principles lose the word "proposal"** (version 3, the identity live).
- **What it does not change.** No new token, no new derived state, no new pair: the six pairs of the 2026-11-20 amendment are kept and every pair is measured once, in the one identity. The measured values are the ones recorded for proposal B (accent on surface 7.90:1, surface on accent-hover 6.30:1, accent on selected-tint 6.71:1, text on wash 15.77:1, muted on wash 5.61:1, accent on wash 7.40:1), pinned by `test/design/identity.test.ts`.
- **Guards** (each with a control or a mutation of the real file; brief notes N374 to N376):
  - the accent token names the indigo, which is declared once and named by exactly one token; no `--blue-` and no `#0066cc` are left in `tokens.css`; the preview's files are gone and no source names the preview class or module;
  - every pair passes, and each of the identity's text and UI pairs turns red under a mutation that crosses its minimum;
  - every accent utility reads `var(--color-accent)` (the control with the tokens inlined holds a fixed value);
  - the wash is painted by `AuthPage` and by the dev-only `/design` page only, and in `screens/page.tsx` by `AuthPage`, not by `Page`;
  - the production build holds `--color-accent:var(--indigo-700)`, and no `identity-b`, `--blue-600` or `#0066cc`;
  - **in a real browser** (the e2e suite, run locally on 2026-11-25): axe with colour contrast at 390 and 760 px on every auth screen, now on the wash, finds nothing.
- **The protected suite** `test/design/identity.test.ts` changed its claims with the identity: 52 tests of the preview became 49 of the live identity (the four preview-rule tests and the three "no screen uses it" tests are gone; the "one value, no preview left" and "wash behind the auth pages only" tests are new). Its `minTests` is 49 (brief note N375).
- **Strongest argument against (unchanged from the plan):** the colour is a matter of taste, and every accent pair had to be re-checked; both were done, and the hue can still change with one value of the primitive, every ratio recomputed by the tests and on `/design`.
- **Caused by:** the owner's approval of stop 1 (N333) and the instruction for stop 6a (N373).
- **Diagram:** the identity as built (source: [docs/diagrams/0009-identity-live.mmd](../diagrams/0009-identity-live.mmd)). The diagram of the 2026-11-20 amendment above is a dated snapshot of the preview and is not edited (`CLAUDE.md` rule 10).

```mermaid
%% ADR 0009 amendment of 2026-11-25: the visual identity, proposal B, is the app's identity (orgs-and-invites stop 6a).
%% Source of the diagram embedded in docs/adr/0009-ui-styling-approach.md. Keep the copies in sync.
flowchart TD
    P["tokens.css: the primitive --indigo-700 #4338ca<br/>(the blue primitive is deleted)"]
    T["tokens.css: --color-accent = var(--indigo-700)<br/>(one line; still seven tokens)"]
    U["Every accent utility reads var(--color-accent):<br/>fills, links, tints, the focus ring, the wash,<br/>the monogram, avatars, empty states"]
    A["src/main.tsx: every screen of the app"]
    D["design-page/main.tsx: /design (dev only)<br/>shows the identity, one ratio column, no switch"]
    W["screens/page.tsx AuthPage: the wash (accent 4%)<br/>behind the auth pages; the page a surface panel on it"]
    C["checkPairs(tokens): every pair measured once,<br/>the identity's values pinned (identity.test.ts)"]
    G1["Guard: the accent names the indigo; no blue, no preview<br/>rule, class or module left anywhere in src"]
    G2["Guard: the wash is painted by AuthPage and /design only"]
    G3["Guard: the production build holds --color-accent:var(--indigo-700)<br/>and no #0066cc"]

    P --> T --> U
    U --> A
    U --> D
    U --> W
    T --> C
    T -.-> G1
    W -.-> G2
    A -.-> G3
```

- **Περίληψη:** η πρόταση B είναι πλέον η ταυτότητα της εφαρμογής: το accent είναι το indigo σε μία γραμμή του `tokens.css`, το παλιό μπλε σβήστηκε, και η προεπισκόπηση (κανόνας, κλάση, διακόπτης) αφαιρέθηκε. Το `/design` δείχνει μία ταυτότητα. Το wash μπαίνει πίσω από τις σελίδες auth, με τη σελίδα ως πάνελ surface ώστε κανένα πεδίο να μην ακουμπά το wash. Τα tokens μένουν επτά και κάθε ζεύγος μετριέται μία φορά.

**The original text above is unchanged.**
