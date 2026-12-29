# Contributing to braid

## Before you start

Search [existing issues](https://github.com/DeandreT/braid/issues) before
starting work.

- **Bug fix.** Open or find an issue with the smallest reproduction steps, what
  you expected and what happened, then link it in your pull request with
  `Fixes #N`.
- **Feature or behavior change.** Open a short issue first when adding a UI
  control, changing defaults, altering an API, storage, auth or permission
  contract, or changing behavior the code enforces deliberately. Explain the
  problem, who needs the change and what should happen instead in a few plain
  sentences. Pull requests without a prior issue are still judged on their
  merits, though they may need rework or be declined.

Keep one focused change per pull request. Separate unrelated cleanup or
refactors so each pull request can be reviewed and verified whole. Use
`Fixes #N` when merging resolves the entire issue, or `Part of #N` for one
piece of a larger effort.

Use synthetic data and keep secrets, tokens, customer mappings and private host
details out of issues, pull requests, fixtures, screenshots and recordings.
Contributions ship under `braid`'s [GPL-3.0-only license](LICENSE); preserve
third-party notices in
[`engines/ferrule-host/third-party/README.md`](engines/ferrule-host/third-party/README.md).

## Set up and build

Follow [Local development](docs/development.md#prerequisites) for full
prerequisites and storage setup. Keep the repository's pinned toolchains and
locked dependencies:

- **Bun `1.4.5`** (`.bun-version`) with frozen lockfiles (`bun.lock` and
  `tools/contracts-generator/bun.lock`) for normal frontend, contract and
  script commands instead of system Node.js or npm.
- **.NET SDK `10.0.112`** (`global.json`) with `--locked-mode` restore.
- **Rust `1.98.1`** (`rust-toolchain.toml` under `engines/`) with `--locked`
  for native and edit-WASM work.

For a full Linux development stack (PostgreSQL, Ollama, server, worker and local
sandbox), run `deploy/local/dev-up.sh`; inspect it with
`deploy/local/dev-status.sh` and stop it with `deploy/local/dev-down.sh` (see
[Run a complete local instance](docs/development.md#run-a-complete-local-instance)).

To install dependencies and build manually from the repository root:

```sh
bun install --frozen-lockfile
bun install --cwd tools/contracts-generator --frozen-lockfile
python3 tools/edit-core/build.py
bun run build
dotnet restore dotnet/Braid.slnx --locked-mode
dotnet build dotnet/Braid.slnx --configuration Release --no-restore
```

Pass `--install` to `tools/edit-core/build.py` on first setup if the pinned
Rust `1.98.1` target or `wasm-bindgen 0.2.129` is not yet installed. Keep
generated edit-WASM binaries out of Git (see
[Mapping editing](docs/mapping-editing.md#browser-isolation-and-packaging)).

`bun run dev` starts only the Angular frontend on `http://127.0.0.1:5173` and
proxies `/api` to a separately running API. Use the packaged server origin on
`http://127.0.0.1:4100` when checking authentication, CSP or origin rules (see
[Manual hosting and frontend development](docs/development.md#manual-hosting-and-frontend-development)).

## Verify affected paths

Run the checks that match what your diff touches from the repository root, and
record their actual results and limits on the current commit. Type-checking and
formatting alone do not prove runtime behavior.

| Area changed | Commands |
| --- | --- |
| Frontend, formatting, contracts, pure fixtures, doc images | `bun run check` |
| Python CI, browser-launcher and build-worker helpers (Linux) | `bun run check:tooling` |
| Documentation image rules only | `bun run check:docs-images` |
| C# formatting | `dotnet format dotnet/Braid.slnx --verify-no-changes --no-restore` |
| OpenAPI and generated Angular types | `bun run contracts:generate`, `bun run contracts:check`, `git diff --exit-code -- contracts apps/web/src/api/generated.ts` |
| Managed fast backend subset (requires Release build) | `bun run test` (alias for `python3 tools/ci/run_tests.py --group fast`) |
| Scoped or full backend suite (requires Release build) | `python3 tools/ci/run_tests.py --group NAME` or `python3 tools/ci/run_tests.py` |
| Single backend test class | `dotnet test dotnet/tests/Braid.Tests/Braid.Tests.csproj --configuration Release --no-build --no-restore --filter FullyQualifiedName~<ClassName>` |
| Native Rust engines (`engines/ferrule-host`, `engines/compile-sandbox`) | `cargo +1.98.1 fmt --manifest-path <Cargo.toml> --check`, `cargo +1.98.1 clippy --manifest-path <Cargo.toml> --all-targets --locked -- -D warnings`, `cargo +1.98.1 test --manifest-path <Cargo.toml> --locked` (`--release` for `compile-sandbox`) |
| Native PDF test prerequisite (`engines/spec-pdf-worker`) | `cargo +1.98.1 build --manifest-path engines/spec-pdf-worker/Cargo.toml --release --locked` |
| Browser scenarios (Linux, isolated display) | `bun run test:browser` with pinned Chrome for Testing `157.0.8090.0` in `BRAID_CHROMIUM_EXECUTABLE` |

See [Verification](docs/development.md#verification),
[Ferrule worker](docs/ferrule-worker.md#qualification) and
[Local backend test groups](tools/ci/test-groups.md) for prerequisite services,
host publications and group boundaries. `bun run test` covers only the small
`fast` group, not the full solution; keep `bun run test` distinct from
`bun test`. Run browser suites through `tools/browser-fixture/launch.py` or an
isolated virtual display — never run headed Playwright on an active desktop
display.

When changing HTTP routes or DTOs, rebuild the hosts, regenerate
`contracts/*.json` and `apps/web/src/api/generated.ts`, and commit those updates
([Updating API contracts](docs/development.md#updating-api-contracts)). When
changing user-visible behavior documented in the in-app guide, update
`docs/user-guide/` in the same pull request, keeping its closed image-free
Markdown subset ([Help authoring](docs/help.md)).

## Pull requests

Complete [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md)
with concrete, current evidence for the pull request head:

- **What and why.** Explain in plain language what was wrong or missing, what
  changes for users, callers or operators, why you chose this approach and what
  stays deliberately out of scope. Link `Fixes #N` or `Part of #N`. Skip file
  lists and commit walk-throughs.
- **Affected surfaces.** Name the touched runtimes, hosts, engines, contracts,
  migrations, storage layouts, permissions or docs (`apps/web`, `/edit/` worker,
  `Braid.Server`, `Braid.Worker`, `Braid.MachineEndpoint`, `Braid.FerruleService`,
  `Braid.DocumentWorker`, Rust engines, `contracts/`, PostgreSQL, private
  storage, `docs/user-guide/`). State what you exercised on each affected
  surface or why it shares an already-exercised path.
- **Validation and live run.** Report exact checks run on the current head,
  their outcomes and any skipped or unrun lanes. Distinguish synthetic fixtures
  and mocks from real PostgreSQL, Docker, native worker, browser or external
  service runs. For user-reachable changes, run the built app on the changed
  path and report the runtime/host profile, OS, action and observation,
  including reload, error or refusal paths when relevant. For docs-only changes,
  state what you checked in the rendered output, links and commands.
- **Visual and performance evidence.** For user-visible UI changes, attach
  current before and after screenshots from the running app directly to the PR
  description (never commit PR screenshots, recordings, logs or traces to the
  branch). Add a short recording for motion, focus, keyboard or multi-step
  interactions. Show desktop and mobile/narrow views, theme or visual states,
  and empty, loading, error or disabled states when affected; explain if a
  before state cannot be captured or if a UI-file change has no visible effect.
  Back performance, memory, CPU or startup claims with comparable before and
  after measurements stating the workload, environment and method. Refresh
  evidence after code changes that alter what it shows, or note why it still
  applies.
- **Known problems.** Resolve issues you find while building before marking a
  pull request ready, and leave `None` only when no known problem remains. If a
  required runtime or environment cannot be exercised, state that gap clearly
  instead of claiming coverage, and keep the PR in draft or open an issue.

See [Architecture](docs/architecture.md) for module boundaries across `apps/`,
`dotnet/`, `engines/`, `contracts/`, `migrations/`, `deploy/` and `tools/`.
