# Product qualification handoff

The open gates are [Azure endpoint qualification](https://github.com/DeandreT/braid/issues/1)
and [native browser CSP delivery](https://github.com/DeandreT/braid/issues/5).
Keep the source checks, emulator receipt, packaged endpoint result and native browser
observations separate. The commands below start at the repository root.

## Inputs and offline checks

Use Python 3.11+ and Bicep CLI 0.49.2 (`BICEP_CLI` can name the executable):

```sh
python3 -B -m unittest discover -s deploy/azure/floci -p 'test_*.py'
python3 -B deploy/compose/test_endpoint_images.py
```

These controls render production `main.bicep` and use synthetic provider, Docker and
cgroup values. The [example manifest](../deploy/release/release-manifest.example.json)
is a schema fixture. Neither it nor a passing source check is a measurement.

## Packaged mapping endpoint

Use a local Linux/amd64 Docker/BuildKit runner and storage available for the run.
Follow the [hosted acceptance prerequisites](hosted-acceptance.md#running-it),
including the pinned Bun and `BRAID_CHROMIUM_EXECUTABLE`. Both manifest modes select
the service runtime and deterministic model fixture. No model cache is needed.
Start with a new private evidence directory and retain the exact harness source if
the checkout differs from the recorded commit:

```bash
set -euo pipefail
umask 077
mkdir -m 700 "${EVIDENCE:?new evidence directory}"
git rev-parse HEAD >"$EVIDENCE/harness-commit.txt"
bun install --frozen-lockfile
```

Choose one input path:

* **Measure local images.** The harness builds missing product images from an archive
  of the current commit. Prebuilt images can be supplied using the documented image
  variables. Each image must identify its source commit and have an OCI manifest or
  index digest: a Docker descriptor, BuildKit export metadata bound to its config ID,
  or an unambiguous `RepoDigest`. Local tags are resolved once before the stack starts.
  When building the Ferrule service from a local native image, use the BuildKit
  builder attached to that Docker image store, or supply the prebuilt service image.

  ```bash
  MANIFEST="$EVIDENCE/local.json"
  deploy/compose/endpoint-acceptance-test.sh --local-manifest "$MANIFEST" \
    >"$EVIDENCE/packaged-endpoint.log" 2>&1
  ```

  The final manifest appears only after the endpoint stage and outer cleanup succeed.
  An existing destination is never replaced. Its `qualification.invalid` references
  carry measured OCI digests into Bicep; they are not registry pull addresses.

* **Use existing immutable images.** Set `MANIFEST` to a verified manifest with
  all five digest-addressable references and Ferrule measurements. Make the images
  available to Docker under those references. This can use existing local inputs;
  a publication, image push or signature is not needed for #1.

  ```bash
  deploy/compose/endpoint-acceptance-test.sh --manifest "${MANIFEST:?verified manifest}" \
    >"$EVIDENCE/packaged-endpoint.log" 2>&1
  ```

In both cases the run checks the revision label on every product image, measures
Ferrule's `identity` and `runtime-identity` from the same config, and checks the
running image IDs before and after the browser flow, at endpoint startup and after
replacement. Keep the log as well as the manifest. Require exit zero including cleanup.
The log binds authorized responses to caller, grant, request, release, build, revision,
artifact, runtime and output bytes. The second qualified revision serves `orderNumber`;
rollback restores the first artifact and `orderId`. The stage checks same-ID replay,
wrong-audience and expired tokens, revocation, failed candidate startup and a fresh
invocation on the corrected replacement. These are packaged observations only when run.

## Azure resource contracts

Use the same `MANIFEST` and `EVIDENCE`. Floci-AZ 0.17.0 is pinned by OCI index
digest and Compose selects `linux/amd64`. Its ACR, PostgreSQL and Container Apps
providers are mocked. The only listener on the host is `127.0.0.1:14577`;
leave that port free. The harness uses no Azure CLI session or Azure credentials.

```bash
set -euo pipefail
umask 077
python3 -B deploy/release/manifest.py validate "${MANIFEST:?measured image inputs}"
(
  project="braid-floci-$(openssl rand -hex 12)"
  compose=(docker compose -p "$project" -f deploy/azure/floci/compose.yml)
  if [[ -n ${FLOCI_COMPOSE_OVERRIDE:-} ]]; then compose+=(-f "$FLOCI_COMPOSE_OVERRIDE"); fi
  cleanup() {
    status=$?
    "${compose[@]}" down --volumes || status=1
    filter="label=com.docker.compose.project=$project"
    for kind in container volume network; do
      args=()
      if [[ $kind == container ]]; then args+=(--all); fi
      ids=$(docker "$kind" ls -q "${args[@]}" --filter "$filter") || status=1
      [[ -z $ids ]] || status=1
    done
    exit "$status"
  }
  trap cleanup EXIT
  "${compose[@]}" up --detach
  floci=$("${compose[@]}" ps --quiet floci)
  "${compose[@]}" config --format json |
    python3 -B deploy/azure/floci/runtime_facts.py --container "$floci" >"$EVIDENCE/floci-runtime.json"
  curl --noproxy '*' --retry 30 --retry-connrefused --retry-delay 1 --fail --silent --show-error \
    http://127.0.0.1:14577/_floci/health >/dev/null
  python3 -B deploy/azure/floci/qualify.py \
    --subscription 00000000-0000-4000-8000-000000000123 \
    --manifest "$MANIFEST" --receipt "$EVIDENCE/floci.json"
)
jq -e '.result == "passed" and (.readbacks | length) == 2 and
  .readbacks[0] == .readbacks[1] and .blob.deleted and .recovery and .teardown' "$EVIDENCE/floci.json"
```

`floci-runtime.json` records the running image's config and platform, Docker's CPU
and memory settings, and the CPU quota/period and memory ceiling read from PID 1's
Linux cgroup. The public Compose file specifies no hard CPU or memory limit. If a
runner applies limits through a private Compose override, use the same override for
startup and readback. A `null` ceiling means no cap at that cgroup; an absent controller
means unavailable. Parent cgroups can be tighter. These facts describe the runner,
not a hardware requirement or a throughput measurement.

The provider receipt records two readbacks of 32 resources in the explicitly selected
synthetic subscription. Bicep renders the production topology, then binds provider
values from the run-owned group: the VNet and its subnets, four private DNS zones and
links, three private endpoints and their zone groups, the managed environment, two
identities, two storage accounts and a Blob container, registry, vault, mocked database,
four scoped role assignments and four apps with five product images. It checks revision
IDs, target settings, source and compiler provenance; an invalid scale setting must be
refused without changing the revision. A synthetic Blob must round-trip and be deleted.
Require both provider teardown and successful Compose cleanup.

`excludedResources` names the resources omitted from direct provider submission,
including jobs, logging, secret provisioning and file mounts. If the template
includes the PostgreSQL `azure.extensions` configuration, the receipt lists it as
excluded; the Floci harness does not read or update the policy. The PostgreSQL provider
can return `publicNetworkAccess: Enabled` for a requested private network: both values
are recorded. Neither a stored role nor a ready mocked revision proves live Entra
identity, effective Azure RBAC, private routing, image execution or Container Apps
runtime behavior.

## Browser CSP and Linux XLSX

```sh
bun run check:catalog-native-csp
node --test --test-concurrency=1 tools/browser-fixture/native-csp/*.test.mjs tools/catalog-browser/qualification.test.mjs tools/catalog-browser/browser-retirement-contract.test.mjs
```

**Native CSP collection remains disabled.** The [experimental producer journal](../tools/browser-fixture/native-csp/producer-journal.md)
refuses complete script coverage at the first frame or dedicated-worker registration.
The pinned V8 hooks can miss a reaction attached to a pending promise. An explicitly
bounded context can still check original CSP events, worker messages and browser
reports in one authenticated journal, but it cannot arm the terminal signer. Only a
strictly enrolled context that never created a producer can exercise the broad
fixture's clean shutdown control. Bounded worker retirement also requires the
same native V8 context token at creation and after detachment on the original
worker's pipe.

The native journal now follows a bounded, unbuffered `Response.body.getReader()`
through its original body, reader, individual reads, loader disposal and matching
network terminals. The peer can finish while the original is pending; abandonment,
replacement with an outstanding read, and clone/tee must refuse. Local controls
ran the applied callback code with doubles and exercised the real loopback HTTP
fixture separately. The commands above passed 54/54 (Bun) and 83/83 (Node).
The rebuilt driver also passed all eight packaged worker controls.

Use the [paired commands](../tools/browser-fixture/native-csp/producer-journal.md#paired-guest-cases)
for actual reader receipts, worker teardown, last-target disposal and original
browser shutdown. The [packaged owner diagnostic](../tools/catalog-browser/README.md#run-the-paired-owner-diagnostic-in-the-admitted-guest)
uses the admitted runner instance and original root through two ordinary context
closes. It requires an authenticated refusal and independent released-product
cleanup; its outer command still exits 1. Neither Chromium nor this released
stack ran locally. The Linux pair can verify these behaviors. Removing the
script denial also needs a supported V8 witness that identifies each pending
reaction at attachment and distinguishes a matching normal return from an
interrupted job. No such complete witness is established at the pin.

On a qualified Linux x86_64 worker, run both Ferrule host test targets. The XLSX
tests and the sandbox regression share the child-launch test helper:

```sh
cargo +1.98.1 test --manifest-path engines/ferrule-host/Cargo.toml --locked --no-fail-fast --test xlsx_documents --test sandbox_qualification
```

Require the `xlsx_documents` result with all eight tests passed, the
`sandbox qualification: all scenarios passed` line, and exit zero. Use both
`--test` selectors: a positional name filters individual tests and can leave the
XLSX target with zero tests run. Follow with the [normal CI qualification](../.github/workflows/ci.yml)
on the candidate revision.
