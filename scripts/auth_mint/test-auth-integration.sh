#!/bin/bash
#
# Auth integration tests for NUT-21/22.
#
# Fully automated via Keycloak password grant — no browser needed.
#   ./scripts/auth_mint/test-auth-integration.sh
#
# Prerequisites: docker, curl

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
# shellcheck source=../v3_mint/fixture.sh
source "$SCRIPT_DIR/../v3_mint/fixture.sh"

MINT_PROFILE=${MINT_PROFILE:-legacy}
FIXTURE_ONLY=false
V3_AUTH_CONFIG=""
compose=(docker compose -p "coco-auth-$$-$RANDOM" -f "$SCRIPT_DIR/docker-compose.yml")

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR]${NC} $1"; }
log_test()  { echo -e "${BLUE}[TEST]${NC} $1"; }

# Invoked by the EXIT trap.
# shellcheck disable=SC2317
cleanup() {
    local result=$?
    if [[ "$result" != 0 ]]; then
        "${compose[@]}" logs --tail 100 keycloak || true
        local mint_container
        mint_container=$("${compose[@]}" ps -aq mint) || true
        if [[ -n "$mint_container" ]]; then
            mint_diagnostics "$mint_container" "$MINT_URL" "$V3_AUTH_CONFIG" || true
        fi
    fi
    log_info "Stopping auth mint containers..."
    "${compose[@]}" down -v --remove-orphans || true
    if [[ -n "$V3_AUTH_CONFIG" ]]; then rm -f "$V3_AUTH_CONFIG"; fi
}

wait_for_service() {
    local url=$1
    local name=$2
    local max_attempts=${3:-60}
    local attempt=0

    log_info "Waiting for $name..."
    while (( attempt < max_attempts )); do
        if curl --max-time 3 -fs "$url" > /dev/null 2>&1; then
            log_info "$name is ready!"
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 2
    done
    log_error "$name failed to start after $max_attempts attempts"
    return 1
}

# Parse args
LOG_LEVEL=""
TEST_PATTERN=""

while [[ $# -gt 0 ]]; do
    case $1 in
        -l|--log-level) LOG_LEVEL="$2"; shift 2 ;;
        -t|--test-name-pattern) TEST_PATTERN="$2"; shift 2 ;;
        --mint-profile|--v3-image)
            if [[ -z "${2:-}" || "$2" == -* ]]; then log_error "$1 requires a value"; exit 1; fi
            if [[ "$1" == --mint-profile ]]; then MINT_PROFILE=$2; else CDK_V3_IMAGE=$2; fi
            shift 2
            ;;
        --mint-profile=*) MINT_PROFILE=${1#*=}; shift ;;
        --v3-image=*) CDK_V3_IMAGE=${1#*=}; shift ;;
        --fixture-only) FIXTURE_ONLY=true; shift ;;
        -h|--help)
            echo "Usage: $0 [-l LEVEL] [-t PATTERN] [--mint-profile legacy|v3|mixed] [--v3-image IMAGE] [--fixture-only]"
            echo ""
            echo "  -l LEVEL    Log level: error, warn, info, debug"
            echo "  -t PATTERN  Filter tests by name"
            echo "  --fixture-only  Verify the v3 Keycloak fixture without running Coco tests"
            exit 0
            ;;
        *) log_error "Unknown option: $1"; exit 1 ;;
    esac
done

# Check prerequisites
for cmd in docker curl bun; do
    if ! command -v $cmd &> /dev/null; then
        log_error "$cmd is not installed"
        exit 1
    fi
done

case "$MINT_PROFILE" in
    legacy)
        if [[ "$FIXTURE_ONLY" == true ]]; then
            log_error "--fixture-only requires --mint-profile v3 or mixed"
            exit 1
        fi
        COCO_AUTH_PORT=3339
        COCO_KEYCLOAK_PORT=8080
        ;;
    v3|mixed)
        prepare_v3_image
        COCO_AUTH_PORT=$(find_free_port)
        COCO_KEYCLOAK_PORT=$(find_free_port)
        while [[ "$COCO_KEYCLOAK_PORT" == "$COCO_AUTH_PORT" ]]; do
            COCO_KEYCLOAK_PORT=$(find_free_port)
        done
        ;;
    *) log_error "Invalid --mint-profile, expected legacy, v3 or mixed"; exit 1 ;;
