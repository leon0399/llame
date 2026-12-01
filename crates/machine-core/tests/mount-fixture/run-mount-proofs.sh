#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  printf '%s\n' 'usage: run-mount-proofs.sh <musl-test-binary>' >&2
  exit 2
fi

test_binary=$1
fixture_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
build_context=${RUNNER_TEMP:?RUNNER_TEMP must be set}/llame-physical-mount-fixture
image=${LLAME_MOUNT_PROOF_IMAGE:-llame-physical-mount-fixture:${GITHUB_RUN_ID:-local}}

mkdir -p "$build_context"
install -m 0755 "$test_binary" "$build_context/physical-mounts"
install -m 0644 "$fixture_directory/Dockerfile" "$build_context/Dockerfile"

docker build \
  --file "$build_context/Dockerfile" \
  --tag "$image" \
  "$build_context"

# The only supplied runtime mount is the disposable fixture tmpfs.
# No host bind, socket, PID namespace, or device is supplied.
docker run --rm \
  --network none \
  --read-only \
  --cap-add SYS_ADMIN \
  --security-opt apparmor=unconfined \
  --tmpfs /fixtures:rw,nosuid,nodev \
  --env LLAME_MOUNT_PROOF_CI=1 \
  "$image" \
  --ignored \
  --test-threads=1
