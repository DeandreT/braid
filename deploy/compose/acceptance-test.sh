#!/usr/bin/env bash
# Local P8 acceptance of the packaged Session stack (docs/hosted-acceptance.md). Builds the runtime
# and Ferrule images from this checkout, starts the hosted shape from new volumes with the Ferrule
# service, compose.features.yml and the test-only compose.acceptance.yml, provisions one external
# identity, and runs apps/web/tests/hosted-acceptance.spec.ts: real sign-in, the main workflows
# through the Angular application, and server restart and service scaling during the run. It then
# checks the stack's own evidence and removes every container, network, volume and image tag it
# created; a failed cleanup or a remaining owned object fails the run.
# Generated passwords, keys and certificates stay in a private temporary directory and are never printed.
set -euo pipefail

repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
compose_directory=$repository/deploy/compose
# shellcheck source=acceptance-lifecycle.sh
source "$compose_directory/acceptance-lifecycle.sh"
# shellcheck source=test-subnets.sh
source "$compose_directory/test-subnets.sh"
project=braid-accept-$(openssl rand -hex 12)
work=$(mktemp -d "${TMPDIR:-/tmp}/braid-accept.XXXXXXXX")
chmod 0700 "$work"
built_images=()
files=(--file "$compose_directory/compose.yml" --file "$compose_directory/compose.ferrule-service.yml"
  --file "$compose_directory/compose.features.yml" --file "$compose_directory/compose.acceptance.yml")
if [[ ${BRAID_ACCEPTANCE_MODEL_FIXTURE:-false} == true ]]; then
  files+=(--file "$compose_directory/compose.model-fixture.yml")
fi
# Bearer access for allowlisted public API clients.
if [[ -n ${BRAID_API_BEARER_CLIENT_IDS:-} ]]; then
  files+=(--file "$compose_directory/compose.bearer.yml")
fi

compose() {
  docker compose --project-name "$project" "${files[@]}" --profile operator "$@"
}

owned_objects() {
  local filter=label=com.docker.compose.project=$project
  docker ps --all --quiet --filter "$filter" || return 1
  docker volume ls --quiet --filter "$filter" || return 1
  docker network ls --quiet --filter "$filter"
}

