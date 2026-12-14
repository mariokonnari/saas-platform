# ADR 0017: Secret scanning, before going public and on every pull request

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

The repository goes public at the end of the going-public step (ADR 0016 D7). On that day everything GitHub serves becomes readable by anyone: every branch, every tag, and the pull request refs (`refs/pull/<n>/head`), which keep the original commits of branches that were squash-merged and deleted. In this repository those refs hold 120 of the 172 commits GitHub serves (counted in stop 9). ADR 0016's amendment of 2026-12-07 moved the history scan before the first deploy and added a scanner on every pull request (option A), because after the flip every commit is public as soon as it is pushed. The landing row "A real secret scanner in CI, and the credentials inside URLs" asks for this decision as an ADR (notes N225, N428 F9, N429 (10)).

What existed before: the GitGuardian GitHub app, installed by the owner, which flagged a test literal in `06ae17e` (N225); and the repository's own rule 15 guard, which reads test files for password-like *names* given a literal, and by its own statement is not a secret scanner (it sees neither entropy nor a password inside a URL).

Everyday analogy: before the shop opens its archive to the public, an inspector goes through every drawer, including the boxes in the basement that the shelves no longer show (the pull request refs). After that, a guard at the door checks every new parcel (every commit of every pull request), with a list of the props the shop keeps on purpose (the allow-list): each prop is named by its shelf and its label, never by a whole room.

Constraints: the scanner is pinned by digest and run in a container, with no new dependency in the repository (D7); it must never print a matched value; the CI policy admits only first-party actions (`tools/test/ci-workflow.test.ts`); the workflow holds no secret; a pull request from a fork must be scanned like any other.

## Options

### Option A: Gitleaks, from its image pinned by digest
- How it works: a single Go binary in an image on GHCR and Docker Hub. `gitleaks git` reads `git log -p` over any range; a TOML configuration extends the default rules, adds rules of our own, and holds allow-list entries per rule (a file, a pattern, commits, combined with `condition = "AND"`). `--redact` replaces every match with `REDACTED`; exit 1 on any finding. MIT licence.
- Pros: offline (it never calls out); narrow allow-list entries; a commit range is a flag, so "every commit of the pull request" is one argument; the same image runs the history scan and CI.
- Cons: it matches patterns and entropy only and never checks whether a key is live; **its default rules do not flag a password inside a URL** (checked on 2026-12-08: three URL shapes, each with a 32-byte random password and a low-entropy one, no finding), so that rule is ours to write and maintain.

### Option B: TruffleHog
- How it works: hundreds of detectors, including one for credentials inside URLs; scans git history; by default it **verifies** a candidate by calling the provider with it.
- Pros: a built-in URL detector; verification tells a live key from a dead one.
- Cons: verification sends each candidate over the network and has to be switched off everywhere (one forgotten flag, and a found key is sent to a third party); exclusions are paths and comments, coarser than a file plus a pattern; AGPL-3.0.

### Option C: ggshield (GitGuardian)
- How it works: GitGuardian's command-line client; the scanning happens in GitGuardian's service.
- Pros: the same engine as the app that already flagged N225; GitGuardian's large detector set and its dashboard.
- Cons: it sends repository content to GitGuardian's API and needs an API key as a CI secret; a pull request from a fork cannot read secrets, so it would go unscanned; a new service in the CI path.

## Decision

**Option A, Gitleaks v8.30.1** (the owner, 2026-12-08), with these choices by the owner:

1. The image `ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f`, run with `docker run`, not `gitleaks-action` (a third-party action, which the CI policy refuses). v8.30.1 was published on 2026-03-21, 262 days before it was chosen, so it passes the 14-day release-age rule of `pnpm-workspace.yaml` (N204); the index digest is the same on GHCR and Docker Hub (read on 2026-12-08).
2. **The default rules stay on** (`[extend] useDefault = true`), and our rule `url-credentials` is added on top.
3. **Redaction everywhere**, CI included; **CI writes and uploads no report**.
4. **The allow-list is built from what Gitleaks flags across every ref**, not from a count written earlier; each entry is narrowest-first (a file and a pattern on the match, or a file and the commits that added an old literal), with a description saying why it is safe; no global entry and no stopword. It holds 42 entries; removing any one of them, or any one commit from an entry that lists two, makes the full scan fail (N443).
5. **The GitGuardian GitHub app stays installed** as a second, independent net: another vendor's detectors, outside this repository's configuration, so a weakened `.gitleaks.toml` does not blind it.
6. **The job repeats the workflow's `permissions: contents: read`**; the workflow-wide block stays the single source for every other job.
7. **A first push** (its "before" all zeros) scans the whole history instead of failing.

