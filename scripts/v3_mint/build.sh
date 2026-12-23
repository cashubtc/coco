#!/usr/bin/env bash
set -euo pipefail

# CDK #2951 includes mint-side Nutroot witness verification (#3061) and request-bound BATs.
CDK_REV=fcfa980547f43ecb1cc5a84b694871f4c4e717ad
image="coco-cdk-v3:${CDK_REV:0:12}"

case "${1:-}" in
    --print-rev) echo "$CDK_REV"; exit 0 ;;
    --print-image) echo "$image"; exit 0 ;;
    --rebuild|'') ;;
    *) echo "Usage: $0 [--rebuild|--print-image|--print-rev]" >&2; exit 1 ;;
esac

# Ignore DOCKER_DEFAULT_PLATFORM overrides used to run the legacy image on Apple Silicon.
arch=$(docker version --format '{{.Server.Arch}}')
if [[ ${1:-} != --rebuild ]] && \
    [[ $(docker image inspect --format '{{.Architecture}} {{index .Config.Labels "cashu.cdk.rev"}}' "$image" 2>/dev/null) == "$arch $CDK_REV" ]]; then
    echo "Using $image (linux/$arch)"
    exit 0
fi

docker build --load --platform "linux/$arch" --build-arg "CDK_REV=$CDK_REV" \
    --tag "$image" "$(dirname "${BASH_SOURCE[0]}")"