# Every step is attempted; any cleanup failure or remaining owned object fails the run.
cleanup() {
  local status=$? cleanup_status=0 objects
  set +e
  acceptance_result "$status"
  status=$?
  if ((status != 0)) && [[ -n ${BRAID_ACCEPTANCE_LOG_DIRECTORY:-} ]]; then
    # Service logs and browser failure context carry no secrets: the server and tools emit
    # fixed status lines only, and the issuer and relays log no protocol values.
    mkdir -p "$BRAID_ACCEPTANCE_LOG_DIRECTORY/$project" &&
      compose logs --no-color --timestamps >"$BRAID_ACCEPTANCE_LOG_DIRECTORY/$project/services.log" 2>&1
    [[ -d $work/playwright ]] && cp -r "$work/playwright" "$BRAID_ACCEPTANCE_LOG_DIRECTORY/$project/"
  fi
  objects=$(owned_objects) || cleanup_status=1
  if [[ -n $objects || $cleanup_status != 0 ]] && ! compose down --volumes --remove-orphans --timeout 30 >/dev/null 2>&1; then
    cleanup_status=1
    # Compose cannot render the stack without its settings (for example after an early failure);
    # still remove its labelled objects, preserving the failed teardown as the run result.
    local filter=label=com.docker.compose.project=$project
    docker ps --all --quiet --filter "$filter" | xargs -r docker rm --force --volumes >/dev/null 2>&1 || cleanup_status=1
    docker network ls --quiet --filter "$filter" | xargs -r docker network rm >/dev/null 2>&1 || cleanup_status=1
    docker volume ls --quiet --filter "$filter" | xargs -r docker volume rm >/dev/null 2>&1 || cleanup_status=1
  fi
  objects=$(owned_objects) || cleanup_status=1
  [[ -z $objects ]] || { echo 'Owned compose objects remain.' >&2; cleanup_status=1; }
  if ((${#built_images[@]} > 0)); then
    docker image rm "${built_images[@]}" >/dev/null 2>&1 || cleanup_status=1
  fi
  rm -rf -- "$work" || cleanup_status=1
  if ((cleanup_status != 0)); then
    echo 'Cleanup of owned resources failed.' >&2
    status=1
  fi
  if ((status != 0)); then
    echo 'Acceptance failed.' >&2
  elif [[ -n ${BRAID_ACCEPTANCE_HOLD:-} ]]; then
    echo 'Held stack removed.'
  elif [[ ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} == true ]]; then
    echo 'Client-stage acceptance passed (browser workflows not run).'
  else
    echo 'Acceptance passed.'
  fi
  exit "$status"
}
trap cleanup EXIT

fail() {
  printf 'FAILED: %s\n' "$1" >&2
  exit 1
}

# A dedicated client stage can qualify itself on the same packaged stack without borrowing a browser.
[[ $(bun --version) == "$(<"$repository/.bun-version")" ]] || fail 'Install the Bun version pinned in .bun-version.'
case ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} in
  true) [[ -x ${BRAID_ACCEPTANCE_STAGE:-} && -z ${BRAID_ACCEPTANCE_HOLD:-} ]] ||
    fail 'Stage-only acceptance requires an executable BRAID_ACCEPTANCE_STAGE and no hold.' ;;
  false)
    [[ -x ${BRAID_CHROMIUM_EXECUTABLE:-} ]] || fail 'Set BRAID_CHROMIUM_EXECUTABLE to a Chromium executable.'
    [[ -d $repository/node_modules/@playwright/test ]] || fail 'Run bun install --frozen-lockfile in the repository first.' ;;
  *) fail 'BRAID_ACCEPTANCE_STAGE_ONLY must be true or false' ;;
esac
export BRAID_ACCEPTANCE_OLLAMA_VOLUME=${BRAID_ACCEPTANCE_OLLAMA_VOLUME:-braid-ollama-models}
export BRAID_ACCEPTANCE_CHAT_MODEL=${BRAID_ACCEPTANCE_CHAT_MODEL:-qwen2.5:1.5b}
case ${BRAID_ACCEPTANCE_MODEL_FIXTURE:-false} in
  false) docker volume inspect "$BRAID_ACCEPTANCE_OLLAMA_VOLUME" >/dev/null 2>&1 ||
    fail "Model volume $BRAID_ACCEPTANCE_OLLAMA_VOLUME is missing; see docs/hosted-acceptance.md." ;;
  true) export BRAID_ACCEPTANCE_MODEL_FIXTURE=true ;;
  *) fail 'BRAID_ACCEPTANCE_MODEL_FIXTURE must be true or false' ;;
esac
export BRAID_ACCEPTANCE_BUN_IMAGE=${BRAID_ACCEPTANCE_BUN_IMAGE:-$(sed -nE 's/^ARG BUN_IMAGE=(.+)$/\1/p' "$repository/deploy/container/Dockerfile")}

export BRAID_ACCEPTANCE_WORK=$work BRAID_ACCEPTANCE_PRODUCT_SOURCE=$repository
if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-} ]]; then
  BRAID_ACCEPTANCE_PRODUCT_COMMIT=$(git -C "$repository" rev-parse HEAD)
  export BRAID_ACCEPTANCE_PRODUCT_COMMIT
  # Build from the named commit even when the harness has local edits. Never
  # attach its commit label to uncommitted or unrelated working-tree inputs.
  if [[ -z ${BRAID_IMAGE:-} || -z ${BRAID_EDGE_IMAGE:-} || -z ${BRAID_WORKER_IMAGE:-} ||
        -z ${BRAID_FERRULE_SERVICE_IMAGE:-} || -z ${BRAID_ENDPOINT_IMAGE:-} ]]; then
    BRAID_ACCEPTANCE_PRODUCT_SOURCE=$work/product-source
    mkdir "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
    git -C "$repository" archive "$BRAID_ACCEPTANCE_PRODUCT_COMMIT" | tar -xf - -C "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
  fi
