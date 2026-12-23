#!/usr/bin/env bash
# Stage 0 uses only real CDK containers, Keycloak and cashu-ts. No Coco suites or skip paths.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
# shellcheck source=fixture.sh
source scripts/v3_mint/fixture.sh
unset CUSTOM_UNIT
prepare_v3_image
revision=$(scripts/v3_mint/build.sh --print-rev)
label=$(docker image inspect --format '{{index .Config.Labels "cashu.cdk.rev"}}' "$CDK_V3_IMAGE")
actual=$(docker run --rm --platform "$V3_PLATFORM" "$CDK_V3_IMAGE" cat /etc/coco-v3-mint-rev)
if [[ "$actual" != "$revision" || "$label" != "$revision" ]]; then
    echo "Expected CDK $revision, image reports $actual with label $label" >&2
    exit 1
fi
echo "Checking $CDK_V3_IMAGE built from cashubtc/cdk@$revision"
docker image inspect --format 'Image ID {{.Id}}, digests {{json .RepoDigests}}' "$CDK_V3_IMAGE"

# A missing SDK, unreachable mint or unrelated startup failure must not pass this control.
if output=$(scripts/test-integration.sh core --mint-profile legacy --fixture-only 2>&1); then
    echo "V3 readiness unexpectedly passed on the legacy image" >&2
    exit 1
elif ! grep -Eq '^V3 mint probe failed: No active 02 keyset for sat \(found (00[0-9a-f]{14}|01[0-9a-f]{64})\)$' <<< "$output"; then
    echo "$output" >&2
    exit 1
fi
echo "Legacy-only mint failed the v3 probe as expected (no active 02 keyset for sat)"

scripts/test-integration.sh core --fixture-only --mint-profile v3
scripts/test-integration.sh core --fixture-only --mint-profile v3 --custom-unit usd
scripts/test-integration.sh core --fixture-only --mint-profile mixed
scripts/auth_mint/test-auth-integration.sh --fixture-only --mint-profile v3
echo "CDK v3 fixture verified for sat, usd, mixed and blind auth"