How the job runs (`.github/workflows/ci.yml`, job `secret-scan`): a checkout with the whole history and no stored credential; the range from the event (`base..head` for a pull request, every commit it adds; `before..after` for a push to `main`); both ends checked to be in the clone; a tracked `.gitleaksignore` anywhere fails the job; the scanner gets only `.git` and `.gitleaks.toml`, read-only, with no network, no capability and no new privilege; `--redact` and `--ignore-gitleaks-allow`; the job fails on any finding, and when Gitleaks scanned a different number of commits than the range holds with added lines.

**Found while building, and closed:** Gitleaks reads a `.gitleaksignore` from the working tree it scans **whatever `--gitleaks-ignore-path` says** (its debug log: "found .gitleaksignore file path=/repo/.gitleaksignore"). A pull request could have silenced its own finding by adding one with the finding's fingerprint. The job therefore gives Gitleaks no working tree (only `.git`), and refuses a tracked `.gitleaksignore` (both shown in N443).

- **Recommendation at the time:** A.
- **Strongest argument against A:** it only matches patterns and never checks whether a key is live, and its default rules do not see a password inside a URL at all, so the rule that covers the landing row's "credentials inside URLs" is a regular expression of ours: if it is wrong, nothing tells us.
- **Why we accepted that risk:** the URL rule is tested by planted values (a random password on a random host fails the job, in a new file and in an allow-listed one), the allow-list is proven to have no dead entry, and the GitGuardian app is a second engine that does not depend on our configuration. Verification (option B) would have meant sending candidates to third parties, and option C sending the code itself.

## Consequences