fi

if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-} ]]; then
  for binding in BRAID_IMAGE:braid BRAID_EDGE_IMAGE:edge BRAID_WORKER_IMAGE:braid-worker; do
    setting=${binding%:*}
    target=${binding#*:}
    if [[ -z ${!setting:-} ]]; then
      build "$target:$project" --file "$BRAID_ACCEPTANCE_PRODUCT_SOURCE/deploy/container/Dockerfile" --target "$target" "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
      export "$setting=$target:$project"
    fi
  done
  if [[ -z ${BRAID_ENDPOINT_IMAGE:-} ]]; then
    build "braid-mapping-endpoint:$project" --file "$BRAID_ACCEPTANCE_PRODUCT_SOURCE/deploy/container/Dockerfile" \
      --target braid-mapping-endpoint "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
    export BRAID_ENDPOINT_IMAGE=braid-mapping-endpoint:$project
  fi
elif [[ -z ${BRAID_IMAGE:-} ]]; then
  for target in braid edge braid-worker; do
    build "$target:$project" --file "$BRAID_ACCEPTANCE_PRODUCT_SOURCE/deploy/container/Dockerfile" --target "$target" "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
  done
  export BRAID_IMAGE=braid:$project BRAID_EDGE_IMAGE=edge:$project BRAID_WORKER_IMAGE=braid-worker:$project
fi
if [[ -z ${BRAID_FERRULE_SERVICE_IMAGE:-} ]]; then
  # A supplied native image must be a tag or registry digest of an engines/ferrule-host build.
  native=${BRAID_FERRULE_NATIVE_IMAGE:-}
  if [[ -z $native ]]; then
    build "braid-ferrule-native:$project" "$BRAID_ACCEPTANCE_PRODUCT_SOURCE/engines/ferrule-host"
    native=braid-ferrule-native:$project
  elif [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-} ]]; then
    native_config=$(docker image inspect --format '{{.Id}}' "$native")
    [[ $native_config =~ ^sha256:[0-9a-f]{64}$ &&
       $(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$native_config") == \
       "linux/amd64 $BRAID_ACCEPTANCE_PRODUCT_COMMIT" ]] || fail 'prebuilt native platform or source differs from the service build'
    # BuildKit's FROM needs a repository reference. Use our own tag for the
    # verified config so a caller changing their tag cannot change the base.
    native=braid-ferrule-native:$project
    docker image tag "$native_config" "$native"
    built_images+=("$native")
  fi
  container=$(docker create --label "com.docker.compose.project=$project" "$native")
  docker cp "$container:/ferrule-host" "$work/ferrule-host" >/dev/null
  docker rm "$container" >/dev/null
  native_digest=$(sha256sum "$work/ferrule-host" | cut -d' ' -f1)
  rm -f "$work/ferrule-host"
  build "braid-ferrule-service:$project" --file "$BRAID_ACCEPTANCE_PRODUCT_SOURCE/engines/ferrule-service/Dockerfile" \
    --build-arg "BRAID_NATIVE_IMAGE=$native" --build-arg "BRAID_NATIVE_BINARY_SHA256=$native_digest" "$BRAID_ACCEPTANCE_PRODUCT_SOURCE"
  export BRAID_FERRULE_SERVICE_IMAGE=braid-ferrule-service:$project
fi

if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-}${BRAID_ENDPOINT_ACCEPTANCE_MANIFEST:-} ]]; then
  args=()
  if [[ -n ${BRAID_ENDPOINT_ACCEPTANCE_MANIFEST:-} ]]; then args+=(--manifest "$BRAID_ENDPOINT_ACCEPTANCE_MANIFEST"); fi
  python3 -B "$compose_directory/endpoint-images.py" prepare --work "$work" "${args[@]}" \
    --image "server=$BRAID_IMAGE" --image "edge=$BRAID_EDGE_IMAGE" --image "worker=$BRAID_WORKER_IMAGE" \
    --image "mappingEndpoint=$BRAID_ENDPOINT_IMAGE" --image "ferruleService=$BRAID_FERRULE_SERVICE_IMAGE"
  # Keep digest-addressable input references. Freeze local tags to their Docker
  # config IDs before any container, identity probe, browser restart or scale.
  image_input() { jq -er --arg role "$1" '.images[$role].runAs' "$work/endpoint-image-inputs.json"; }
  BRAID_IMAGE=$(image_input server)
  BRAID_EDGE_IMAGE=$(image_input edge)
  BRAID_WORKER_IMAGE=$(image_input worker)
  BRAID_ENDPOINT_IMAGE=$(image_input mappingEndpoint)
  BRAID_FERRULE_SERVICE_IMAGE=$(image_input ferruleService)
