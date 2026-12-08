import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(
  new URL("../../deploy/compose/acceptance-lifecycle.sh", import.meta.url),
);
const windows = process.platform === "win32";
const bash =
  process.env.BRAID_TEST_BASH ??
  (windows
    ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe")
    : "bash");
assert.ok(!windows || existsSync(bash), "Native Git Bash is required.");
const bashPath = (path) =>
  windows
    ? path
        .replaceAll("\\", "/")
        .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
    : path;

function run(
  script,
  commands,
  {
    held = false,
    cleanupFails = false,
    stageOnly = false,
    inventoryFails = false,
    downFails = false,
  } = {},
) {
  const source = readFileSync(
    new URL(`../../deploy/compose/${script}`, import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /source "\$compose_directory\/acceptance-lifecycle\.sh"/,
  );
  assert.match(source, /acceptance_complete=true\s*$/);
  const start = source.indexOf("cleanup() {");
  const end = source.indexOf("trap cleanup EXIT", start);
  assert.ok(start >= 0 && end > start);
  const cleanup = source.slice(start, end + "trap cleanup EXIT".length);
  const root = mkdtempSync(join(tmpdir(), "braid-acceptance-lifecycle-"));
  const work = join(root, "work");
  const logs = join(root, "logs");
  mkdirSync(join(work, "playwright"), { recursive: true });
  writeFileSync(join(work, "playwright", "evidence.txt"), "synthetic evidence");
  try {
    const trace = join(root, "fallback");
    const result = spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail
source "$1"
work=$2
project=braid-fixture
BRAID_ACCEPTANCE_LOG_DIRECTORY=$3
built_images=()
runtime_image=
endpoint_compose_ready=true
owned_objects() {
  if [[ ${downFails} == true && ! -e $trace ]]; then echo owned; fi
  return ${inventoryFails ? 1 : 0}
}
compose() {
  case "$1" in
    logs) printf 'synthetic service diagnostics\\n' ;;
    ps) : ;;
    down) echo down >>"$trace"; return 1 ;;
    *) return 91 ;;
  esac
}
trace=$4
docker() {
  if [[ ${downFails} == true ]]; then echo "$1" >>"$trace"; return 0; fi
  [[ $1 == ps ]] && return ${inventoryFails ? 1 : 0}; return 92
}
settlement_status() { return 0; }
${cleanupFails ? "rm() { return 1; }" : ""}
${cleanup}
${commands}`,
        "acceptance-lifecycle",
        bashPath(helper),
        bashPath(work),
        bashPath(logs),
        bashPath(trace),
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          PATH: "/usr/bin:/bin",
          ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(held ? { BRAID_ACCEPTANCE_HOLD: "1" } : {}),
          ...(stageOnly ? { BRAID_ACCEPTANCE_STAGE_ONLY: "true" } : {}),
        },
      },
    );
    assert.equal(result.error, undefined, "The isolated shell must settle.");
    return {
      ...result,
      fallback: existsSync(trace)
        ? readFileSync(trace, "utf8").trim().split("\n")
        : [],
      diagnostics: existsSync(
        join(
          logs,
          "braid-fixture",
          script.startsWith("endpoint") ? "endpoint.log" : "services.log",
        ),
      ),
      browserEvidence: existsSync(
        join(logs, "braid-fixture", "playwright", "evidence.txt"),
      ),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const script of ["acceptance-test.sh", "endpoint-acceptance-test.sh"]) {
  test(`${script}: an unreadable cleanup inventory cannot pass`, () => {
    const result = run(script, "acceptance_complete=true", {
      inventoryFails: true,
    });
    assert.equal(result.status, 1);
  });
  test(`${script}: only completed stages allow a zero exit`, () => {
    const complete = run(script, "acceptance_complete=true");
    assert.equal(complete.status, 0);
    assert.equal(complete.diagnostics, false);
    const incomplete = run(script, "exit 0");
    assert.equal(incomplete.status, 1);
    assert.equal(incomplete.diagnostics, true);
    assert.doesNotMatch(incomplete.stdout, /Acceptance passed/);
  });

  test(`${script}: an existing failure survives completed stages`, () => {
    const result = run(script, "acceptance_complete=true; exit 7");
    assert.equal(result.status, 7);
    assert.equal(result.diagnostics, true);
    assert.doesNotMatch(result.stdout, /Acceptance passed/);
  });

  for (const [signal, status] of [
    ["INT", 130],
    ["TERM", 143],
  ]) {
    test(`${script}: ${signal} during a child command retains failure diagnostics`, () => {
      const result = run(
        script,
        `acceptance_complete=true; bash -c 'kill -${signal} "$PPID"'`,
      );
      assert.equal(result.status, status);
      assert.equal(result.diagnostics, true);
      assert.doesNotMatch(result.stdout, /Acceptance passed/);
      if (script === "acceptance-test.sh") {
        assert.equal(result.browserEvidence, true);
      }
    });
  }
}

test("held-stack cleanup requires explicit completion and never claims acceptance", () => {
  const complete = run("acceptance-test.sh", "acceptance_complete=true", {
    held: true,
  });
  assert.equal(complete.status, 0);
  assert.match(complete.stdout, /Held stack removed/);
  assert.doesNotMatch(complete.stdout, /Acceptance passed/);
  const incomplete = run("acceptance-test.sh", "exit 0", { held: true });
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.diagnostics, true);
  assert.doesNotMatch(
    incomplete.stdout,
    /Held stack removed|Acceptance passed/,
  );
});

test("cleanup failure still fails a completed acceptance", () => {
  const result = run("acceptance-test.sh", "acceptance_complete=true", {
    cleanupFails: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cleanup of owned resources failed/);
  assert.doesNotMatch(result.stdout, /Acceptance passed/);
});

test("a failed compose down fails the run even when label cleanup completes", () => {
  const result = run("acceptance-test.sh", "acceptance_complete=true", {
    downFails: true,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.fallback, ["down", "ps", "network", "volume"]);
  assert.doesNotMatch(result.stdout, /Acceptance passed/);
});

test("endpoint browser-finish inventories only the parent stack before endpoint settings exist", () => {
  const root = mkdtempSync(join(tmpdir(), "braid-endpoint-parent-stack-"));
  try {
    const stage = fileURLToPath(
      new URL(
        "../../deploy/compose/endpoint-acceptance-test.sh",
        import.meta.url,
      ),
    );
    const result = spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        `
