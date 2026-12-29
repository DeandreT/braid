<!--
Link the issue in "What and why" below:
- `Fixes #N` for a bug fix or complete issue resolution;
- `Part of #N` for one piece of a larger change.

Keep one focused change per PR. For new features or behavior changes, open a
short issue first when scope or design could reasonably differ. See
CONTRIBUTING.md for setup, verification commands and evidence rules.
-->

## What and why

<!-- Explain in plain words what was wrong or missing, what changes for users,
     callers or operators, why you chose this approach and what stays out of
     scope. Link `Fixes #N` or `Part of #N`. Skip file lists and commit
     walk-throughs. -->

## Affected surfaces

<!-- Name the touched runtimes, hosts, engines, contracts, migrations, storage
     layouts, auth/CSP rules or docs (for example `apps/web`, `/edit/` worker,
     `Braid.Server`, `Braid.Worker`, `Braid.MachineEndpoint`,
     `Braid.FerruleService`, `Braid.DocumentWorker`, Rust engines,
     `contracts/`, PostgreSQL, private storage, `docs/user-guide/`).
     For each affected surface, state what you ran there and saw, or explain
     why it shares an already-exercised path. -->

## Validation

<!-- Summarize the automated and manual checks run for the current head, their
     results and any skipped lanes or limits; link detailed proof when helpful
     instead of pasting raw command dumps. Distinguish synthetic fixtures and
     mocks from real PostgreSQL, Docker, native worker, browser or
     external-service runs. Formatting and type-checks alone do not prove
     runtime behavior. -->

**Live run:** <!-- For user-reachable changes, name the runtime or host profile
(`Development`, `Session`, packaged server, endpoint, worker or browser), OS,
steps taken and what you observed, including reload, error or refusal paths
when relevant. For docs-only changes, summarize what you verified in the
rendered output, links and referenced commands. -->

## Visual and performance evidence

<!-- For user-visible UI changes, attach current before/after screenshots of
     the running app directly in this description (never commit PR images,
     recordings, logs or traces to the branch) and add a short recording for
     motion, focus, keyboard or multi-step interactions. Cover desktop/mobile,
     theme and empty/loading/error/disabled states when affected; explain if a
     before state cannot be captured or if a UI-file diff has no visible
     effect. Use synthetic data and remove private details.
     For performance, memory, CPU or startup claims, provide comparable
     before/after measurements with workload, environment and method. -->

## Known problems

<!-- Fix problems found in scope before requesting review. Write "None" only
     when no known problems or unverified gaps remain; otherwise plainly state
     any failure, skip or unexercised runtime or environment. -->