fi

for role in POSTGRES_ADMIN MIGRATOR RUNTIME INGEST CATALOG METADATA CREATOR REPORT DERIVATION MAINTENANCE \
  IDENTITY PAYLOAD_PERMISSION SESSION_READER SESSION_WRITER CHAT_READER CHAT_WRITER CHAT_APPROVER CHAT_LIFECYCLE \
  PREVIEW_READER PREVIEW_WRITER CASE_READER CASE_WRITER RUN_READER RUN_WRITER COMPARISON BUILD_READER BUILD_WRITER BUILD_RUN_READER \
  BUILD_RUN_WRITER BUILD_DISPATCHER BUILD_METADATA QUALIFICATION_READER QUALIFICATION_WRITER RELEASE_READER RELEASE_WRITER INVOCATION_GRANT_WRITER INVOCATION_WRITER API_AUDIT_WRITER TRIGGER_WORKER DRAFT_READER DRAFT_WRITER; do
  export "BRAID_LOCAL_${role}_PASSWORD=$(openssl rand -hex 24)"
done
new_pem() {
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj "/CN=$1" \
    -keyout "$work/$1.key" -out "$work/$1.crt" 2>/dev/null
  cat "$work/$1.key" "$work/$1.crt"
}
# Each side of a pinned transport pins the other's certificate (SHA-256 of its DER encoding).
pin() { openssl x509 -in "$work/$1.crt" -outform DER | openssl dgst -sha256 -r | cut -d' ' -f1; }
# The run's own certificate authority and the two TLS names it signs. The server trusts only this
# authority; the browser admits the leaves' public keys for this run.
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 -subj '/CN=Braid acceptance test authority' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/authority.key" -out "$work/authority.crt" 2>/dev/null
new_leaf() {
  openssl req -new -newkey rsa:2048 -nodes -sha256 -subj "/CN=$2" -keyout "$work/$1.key" -out "$work/$1.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=critical,CA:FALSE\n' \
    "$2" >"$work/$1.ext"
  openssl x509 -req -in "$work/$1.csr" -CA "$work/authority.crt" -CAkey "$work/authority.key" -CAcreateserial \
    -days 2 -sha256 -extfile "$work/$1.ext" -out "$work/$1.crt" 2>/dev/null
  cat "$work/$1.key" "$work/$1.crt" "$work/authority.crt"
}
spki() { openssl x509 -in "$work/$1.crt" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | base64; }

