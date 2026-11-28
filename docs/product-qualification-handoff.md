# Product qualification handoff

The open gates are [Azure endpoint qualification](https://github.com/DeandreT/braid/issues/1)
and [native browser CSP delivery](https://github.com/DeandreT/braid/issues/5).
Keep the source checks, emulator receipt, packaged endpoint result and native browser
observations separate. The commands below start at the repository root.

## Azure resource contracts

Python 3.11+ and Bicep CLI 0.49.2 can check the projection offline:

```sh
python3 -B deploy/azure/floci/test_projection.py
```

This uses the public example manifest and renders the registry, vault, object storage and
mapping endpoint modules. It checks the eight resources selected for Floci, including the
three scoped role assignments, and refuses a wrong principal. It does not run Floci.
`BICEP_CLI` can name the Bicep executable if it isn't on `PATH`.

For the emulator run, use a **measured** [release manifest](../deploy/release/README.md)
with all five immutable image references and both Ferrule identity reports. The example
is only a schema fixture. Set `MANIFEST` to the verified manifest's absolute path and
`EVIDENCE` to a new private directory outside the repository on admitted storage. Use an
approved local Linux/amd64 Docker daemon, Compose, Bash, curl and jq; leave the Azure CLI
signed out. No Azure credentials, registry account or Docker socket go into Floci. Port
14577 must be free. Run:

```bash
set -euo pipefail
umask 077
mkdir -m 700 "${EVIDENCE:?new evidence directory}"
python3 -B deploy/release/manifest.py validate "${MANIFEST:?verified release manifest}"
git rev-parse HEAD >"$EVIDENCE/harness-commit.txt"
(
  project="braid-floci-$(openssl rand -hex 12)"
  compose=(docker compose -p "$project" -f deploy/azure/floci/compose.yml)
  trap 'status=$?; "${compose[@]}" down --volumes || status=1; exit "$status"' EXIT
  "${compose[@]}" up --detach
  curl --noproxy '*' --retry 30 --retry-connrefused --retry-delay 1 --fail --silent --show-error \
    http://127.0.0.1:14577/ready >/dev/null
  python3 -B deploy/azure/floci/qualify.py \
    --subscription 00000000-0000-4000-8000-000000000123 \
    --manifest "$MANIFEST" --receipt "$EVIDENCE/floci.json"
)
jq -e '.result == "passed" and .readbacks[0] == .readbacks[1] and .blob.deleted and .teardown' "$EVIDENCE/floci.json"
```

The harness uses Bicep snapshots to submit supported resources to their provider APIs;
it does not deploy all of `main.bicep`. The resource group is new and run-owned.
`readbacks` include the app revision ID, source-commit tag, target settings, image digest,
compiler identity and role scopes. The two applications must converge, an invalid scale
setting must leave the old revision in place, and a synthetic Blob must round-trip and
be deleted. The receipt lists omitted resources and unsupported behaviors. A source tag
and ready revision in a mocked Container App are configuration evidence only.

## Packaged mapping endpoint

Use the same measured manifest and evidence directory on the admitted Linux Docker host.
Follow the [hosted acceptance prerequisites](hosted-acceptance.md#mapping-endpoint-stage)
and set `BRAID_CHROMIUM_EXECUTABLE` to the admitted Chromium binary. Use the pinned Bun
version in `.bun-version`. These commands select the deterministic model fixture and
load the exact digest-pinned runtime images before starting the service stage:

```bash
set -euo pipefail
umask 077
python3 -B deploy/release/manifest.py validate "${MANIFEST:?verified release manifest}"
for role in server edge worker mappingEndpoint ferruleService; do
  image=$(jq -er --arg role "$role" '.images[$role]' "$MANIFEST")
  docker pull --platform linux/amd64 "$image"
done
export BRAID_IMAGE=$(jq -er .images.server "$MANIFEST")
export BRAID_EDGE_IMAGE=$(jq -er .images.edge "$MANIFEST")
export BRAID_WORKER_IMAGE=$(jq -er .images.worker "$MANIFEST")
export BRAID_ENDPOINT_IMAGE=$(jq -er .images.mappingEndpoint "$MANIFEST")
export BRAID_FERRULE_SERVICE_IMAGE=$(jq -er .images.ferruleService "$MANIFEST")
for report in identity runtime-identity; do
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:size=256m,mode=1777 --memory 3g --pids-limit 256 \
    "$BRAID_FERRULE_SERVICE_IMAGE" "$report" >"${EVIDENCE:?}/$report.json"
done
jq -e --slurpfile c "$EVIDENCE/identity.json" --slurpfile r "$EVIDENCE/runtime-identity.json" \
  '.ferrule as $f | $c[0].native == $f.native and $r[0].native == $f.native and
   $c[0].toolchain == $f.toolchain and $c[0].build == $f.build and $r[0].runtime == $f.runtime' "$MANIFEST"
bun install --frozen-lockfile
BRAID_ACCEPTANCE_MODEL_FIXTURE=true BRAID_ENDPOINT_ACCEPTANCE_RUNTIME=service \
  BRAID_ACCEPTANCE_BROWSER_WRAPPER="xvfb-run -a" deploy/compose/endpoint-acceptance-test.sh \
  >"$EVIDENCE/packaged-endpoint.log" 2>&1
```

Require exit zero including teardown. The stage checks the qualified build, revision and
artifact against completed responses and stored audit provenance. It covers authorized
invocation, retry, activation refusal, failed candidate startup, rollback, and expired,
wrong-audience and revoked callers. Keep the packaged run log with the manifest; a
Floci-only pass does not satisfy these checks. Neither run establishes live Entra identity,
effective Azure RBAC, private network routing or Container Apps traffic failover.

## Browser CSP and Linux XLSX

```sh
bun run check:catalog-native-csp
node --test tools/browser-fixture/native-csp/receipt-probe.test.mjs
```

These source controls do **not** enable collection. [Build the pinned browser and driver
and run their bounded controls](../tools/browser-fixture/native-csp/README.md) on the
approved volume under its storage monitor. The [catalog retirement contract](../tools/catalog-browser/README.md)
still needs authenticated producer inventory, dispatch and receipt through normal
disposal, and the final retained head from the original browser after ordinary close.
An empty journal, a timeout, or a missing producer cannot establish a clean browser.

On a qualified Linux worker, reproduce the CI test entry point for the XLSX test target:

```sh
cargo +1.98.1 test --manifest-path engines/ferrule-host/Cargo.toml --locked --test xlsx_documents
```

That test needs the actual Linux sandboxed child. A passing formatter or Windows source
check is not equivalent. Follow with the [normal CI qualification](../.github/workflows/ci.yml)
on the candidate revision.