- **Easier:** a leaked key in any commit of a pull request turns CI red before it reaches `main`; the history scan can be repeated by anyone with Docker (`docs/local-development.md`); the configuration's entries are each a visible, reviewed change.
- **Harder:** a test that needs a credential-looking value must make it at run time (rule 15) or add a narrow entry, with its reason, in the same pull request; the job adds a Docker pull to every run.
- **Known risks and gaps:**
  - **Commits GitHub serves only by their SHA cannot be proven clean** (accepted residual risk, the owner's decision): a commit that no ref points to (a branch pushed and deleted without a pull request, or a force-pushed tip) can stay readable on GitHub by its hash, and no fetch lists it. Stop 9 scanned this machine's reflog and unreachable objects as the closest available check (two local-only commits and 715 unreachable blobs), and every real value counted zero there too.
  - **An entry allows any password for its user and host in its file**: a real password written into `apps/api/src/env.test.ts` for the user `runtime` at `127.0.0.1:5432` would pass (shown on purpose in N443, case P3b). The real values never point at loopback, and the GitGuardian app is the second net.
  - **The configuration is in the repository**, so a pull request can weaken it; `tools/test/ci-workflow.test.ts` refuses the weakening shapes (the defaults dropped, a rule disabled, a global entry, a stopword, an entry not narrowed with AND, an unanchored path, a whole file allowed, the URL rule removed), and the change is reviewed.
  - **A merge commit's own diff is not scanned** (`git log -p` shows none), only its parents; a conflict resolution that adds a secret would not be seen. This repository squash-merges, and GitHub's test merge of a pull request adds nothing of its own.
  - **Pattern matching only:** a credential in a shape no rule knows passes; the GitGuardian app sees other shapes.
- **Required tests (security-relevant, CLAUDE.md rule 6):** the workflow test asserts the job exists, runs on every pull request and every push to `main`, names the image by digest, has read-only permissions, scans the whole range with full history and a first push as the whole history, redacts, writes no report, has no network and no working tree, refuses a `.gitleaksignore`, honours no inline allow comment, checks the scanned count, and its negative controls show each rule failing on a changed copy; the configuration test asserts the defaults, the URL rule and the shape of every entry; the stop's proofs (N443) show the job failing on planted values generated at run time and the allow-list having no dead entry.

## Diagram

Which scanner, and how the history scan fed the allow-list (source: [docs/diagrams/0017-secret-scanner-decision.mmd](../diagrams/0017-secret-scanner-decision.mmd)):

```mermaid
%% ADR 0017: which secret scanner, for the history scan before the repository goes public and for every later pull request (going-public stop 9, 2026-12-08, notes N442 and N443; the owner chose A).
%% Living source: embedded in ADR 0017 and in the brief's "Going public decision notes (step l)".
flowchart TD
    need["What the scanner must do<br/>scan every ref GitHub will publish, the pull request refs included,<br/>then every commit of each later pull request and push to main,<br/>run pinned by digest, no new dependency in the repository,<br/>never print a matched value"]
    need --> q1{"Does it send our code or the matches<br/>to a third party, or need a secret in CI?"}
    q1 -->|"yes: ggshield sends content to GitGuardian's API<br/>and needs an API key that fork pull requests cannot read"| c["C. ggshield: rejected<br/>the GitGuardian GitHub app stays installed<br/>as a second, independent net"]
    q1 -->|"no"| q2{"Can it be kept offline,<br/>with narrow allow-list entries?"}
    q2 -->|"TruffleHog verifies a match by calling the provider<br/>unless switched off, and excludes by path or comment"| b["B. TruffleHog: not chosen<br/>a URI detector built in, AGPL-3.0"]
    q2 -->|"Gitleaks: offline, --redact, one entry = a rule,<br/>a file and a pattern or commits (condition AND)"| a["A. Gitleaks v8.30.1 (chosen)<br/>image pinned by digest, the default rules kept"]
    a --> gap{"Do the default rules flag a password<br/>inside a URL's user-info?"}
    gap -->|"no: six shapes probed on 2026-12-08, no finding"| rule["Our rule url-credentials on top of the defaults"]
    rule --> hist["The history scan: a mirror clone with every branch and pull request ref,<br/>plus this machine's reflog and unreachable objects<br/>each finding: rule, file, commit, line, a verdict and its mechanism"]
    hist --> real{"A real secret?"}
    real -->|"yes"| stop["Stop: rotate first, the owner decides on the history"]
    real -->|"no: every finding a test value,<br/>every real value counted zero times"| allow["The allow-list, built from the findings<br/>every entry needed (removing any one fails the full scan)"]
    allow --> ci["The CI job secret-scan on every pull request and push to main"]
    ci --> left["Accepted residual risk: commits GitHub serves only by SHA<br/>cannot be listed, so they cannot be proven clean"]
```

The job on a pull request or a push to `main` (source: [docs/diagrams/0017-secret-scan-sequence.mmd](../diagrams/0017-secret-scan-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0017: the secret-scan job of .github/workflows/ci.yml on a pull request or a push to main (going-public stop 9, 2026-12-08, notes N442 and N443).
    %% Living source: embedded in ADR 0017 and in the brief's "Going public decision notes (step l)".
    autonumber
    participant E as GitHub (pull_request or push to main)
    participant J as Job secret-scan (contents read)
    participant G as git in the clone
    participant D as Docker
    participant L as Gitleaks v8.30.1 (image pinned by digest)

    E->>J: start with the event's SHAs as variables, never as script text
    J->>G: checkout with the whole history, no credential left in the git config
    alt pull_request
        J->>J: range = base..head, every commit the pull request adds
    else push, before all zeros (a first push)
        J->>J: range = the whole history of after
    else push
        J->>J: range = before..after
    end
    J->>G: each end of the range must be a commit in the clone, otherwise exit 1
    J->>G: any tracked .gitleaksignore, anywhere: exit 1
    J->>G: count the commits in the range whose patch adds a line
    J->>D: run with no network, no capability, no new privilege
    D->>L: only .git and .gitleaks.toml, read-only (no working tree)
    L->>L: git log -p over the range, the default rules plus url-credentials, the allow-list
    Note over L: --redact, --ignore-gitleaks-allow, no report file, nothing uploaded
    alt a finding
        L-->>J: exit 1, each finding redacted (rule, file, commit, line)
        J-->>E: the job fails
    else no finding
        L-->>J: exit 0 and the number of commits scanned
        alt the number differs from the count
            J-->>E: the job fails (a range scanned short)
        else equal
            J-->>E: the job passes
        end
    end
    Note over E,L: A second, independent net: the GitGuardian GitHub app, not part of this job
```

The CI pipeline with the new job is the living source [docs/diagrams/ci-pipeline.mmd](../diagrams/ci-pipeline.mmd), embedded in the brief.

## How I'd explain this in an interview

"Before making the repository public I scanned everything GitHub would serve, not just the branches: the pull request refs keep the original commits of every squash-merged branch, and here they were most of the history. I used Gitleaks in a container pinned by digest, with redaction on, and found that its default rules don't flag a password inside a database URL at all, so I added that rule and proved it on random values. Every finding was a test value; every real secret from my secrets folder counted zero. The allow-list is built from the findings, each entry a file plus a pattern, and I proved every entry is needed by removing each one and watching the scan fail. In CI the same image scans every commit a pull request adds, with no network and only the .git folder: I found that Gitleaks reads an ignore file from the working tree whatever its flags say, so a pull request could have silenced itself, and the job closes that. What I can't prove is commits GitHub keeps only by their hash; that's a stated residual risk, and GitGuardian's app is a second, independent check."

**Περίληψη (Greek summary):** Πριν γίνει δημόσιο το repository σαρώθηκε όλο το ιστορικό που θα δημοσιεύσει το GitHub, μαζί με τα pull request refs, με Gitleaks σε container καρφωμένο με digest και redaction παντού. Οι προεπιλεγμένοι κανόνες δεν πιάνουν κωδικό μέσα σε URL, γι' αυτό προστέθηκε δικός μας κανόνας. Όλα τα ευρήματα ήταν τιμές τεστ, κάθε πραγματική τιμή μετρήθηκε μηδέν φορές, και κάθε εγγραφή του allow-list αποδείχθηκε απαραίτητη. Στο CI το ίδιο image σαρώνει κάθε commit κάθε pull request, χωρίς δίκτυο και μόνο με τον φάκελο `.git`. Το GitGuardian app μένει ως δεύτερο δίχτυ, και τα commits που το GitHub κρατά μόνο με το hash τους είναι αποδεκτό υπόλοιπο ρίσκο.

## Amendments

### 2026-12-14: the job prints each finding, redacted (going-public stop 4)

**Status of this amendment:** built on `feat/going-public` (brief, note N445 (14)); proposed in stop 4's note N445 (7a) and taken by the owner's instruction of 2026-12-14.

- **What it revises:** the Decision's flags, "`--redact` and `--ignore-gitleaks-allow`", become `--redact --verbose --ignore-gitleaks-allow`. Without `--verbose`, Gitleaks prints only "leaks found" and a count, so a failing job did not say what it found, although the diagram above says each finding is listed (rule, file, commit, line); the reader had to repeat the scan locally.
- **What the job now prints, proven:** in a throwaway repository with one committed value shaped like a GitHub token and generated at random for the run, the job's command exited 1 and printed the rule (`github-pat`), the file, the line, the commit, the commit's author and email and the fingerprint, with the secret shown as `REDACTED`; the planted value appeared 0 times. The same command without `--verbose` printed the count only.
- **What it exposes:** each finding's commit author name and email go into the CI log. In this public repository every commit already carries them (the owner kept the commit identity, N442), so nothing new is disclosed; a contributor's email would be shown the same way.
- **Required tests:** `tools/test/ci-workflow.test.ts` requires `--verbose` beside `--redact`, and a negative control (the flag removed) must fail it. Found on the way: a workflow comment that names the flags literally shadows them for the test's text replacements, which change the first occurrence, the comment; the comment names them in words.

The job after this amendment (a dated snapshot; the living source is [docs/diagrams/0017-secret-scan-sequence.mmd](../diagrams/0017-secret-scan-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0017: the secret-scan job of .github/workflows/ci.yml on a pull request or a push to main (going-public stop 9, 2026-12-08, notes N442 and N443).
    %% Living source: embedded in ADR 0017 and in the brief's "Going public decision notes (step l)".
    %% Updated 2026-12-14 (going-public stop 4, note N445 (14)): the verbose flag beside the redact flag, so a failing job prints each finding, redacted, not only a count.
    autonumber
    participant E as GitHub (pull_request or push to main)
    participant J as Job secret-scan (contents read)
    participant G as git in the clone
    participant D as Docker
    participant L as Gitleaks v8.30.1 (image pinned by digest)

    E->>J: start with the event's SHAs as variables, never as script text
    J->>G: checkout with the whole history, no credential left in the git config
    alt pull_request
        J->>J: range = base..head, every commit the pull request adds
    else push, before all zeros (a first push)
        J->>J: range = the whole history of after
    else push
        J->>J: range = before..after
    end
    J->>G: each end of the range must be a commit in the clone, otherwise exit 1
    J->>G: any tracked .gitleaksignore, anywhere: exit 1
    J->>G: count the commits in the range whose patch adds a line
    J->>D: run with no network, no capability, no new privilege
    D->>L: only .git and .gitleaks.toml, read-only (no working tree)
    L->>L: git log -p over the range, the default rules plus url-credentials, the allow-list
    Note over L: --redact, --verbose, --ignore-gitleaks-allow, no report file, nothing uploaded
    alt a finding
        L-->>J: exit 1, each finding redacted (rule, file, commit, line, and the commit's author and email)
        J-->>E: the job fails
    else no finding
        L-->>J: exit 0 and the number of commits scanned
        alt the number differs from the count
            J-->>E: the job fails (a range scanned short)
        else equal
            J-->>E: the job passes
        end
    end
    Note over E,L: A second, independent net: the GitGuardian GitHub app, not part of this job
```

**Περίληψη:** Το job του secret scan τρέχει πλέον με `--verbose` δίπλα στο `--redact`. Έτσι ένα αποτυχημένο job δείχνει κάθε εύρημα (κανόνα, αρχείο, commit, γραμμή), με το secret κρυμμένο, και όχι μόνο έναν αριθμό. Αποδείχθηκε με ένα πλαστό token σε δοκιμαστικό repository: το εύρημα εμφανίστηκε, η τιμή όχι. Τυπώνονται επίσης το όνομα και το email του author του commit, που είναι ήδη δημόσια στο ιστορικό.