unset BRAID_PRIVATE_STORAGE_ROOT # compose.acceptance.yml leaves it unset for Blob storage
export BRAID_PUBLIC_HOST=braid.example.test BRAID_EDGE_TRUSTED_PROXIES=
export BRAID_COMPOSE_PORT=0 BRAID_ACCEPTANCE_HTTPS_PORT=0 BRAID_ACCEPTANCE_ISSUER_PORT=0
BRAID_SESSION_KEY_PEM=$(new_pem braid-session-key)
BRAID_ENTRA_CLIENT_PEM=$(new_pem braid-entra-client)
BRAID_ACCEPTANCE_CLIENT_CERTIFICATE=$(cat "$work/braid-entra-client.crt")
BRAID_SESSION_ORGANIZATION_ID=$(cat /proc/sys/kernel/random/uuid)
BRAID_ENTRA_TENANT_ID=$(cat /proc/sys/kernel/random/uuid)
BRAID_ENTRA_CLIENT_ID=$(cat /proc/sys/kernel/random/uuid)
BRAID_ACCEPTANCE_SUBJECT=$(openssl rand 32 | basenc --base64url | tr -d '=')
BRAID_ACCEPTANCE_OBJECT_ID=$(cat /proc/sys/kernel/random/uuid)
BRAID_ACCEPTANCE_ISSUER_PEM=$(new_leaf issuer login.microsoftonline.com)
BRAID_ACCEPTANCE_INGRESS_PEM=$(new_leaf ingress "$BRAID_PUBLIC_HOST")
BRAID_ACCEPTANCE_TRUST_PEM=$(cat "$work/authority.crt")
BRAID_ACCEPTANCE_SIGNING_KEY=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)
export BRAID_SESSION_KEY_PEM BRAID_ENTRA_CLIENT_PEM BRAID_ACCEPTANCE_CLIENT_CERTIFICATE BRAID_SESSION_ORGANIZATION_ID \
  BRAID_ENTRA_TENANT_ID BRAID_ENTRA_CLIENT_ID BRAID_ACCEPTANCE_SUBJECT BRAID_ACCEPTANCE_OBJECT_ID BRAID_ACCEPTANCE_ISSUER_PEM \
  BRAID_ACCEPTANCE_INGRESS_PEM BRAID_ACCEPTANCE_TRUST_PEM BRAID_ACCEPTANCE_SIGNING_KEY
