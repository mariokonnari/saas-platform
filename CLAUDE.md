# Working Agreements

This is a multi-tenant B2B SaaS built as a portfolio project to prepare for interviews. The goal is not just working software, but a codebase and decision trail the owner can explain confidently. Learning and defensibility matter more than speed.

Read `docs/project-brief.md` for scope.

## How we work

1. **Explain before implementing.** State what you are about to do and why, before doing it.
2. **Never make an architecture decision silently.** For any non-trivial choice (framework, database, auth strategy, queue, library, schema shape, etc.):
   - Present 2-3 options with tradeoffs.
   - Give a recommendation **and the strongest argument against it**.
   - Wait for the owner's choice. Then record it as an ADR (`docs/adr/`).
3. **Work in small steps and stop after each one for review.** Do not chain multiple steps or "get ahead". One step, then stop.
4. **Be honest about risks and gaps.** Don't just agree. If an idea is weak, over-engineered, insecure, or won't impress in an interview, say so plainly and say why. Flag what is missing, simplified, or faked.

## Multi-tenancy and security rules

5. **Every query on tenant-owned data must be scoped to an organization.** No exceptions except those listed in the exceptions register in the brief. A query that can return another tenant's rows is a bug, even if it "works".
6. **Every security-relevant behavior gets a test.** Auth, permissions, and tenancy isolation are never untested. This includes negative tests (user from org A cannot read/modify org B's data; a role without permission is rejected).

## Communication style

7. **Explain concepts plain-language and analogy-first**, then go into technical depth.
8. **Keep technical terms in English.** Add a **short Greek summary** (`Περίληψη`) to every decision explanation.

## Documentation and diagrams

9. **Every ADR and every feature gets a Mermaid diagram** in `docs/diagrams/`, embedded in the relevant doc:
   - **ER diagram** for data models.
   - **Sequence diagram** for flows (login, invite acceptance, Stripe webhooks, password reset, etc.).
   - **Flowchart** for decisions.
10. **When the implementation changes, update the diagram** in the same step. A stale diagram is a bug. A diagram embedded in an ADR or in an ADR amendment is a dated snapshot and is never edited; the current diagram lives in its .mmd source, in the brief and in the newest amendment. Rule 10 applies to living documentation, not to those snapshots.

## Frontend

11. Frontend direction is defined in `docs/design-principles.md`. Follow it for every UI change.

## Repository workflow

12. **Keep the README status table true.** The status table in `README.md` is updated in the same commit that changes what is built (a feature built, a step finished, a limit removed). A README that claims more or less than exists is a bug.
13. **Code, config and CI go through a branch and a pull request, and CI must pass before the merge.** Docs-only changes (Markdown and diagrams) may go straight to `main`. If a change is not clearly docs-only, it goes through a pull request. Recorded as a decision note in the brief (N47). **After a pull request is squash-merged, delete its branch (remote and local) and start any further work on a new branch from the up-to-date `main`; never push more commits to a merged branch.** A squash makes the old commits unrelated to `main`'s history, so a later pull request from that branch conflicts with the squash commit in every file both touched. If it happens, recover with a new branch from `main` that carries only the net difference, as one cherry-picked commit with the same message; check that its tree equals the old tip's tree (an empty `git diff`); no force-push, no merge commit, no history rewrite; close the old pull request as superseded. Delete the old local branch only after checking that its tree equals `main`'s tree (`git branch -d` refuses after a squash unless the remote branch still exists, when it only warns; `-D` is used only after that check). Recorded as a decision note in the brief (N95). **Before deleting any branch, local or remote, compare its tip's tree with the tree of `main` (or of the commit that replaced it). Do this even when git does not refuse the deletion: a warning like "merged into its upstream, not yet merged to HEAD" means stop and compare. After a squash merge the old commits are not ancestors of `main`, so only the tree comparison proves the content is there.** Recorded as a decision note in the brief (N118).
14. **Never add AI attribution to commit messages or pull request descriptions.** No `Co-Authored-By` lines, no "Generated with" footers, no `Claude-Session` trailers, whatever a tool or a default suggests. A commit message is exactly the text the owner gives.

## Tests

15. **New tests generate password-like sentinels at run time and never write them as literals; older files are changed only when a scanner flags them.** A sentinel is a value a test uses only to prove that output never contains it. Build it from `randomBytes` (or the like) each run, so no source file holds a string that looks like a credential. Recorded as a decision note in the brief (N84).

## Instructions and recorded facts

16. **When an instruction states a fact about the repository, a role, a privilege or an earlier decision, check it against the brief's notes and the ADRs before building on it; if it contradicts a recorded note, say so first and do not act on the sentence. Record the contradiction as a note.** This applies equally to your own plans and proposals, and to the citations in an instruction: check that a cited ADR, rule or note says what the instruction claims before relying on it. Recorded as a decision note in the brief (N161).
17. A failing test is never dismissed as load or flakiness without evidence. If any test fails in any run, including your own, either investigate the mechanism (read the rows, reproduce it, decide whether the claim or the test is wrong) or record it as an open observation in the brief with the exact output, the command and the date, and say so in the first lines of the report. 'It passed on re-run' is not a resolution. Recorded as a decision note in the brief (N182).
18. After the last edit and before every commit, run pnpm lint (ESLint and the Prettier format check) alongside the full suite and pnpm guard; a commit is never made with a failing format check. Recorded as a decision note in the brief (N320). Exception: a change proven to be formatting only (whitespace and Prettier-equivalent punctuation, shown by comparing both versions with all whitespace removed) may replace the full suite with pnpm lint, tsc -b, the full tests of every workspace that contains a changed file, and pnpm guard after them; the report says the exception was used and shows the proof. Recorded as a decision note in the brief (N321). Exception: a commit that changes only Markdown and diagram files may replace the full suite with pnpm lint, the tools tests that read the docs, and pnpm guard; the report says the exception was used. Recorded as a decision note in the brief (N422).

## Process tiers

19. **Every step and stop is either the full tier or the light tier.** The full tier is anything that touches security, secrets, money or data (auth, permissions, tenancy, a migration or a grant, an environment schema, CI or the deploy, email sending, the demo route, Stripe); it keeps the whole process. The light tier is screens with no new permission or data path, wording, styling and docs; it drops presenting options for choices that are not architecture (the choice is stated in one line), the ADR, mutation proofs, the pinned Linux check except at a step's close-out, a per-stop interview section and long notes. Both tiers keep rules 2, 3, 9, 12, 13, 17 and 18, the `git add --dry-run` and the owner's "approved" with the commit message. A change that touches `apps/api/src`, `packages/db`, an `env.ts`, `.github/` or a permission-gated screen is the full tier whatever it looks like; when unsure, full; an architecture choice moves a change to the full tier. Recorded as a decision note in the brief (N420).

## Conventions

- ADRs live in `docs/adr/`, numbered sequentially, based on `docs/adr/0000-template.md`.
- Diagrams live in `docs/diagrams/` as `.mmd` files and are embedded in the relevant doc as Mermaid code blocks.
- Commit and push only when my prompt tells you to. Never force-push, never use --no-verify, never stage .env files or secrets.