esac
export COCO_AUTH_PORT COCO_KEYCLOAK_PORT MINT_PROFILE
MINT_URL="http://localhost:$COCO_AUTH_PORT"
KEYCLOAK_URL="http://localhost:$COCO_KEYCLOAK_PORT"

if [[ "$FIXTURE_ONLY" != true ]]; then
    log_info "Building packages..."
    cd "$PROJECT_ROOT/packages/adapter-tests" && bun run build
    cd "$PROJECT_ROOT/packages/core" && bun run build
fi

trap cleanup EXIT
if [[ "$MINT_PROFILE" != legacy ]]; then
    V3_AUTH_CONFIG=$(mktemp "${TMPDIR:-/tmp}/coco-auth-mint.XXXXXX")
    export V3_AUTH_CONFIG
    version=v3
    if [[ "$MINT_PROFILE" == mixed ]]; then version=v2; fi
    write_v3_mint_config "$COCO_AUTH_PORT" sat "$version" > "$V3_AUTH_CONFIG"
    # Share the legacy endpoint policy without copying its [info] mnemonic.
    awk '/^\[/ { auth = $0 == "[auth]" } auth' "$SCRIPT_DIR/cdk-config.toml" >> "$V3_AUTH_CONFIG"
    compose+=(-f "$SCRIPT_DIR/docker-compose.v3.yml")
fi

log_info "Starting Keycloak + CDK auth mint ($MINT_PROFILE)..."
"${compose[@]}" up -d keycloak
wait_for_service "${KEYCLOAK_URL}/realms/cashu" "Keycloak" 90
"${compose[@]}" up -d mint

# Run tests
cd "$PROJECT_ROOT/packages/core"

export MINT_URL
[ -n "$LOG_LEVEL" ] && export TEST_LOG_LEVEL="$LOG_LEVEL"

# Keycloak test credentials for automated token acquisition
export AUTH_TEST_KEYCLOAK_URL="$KEYCLOAK_URL"
export AUTH_TEST_CLIENT_ID="cashu-client"
export AUTH_TEST_USERNAME="test@test.com"
export AUTH_TEST_PASSWORD="testtest"

if [[ "$MINT_PROFILE" == legacy ]]; then
    wait_for_service "${MINT_URL}/v1/info" "CDK mint" 60
else
    probe=(--mode v3-auth --mint-url "$MINT_URL" --unit sat)
    if [[ "$MINT_PROFILE" == mixed ]]; then
        MINT_CONTAINER=$("${compose[@]}" ps -q mint)
        export MINT_CONTAINER MINT_ROTATE_CMD="$V3_MINT_DIR/rotate.sh"
        probe+=(--rotate-container "$MINT_CONTAINER")
    fi
    bun "$V3_MINT_DIR/verify-v3-mint.ts" "${probe[@]}"
    if [[ "$FIXTURE_ONLY" == true ]]; then exit 0; fi
    if [[ "$MINT_PROFILE" == mixed ]]; then CUSTOM_UNIT=sat "$MINT_ROTATE_CMD" v2; fi
fi

log_test "Auth integration tests (login + BAT)"

test_result=0
if [ -n "$TEST_PATTERN" ]; then
    bun test "test/integration/auth-login.test.ts" "test/integration/auth-bat.test.ts" -t "$TEST_PATTERN" --timeout 300000 || test_result=$?
else
    bun test "test/integration/auth-login.test.ts" "test/integration/auth-bat.test.ts" --timeout 300000 || test_result=$?
fi

if [ $test_result -eq 0 ]; then
    log_info "Auth integration tests passed!"
else
    log_error "Auth integration tests failed"
fi

exit $test_result