# The service's build identity is the digest of the exact worker binary recorded in its image.
BRAID_ACCEPTANCE_FERRULE_CONFIG=$(docker image inspect --format '{{.Id}}' "$BRAID_FERRULE_SERVICE_IMAGE")
[[ $BRAID_ACCEPTANCE_FERRULE_CONFIG =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'service image config ID'
export BRAID_ACCEPTANCE_FERRULE_CONFIG
worker_digest=$(docker image inspect --format '{{index .Config.Labels "io.braid.ferrule.worker-sha256"}}' "$BRAID_ACCEPTANCE_FERRULE_CONFIG")
[[ $worker_digest =~ ^[0-9a-f]{64}$ ]] || fail 'service image identity label'
BRAID_FERRULE_SERVICE_IDENTITY=sha256:$worker_digest
# Measure the trusted local image, including its installed compiler implementation. This is
# not an automatic adoption of an unknown remote replica's advertised identity. The browser run
# checks the build's provenance against the combined identity recorded here.
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --label "com.docker.compose.project=$project" --tmpfs /tmp:size=256m,mode=1777 \
  --memory 3g --pids-limit 256 "$BRAID_ACCEPTANCE_FERRULE_CONFIG" identity >"$work/compiler-identity.json"
BRAID_FERRULE_COMPILE_TOOLCHAIN=$(bun -e '
  const fs = require("node:fs");
  const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const pin = /^sha256:[a-f0-9]{64}$/;
  if (value.schema !== "braid.compiler-image-identity.v1" || Object.keys(value).length !== 4 ||
    value.native !== process.argv[2] || !pin.test(value.toolchain) || !pin.test(value.build) ||
    value.build === value.native) process.exit(1);
  process.stdout.write(value.toolchain);
' "$work/compiler-identity.json" "$BRAID_FERRULE_SERVICE_IDENTITY") || fail 'service compiler identity'
export BRAID_FERRULE_COMPILE_TOOLCHAIN
BRAID_FERRULE_SERVICE_PEM=$(new_pem braid-ferrule-service)
BRAID_FERRULE_SERVICE_CLIENT_PEM=$(new_pem braid-ferrule-service-client)
BRAID_RUNS_FERRULE_SERVICE_CLIENT_PEM=$(new_pem braid-ferrule-runs-client)
BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256=$(pin braid-ferrule-service)
BRAID_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256=$(pin braid-ferrule-service-client)
BRAID_RUNS_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256=$(pin braid-ferrule-runs-client)
export BRAID_FERRULE_SERVICE_IDENTITY BRAID_FERRULE_SERVICE_PEM BRAID_FERRULE_SERVICE_CLIENT_PEM \
  BRAID_RUNS_FERRULE_SERVICE_CLIENT_PEM BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256 \
  BRAID_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256 BRAID_RUNS_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256
export BRAID_FERRULE_SERVICE_REPLICAS=${BRAID_FERRULE_SERVICE_REPLICAS:-2}
BRAID_CHAT_PROFILES_JSON=$(printf '{"version":1,"retentionDays":7,"turnSeconds":180,"maxOutputTokens":512,"profiles":[{"id":"local-acceptance","version":1,"displayName":"Local acceptance model","provider":"ollama","dialect":"ollamaChatNdjson","model":"%s","endpoint":"http://127.0.0.1:11434/api/chat","loopbackFixture":true,"requestThinkFalse":true,"credentialReference":null,"capabilities":["text","functionTools"],"metadataPolicy":{"id":"mapping-metadata","version":1,"mappingMetadataAllowed":true,"payloadsAllowed":false}},{"id":"local-acceptance-payloads","version":1,"displayName":"Local acceptance samples","provider":"ollama","dialect":"ollamaChatNdjson","model":"%s","endpoint":"http://127.0.0.1:11434/api/chat","loopbackFixture":true,"requestThinkFalse":true,"credentialReference":null,"capabilities":["text","functionTools"],"metadataPolicy":{"id":"mapping-and-samples","version":1,"mappingMetadataAllowed":true,"payloadsAllowed":true}}],"credentials":[]}' \
  "$BRAID_ACCEPTANCE_CHAT_MODEL" "$BRAID_ACCEPTANCE_CHAT_MODEL")
export BRAID_CHAT_PROFILES_JSON

compose config --quiet || fail 'acceptance stack configuration'
networks=$(compose config --networks) || fail 'acceptance stack networks'
files+=(--file "$work/subnets.yml")
runtime_services=(server edge ferrule runs server-relay runs-relay issuer ingress model)
echo "Starting $project from new volumes"
start_on_test_subnets "$work/subnets.yml" "$work/up.log" "$networks" --detach --wait --wait-timeout 300 "${runtime_services[@]}" ||
  { tail -n 20 "$work/up.log" >&2; compose logs --no-color 2>&1 | tail -n 60 >&2; fail 'stack start'; }
if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-}${BRAID_ENDPOINT_ACCEPTANCE_MANIFEST:-} ]]; then
  verify_endpoint_images browser-start || fail 'browser stack image provenance'
elif [[ ${BRAID_ENDPOINT_ACCEPTANCE_RUN:-} == stage ]]; then
  BRAID_IMAGE=$(running_config server) || fail 'running Session server image'
  BRAID_EDGE_IMAGE=$(running_config edge) || fail 'running edge image'
  BRAID_WORKER_IMAGE=$(running_config runs) || fail 'running worker image'
  BRAID_FERRULE_SERVICE_IMAGE=$(running_config ferrule) || fail 'running Ferrule replica images'
  [[ $BRAID_FERRULE_SERVICE_IMAGE == "$BRAID_ACCEPTANCE_FERRULE_CONFIG" ]] || fail 'Ferrule changed after its identity report'
  export BRAID_IMAGE BRAID_EDGE_IMAGE BRAID_WORKER_IMAGE BRAID_FERRULE_SERVICE_IMAGE
fi
for service in migrate blob-container storage-init session-keys; do
  [[ $(docker inspect --format '{{.State.ExitCode}}' "$(compose ps --all --quiet "$service")") == 0 ]] ||
    fail "$service exit status"
done
echo 'ok - migration, Blob container, Blob store and key-ring steps completed'
if [[ ${BRAID_ACCEPTANCE_MODEL_FIXTURE:-false} != true ]]; then
  compose exec -T model ollama list | grep -q -F "$BRAID_ACCEPTANCE_CHAT_MODEL" ||
    fail "chat model $BRAID_ACCEPTANCE_CHAT_MODEL is not in $BRAID_ACCEPTANCE_OLLAMA_VOLUME"
