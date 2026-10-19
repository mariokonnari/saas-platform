# ADR NNNN: <Title>

- **Status:** Proposed | Accepted | Superseded by ADR-XXXX
- **Date:** YYYY-MM-DD

## Context

What problem are we solving? What constraints apply (scope, security, tenancy, cost, learning goals)? What happens if we do nothing?

## Options

### Option A: <name>
- How it works:
- Pros:
- Cons:

### Option B: <name>
- How it works:
- Pros:
- Cons:

### Option C: <name> (optional)
- How it works:
- Pros:
- Cons:

## Decision

Which option was chosen, and why.

- **Recommendation at the time:**
- **Strongest argument against the chosen option:**
- **Why we accepted that risk:**

## Consequences

- What becomes easier?
- What becomes harder?
- Known risks, gaps, and follow-ups.
- What tests are required (especially for auth, permissions, tenancy)?

## Diagram

Embed the Mermaid diagram here and keep the source in `docs/diagrams/`. Use an ER diagram for data, a sequence diagram for flows, a flowchart for decisions.

```mermaid
flowchart TD
    A[Problem] --> B{Decision}
    B -->|Option A| C[Outcome]
    B -->|Option B| D[Outcome]
```

Source: `docs/diagrams/NNNN-<slug>.mmd`

## How I'd explain this in an interview

A 60-second, plain-language answer: what the problem was, what I chose, what I gave up, and what I'd revisit at scale.

**Περίληψη (Greek summary):** 2-3 sentences on the decision and its main tradeoff.