set -euo pipefail
stage=$1
export BRAID_ACCEPTANCE_WORK=$2 BRAID_ACCEPTANCE_LOG_DIRECTORY=$2/logs
shift 2
export BRAID_ACCEPTANCE_COMPOSE_PROJECT=braid-fixture
export BRAID_ACCEPTANCE_COMPOSE_FILES=compose.yml:browser-override.yml
export BRAID_ENDPOINT_ACCEPTANCE_RUN=stage BRAID_ENDPOINT_ACCEPTANCE_RUNTIME=service
export BRAID_ENDPOINT_LOCAL_MANIFEST=$BRAID_ACCEPTANCE_WORK/staged.json
export BRAID_ENDPOINT_IMAGE=endpoint:fixture
for key in BRAID_ACCEPTANCE_PRINCIPAL_ID BRAID_SESSION_ORGANIZATION_ID BRAID_ENTRA_TENANT_ID BRAID_ENTRA_CLIENT_ID \\
    BRAID_FERRULE_SERVICE_IDENTITY BRAID_FERRULE_COMPILE_TOOLCHAIN BRAID_ACCEPTANCE_TRUST_PEM \\
    BRAID_ENDPOINT_ENTRA_AUDIENCE BRAID_ENDPOINT_ACCEPTANCE_CALLER_SECRET BRAID_FERRULE_SERVICE_IMAGE \\
    BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256 BRAID_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256 BRAID_ACCEPTANCE_FERRULE_CONFIG; do
  export "$key=fixture"