fi

# No container of the stack receives the Docker socket.
verify_socket_free_stack || fail 'no Docker socket in the hosted stack'
echo 'ok - no container mounts the Docker socket'

# Owner preparation for the one signed-in user: the organization, an active principal with
# organization admission, the exact external identity binding and project creation permission.
# Nothing here grants a project role; creating a project makes the user its administrator.
principal=$(cat /proc/sys/kernel/random/uuid)
owner() {
  compose run --rm --no-deps -T "$@" >"$work/owner.out" 2>&1 ||
    { cat "$work/owner.out" >&2; fail "owner command $*"; }
}
owner -e "BRAID_DEV_ORGANIZATION_ID=$BRAID_SESSION_ORGANIZATION_ID" -e "BRAID_DEV_PRINCIPAL_ID=$principal" \
  -e 'BRAID_DEV_ORGANIZATION_NAME=Acceptance organization' migrate database provision-development-identity
owner -e "BRAID_DELIVER_OWNER_INPUT={\"tenantId\":\"$BRAID_ENTRA_TENANT_ID\",\"objectId\":\"$BRAID_ACCEPTANCE_OBJECT_ID\"}" \
  migrate database bind-entra-user "$principal"
grep -q '"outcome":"created"' "$work/owner.out" || fail 'identity binding'
owner migrate database set-project-creation-capability "$BRAID_SESSION_ORGANIZATION_ID" "$principal" true
echo 'ok - one external identity bound to an admitted principal that may create projects'

https_port=$(compose port ingress 8443 | cut -d: -f2)
issuer_port=$(compose port issuer 443 | cut -d: -f2)
export BRAID_ACCEPTANCE_BASE_URL=https://$BRAID_PUBLIC_HOST
export BRAID_ACCEPTANCE_HOST_RULES="MAP $BRAID_PUBLIC_HOST:443 127.0.0.1:$https_port, MAP login.microsoftonline.com:443 127.0.0.1:$issuer_port, MAP * ~NOTFOUND"
BRAID_ACCEPTANCE_SPKI=$(spki issuer),$(spki ingress)
export BRAID_ACCEPTANCE_SPKI
export BRAID_ACCEPTANCE_COMPOSE_PROJECT=$project
BRAID_ACCEPTANCE_COMPOSE_FILES=$(printf '%s:' "$compose_directory"/compose.{yml,ferrule-service.yml,features.yml,acceptance.yml})
export BRAID_ACCEPTANCE_COMPOSE_FILES=${BRAID_ACCEPTANCE_COMPOSE_FILES%:}
if [[ ${BRAID_ACCEPTANCE_MODEL_FIXTURE:-false} == true ]]; then
  export BRAID_ACCEPTANCE_COMPOSE_FILES="$BRAID_ACCEPTANCE_COMPOSE_FILES:$compose_directory/compose.model-fixture.yml"
fi
export BRAID_ACCEPTANCE_COMPOSE_FILES="$BRAID_ACCEPTANCE_COMPOSE_FILES:$work/subnets.yml"
if [[ -n ${BRAID_API_BEARER_CLIENT_IDS:-} ]]; then
  export BRAID_ACCEPTANCE_COMPOSE_FILES="$BRAID_ACCEPTANCE_COMPOSE_FILES:$compose_directory/compose.bearer.yml"
fi
export BRAID_ACCEPTANCE_PRINCIPAL_ID=$principal
export BRAID_ACCEPTANCE_WORK=$work
export BRAID_ACCEPTANCE_FIXTURES=$repository/engines/ferrule-host/tests/fixtures

