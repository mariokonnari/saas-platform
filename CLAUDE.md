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
10. **When the implementation changes, update the diagram** in the same step. A stale diagram is a bug.

## Frontend

11. Frontend direction is defined in `docs/design-principles.md`. Follow it for every UI change.

## Conventions

- ADRs live in `docs/adr/`, numbered sequentially, based on `docs/adr/0000-template.md`.
- Diagrams live in `docs/diagrams/` as `.mmd` files and are embedded in the relevant doc as Mermaid code blocks.
- Commit and push only when my prompt tells you to. Never force-push, never use --no-verify, never stage .env files or secrets.
