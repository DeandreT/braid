#!/usr/bin/env bash
# A clean EXIT alone is not proof that every acceptance stage completed. Signal
# traps also make the failure status available before the EXIT cleanup runs.
acceptance_complete=false
trap 'exit 130' INT
trap 'exit 143' TERM

acceptance_result() {
  local status=$1
  ((status == 0)) || return "$status"
  [[ $acceptance_complete == true ]]
}

# Keep the candidate on the destination filesystem. The outer command returns
# only after its EXIT cleanup. A no-replace rename consumes the staging file:
# there is no private directory or second link to clean up after publication.
run_with_local_manifest() (
  set -euo pipefail
  umask 077
  local destination=$1 staging
  shift
  staging=$(mktemp -- "$(dirname -- "$destination")/.braid-qualification.XXXXXXXX")
  export BRAID_ENDPOINT_LOCAL_MANIFEST=$staging
  trap '[[ ! -e $staging ]] || rm -f -- "$staging"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  "$@" || exit $?
  [[ -s $BRAID_ENDPOINT_LOCAL_MANIFEST ]] || exit 1
  python3 -B "$compose_directory/endpoint-images.py" publish "$staging" "$destination" || exit $?
  trap - EXIT
)

# The enclosing work directory is private. Keep Git's public file and
# executable modes inside the image build context, regardless of its umask.
archive_product_source() {
  git -C "$1" archive "$2" | tar -xpf - -C "$3"
}

# The browser stack and the endpoint stage use the same private baseline. Get
# the IDs from this Compose project on each observation, including every replica.
verify_endpoint_images() {
  local phase=$1 inventory=$2 role_service containers id
  shift 2
  local roles=(server:server edge:edge worker:runs ferruleService:ferrule)
  if [[ $phase == endpoint-* ]]; then roles+=(mappingEndpoint:endpoint); fi
  local args=(check --work "$BRAID_ACCEPTANCE_WORK" --phase "$phase")
  for role_service in "${roles[@]}"; do
    containers=$("$inventory" ps --all --quiet "${role_service#*:}") && [[ -n $containers ]] || return 1
    for id in $containers; do args+=(--container "${role_service%%:*}=$id"); done
  done
  python3 -B "$compose_directory/endpoint-images.py" "${args[@]}" "$@"
}

# The ordinary unmanifested endpoint run also reuses the exact images that
# actually started, even when its caller supplied tags and Compose pulled them.
running_config() {
  local ids id actual first=''
  ids=$(compose ps --all --quiet "$1") && [[ -n $ids ]] || return 1
  for id in $ids; do
    actual=$(docker inspect --format '{{.Image}} {{.State.Running}}' "$id") || return 1
    [[ $actual =~ ^(sha256:[0-9a-f]{64})\ true$ ]] || return 1
    actual=${actual% true}
    [[ -z $first || $first == "$actual" ]] || return 1
    first=$actual
  done
  printf '%s\n' "$first"
}

# Fail on a missing inventory or failed inspection as well as an unsafe mount.
verify_socket_free_stack() {
  local containers id mounts
  containers=$(compose ps --all --quiet) && [[ -n $containers ]] || return 1
  for id in $containers; do
    mounts=$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{println}}{{end}}' "$id") || return 1
    [[ $mounts != *docker.sock* ]] || return 1
  done
}

verify_healthy_ferrule() {
  local containers id count=0
  containers=$(compose ps --all --quiet ferrule) || return 1
  for id in $containers; do
    [[ $(docker inspect --format '{{.State.Health.Status}}' "$id") == healthy ]] || return 1
    count=$((count + 1))
  done
  ((count > 0 && count == $1))
}

# Only the local-manifest mode needs BuildKit's OCI export metadata and source
# labels. Both callers own their own tag list for cleanup.
build() {
  local tag=$1 metadata
  shift
  echo "Building $tag"
  if [[ -n ${BRAID_ENDPOINT_LOCAL_MANIFEST:-} ]]; then
    metadata=$(printf '%s' "$tag" | sha256sum | cut -d' ' -f1)
    docker buildx build --platform linux/amd64 --load --provenance=false --tag "$tag" \
      --metadata-file "$BRAID_ACCEPTANCE_WORK/$metadata.build.json" \
      --label "org.opencontainers.image.revision=$BRAID_ACCEPTANCE_PRODUCT_COMMIT" "$@"
  else
    docker build --quiet --tag "$tag" "$@" >/dev/null
  fi
  built_images+=("$tag")
}