done
docker() {
  [[ ! -v BRAID_COMPILED_RUNTIME_IMAGE && ! -v BRAID_ENDPOINT_TARGET_ID && ! -v BRAID_ENDPOINT_PROJECT_ID ]] || return 91
  case "$1" in
    compose)
      [[ \${*:1:11} == "compose --project-name braid-fixture --file compose.yml --file browser-override.yml --profile operator ps --all" &&
         \${12} == --quiet && $# == 13 ]] || { printf 'unexpected compose: %s\\n' "$*" >&2; return 92; }
      case "\${13}" in
        server) printf 'aaaaaaaaaaaa\\n';;
        edge) printf 'bbbbbbbbbbbb\\n';;
        runs) printf 'cccccccccccc\\n';;
        ferrule) printf 'dddddddddddd\\neeeeeeeeeeee\\n';;
        *) return 93;;
      esac
      ;;
    run)
      [[ \${@: -1} == runtime-identity && -e $BRAID_ACCEPTANCE_WORK/verified ]] || return 94
      printf 'reached runtime identity after browser-finish\\n' >&2
      return 95
      ;;
    ps)
      [[ $* == 'ps --all --quiet --filter label=com.docker.compose.project=braid-fixture --filter label=com.docker.compose.service=endpoint' ]] ||
        return 96
      printf 'clean early endpoint inventory\\n' >&2
      ;;
    *) printf 'unexpected docker: %s\\n' "$*" >&2; return 97;;
  esac
}
python3() {
  [[ $1 == -B && \${2##*/} == endpoint-images.py && $4 == --work && $5 == "$BRAID_ACCEPTANCE_WORK" ]] || return 98
  shift 5
  [[ $* == '--phase browser-finish --container server=aaaaaaaaaaaa --container edge=bbbbbbbbbbbb --container worker=cccccccccccc --container ferruleService=dddddddddddd --container ferruleService=eeeeeeeeeeee' ]] ||
    return 99
  printf 'verified browser inventory\\n' >"$BRAID_ACCEPTANCE_WORK/verified"
}
source "$stage"
`,
        "endpoint-parent-stack",
        bashPath(stage),
        bashPath(root),
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          PATH: "/usr/bin:/bin",
          ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
        },
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /reached runtime identity after browser-finish/,
    );
    assert.match(result.stderr, /clean early endpoint inventory/);
    assert.match(result.stderr, /FAILED: service runtime identity/);
    assert.doesNotMatch(result.stderr, /unexpected|browser stack changed/);
    assert.equal(existsSync(join(root, "logs")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "the private product archive keeps files usable by non-root image users",
  { skip: windows },
  () => {
    const root = mkdtempSync(join(tmpdir(), "braid-product-archive-"));
    try {
      const result = spawnSync(
        bash,
        [
          "--noprofile",
          "--norc",
          "-c",
          `
set -euo pipefail
source "$1"
cd "$2"
umask 077
git init -q source
git -C source config tar.umask 0022
printf '#!/bin/sh\\n' >source/braid-entrypoint
chmod 755 source/braid-entrypoint
printf 'config\\n' >source/Caddyfile
git -C source add --chmod=+x braid-entrypoint
git -C source add Caddyfile
tree=$(git -C source write-tree)
mkdir -p work/product-source
archive_product_source source "$tree" work/product-source
[[ $(stat -c %a work) == 700 ]]
[[ $(stat -c %a work/product-source/braid-entrypoint) == 755 ]]
[[ $(stat -c %a work/product-source/Caddyfile) == 644 ]]
`,
          "product-archive",
          bashPath(helper),
          bashPath(root),
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("local manifest appears only after outer success and never replaces a competing destination", () => {
  const root = mkdtempSync(join(tmpdir(), "braid-manifest-promotion-"));
  try {
    const result = spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        `
set -euo pipefail
source "$1"
compose_directory=$(dirname "$1")
if [[ $3 == windows ]]; then python3() { python "$@"; }; fi
cd "$2"
destination=$PWD/manifest.json
outer() {
  [[ ! -e $destination ]] || return 90
  printf 'measured inputs' >"$BRAID_ENDPOINT_LOCAL_MANIFEST"
  [[ ! -e $destination ]] || return 91
  if [[ $1 == occupied ]]; then printf 'other owner' >"$destination"; fi
  [[ $1 != failed ]] || return 7
}
result=0
run_with_local_manifest "$destination" outer failed || result=$?
[[ $result == 7 && ! -e $destination ]]
run_with_local_manifest "$destination" true && exit 92
[[ ! -e $destination ]]
run_with_local_manifest "$destination" outer occupied && exit 93
[[ $(cat "$destination") == 'other owner' ]]
rm -- "$destination"
run_with_local_manifest "$destination" outer complete
[[ $(cat "$destination") == 'measured inputs' ]]
[[ -z $(find . -name '.braid-qualification.*') ]]
`,
        "manifest-promotion",
        bashPath(helper),
        bashPath(root),
        windows ? "windows" : "linux",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone client acceptance requires completion and does not claim browser qualification", () => {
  const complete = run("acceptance-test.sh", "acceptance_complete=true", {
    stageOnly: true,
  });
  assert.equal(complete.status, 0);
  assert.match(complete.stdout, /Client-stage acceptance passed/);
  assert.match(complete.stdout, /browser workflows not run/);
  const incomplete = run("acceptance-test.sh", "exit 0", { stageOnly: true });
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.diagnostics, true);
  assert.doesNotMatch(incomplete.stdout, /Client-stage acceptance passed/);
});