if [[ -n ${BRAID_ACCEPTANCE_HOLD:-} ]]; then
  # Debugging aid: keep the stack for manual browser runs until the release file appears.
  export -p | grep -E ' (BRAID_|DOCKER_CONFIG=)' >"$work/environment"
  chmod 0600 "$work/environment"
  echo "Holding $project: source $work/environment, then touch $work/release to clean up."
  until [[ -e $work/release ]]; do sleep 5; done
  acceptance_complete=true
  exit 0
fi

if [[ ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} == true ]]; then
  echo "Running the standalone client stage $(basename -- "$BRAID_ACCEPTANCE_STAGE")"
  "$BRAID_ACCEPTANCE_STAGE" || fail 'standalone client stage'
else
  echo 'Running the browser flows'
  # An optional command prefix for the browser run, for example a virtual display or a lock.
  read -r -a wrapper <<<"${BRAID_ACCEPTANCE_BROWSER_WRAPPER:-}"
  (cd "$repository/apps/web" && "${wrapper[@]}" bun run test:e2e --config playwright.hosted-acceptance.config.ts) ||
    fail 'browser flows'
  # Each use of the application's own recovery controls on a slow host, the chat attempts the
  # local model needed for a turn with a tool call and verified citations, and the attempt that
  # completed the build.
  echo "ok - browser flows passed: $(cat "$work/acceptance-facts.json")"
fi

# The run's own evidence: sign-in went through the issuer without refusals, every service replica
# is still healthy (a replica with unconfirmed cleanup fails readiness) and nothing restarted on its own.
compose logs --no-color issuer >"$work/issuer.log" 2>&1
if [[ ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} == true ]]; then
  grep -q 'issuer public-token' "$work/issuer.log" || fail 'no public-client token was redeemed at the issuer'
else
  grep -q 'issuer token' "$work/issuer.log" || fail 'no token was redeemed at the issuer'
fi
! grep -q 'issuer refused' "$work/issuer.log" || fail "issuer refusals: $(grep -c 'issuer refused' "$work/issuer.log")"
echo 'ok - every sign-in redeemed its code at the issuer without a refusal'
# The browser returns the service to two replicas; a standalone stage uses the configured count.
replicas=2
if [[ ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} == true ]]; then replicas=$BRAID_FERRULE_SERVICE_REPLICAS; fi
verify_healthy_ferrule "$replicas" || fail 'Ferrule service replica inventory or health'
echo 'ok - every Ferrule service replica is healthy'
project_id=$(cat "$work/project-id" 2>/dev/null) || fail 'the client run recorded no project'
compose run --rm --no-deps -T maintenance run-once "$BRAID_SESSION_ORGANIZATION_ID" "$project_id" \
  >"$work/maintenance.out" 2>"$work/maintenance.err" || { tail -n 5 "$work/maintenance.err" >&2; fail 'maintenance over the Blob store'; }
grep -q '"outcome":"finished","failure":null' "$work/maintenance.out" || fail 'maintenance outcome'
grep -q '"filesystemTraversalComplete":true' "$work/maintenance.out" || fail 'maintenance observation of the Blob store'
echo "ok - maintenance observed the project's Blob objects: $(grep -o '"publicationSlotsExamined":[0-9]*,"boundPublicationMatchesObserved":[0-9]*' "$work/maintenance.out")"

# An optional follow-on stage on this run's stack before cleanup, for example
# deploy/compose/endpoint-acceptance-test.sh. It inherits the run's environment, and its failure
# fails the run; the run's cleanup still removes the stack.
if [[ -n ${BRAID_ACCEPTANCE_STAGE:-} && ${BRAID_ACCEPTANCE_STAGE_ONLY:-false} != true ]]; then
  echo "Running the follow-on stage $(basename -- "$BRAID_ACCEPTANCE_STAGE")"
  "$BRAID_ACCEPTANCE_STAGE" || fail 'follow-on stage'
fi
if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-} ]]; then
  # Hand complete bytes to the waiting parent. The public path is still absent;
  # any failure in this shell's EXIT cleanup makes the parent discard the file.
  cat "$work/measured-endpoint.json" >"$BRAID_ENDPOINT_LOCAL_MANIFEST"
fi
acceptance_complete=true
