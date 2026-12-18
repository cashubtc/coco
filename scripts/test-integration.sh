#!/bin/bash

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MINTD_IMAGE="cashubtc/mintd:0.17.0-rc.0"
MINT_CONFIG_FILES=()
MINT_START_ATTEMPTS=5
MINT_MNEMONIC='abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
# The second mint needs its own seed: a shared seed gives both mints identical keyset IDs.
SECOND_MINT_MNEMONIC='zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'
# Packages whose integration tests also get a second mint, exposed as MINT_URL_2 (Mint Swap needs two).
SECOND_MINT_PACKAGES=(core)
# Identifies this run's containers and temp files, so concurrent runs from other worktrees are left alone.
RUN_ID="$$-${RANDOM}${RANDOM}"
POSTGRES_CONTAINER=""

# Platform flag (arm64 hosts need linux/amd64 for mintd image)
case "$(uname -m)" in
arm64|aarch64) PLATFORM_FLAG=(--platform=linux/amd64) ;;
*) PLATFORM_FLAG=() ;;
esac

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

log_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

log_test() {
    echo -e "${BLUE}[TEST]${NC} $1"
}

normalize_custom_unit() {
    local unit=$1
    unit=$(printf '%s' "$unit" | tr '[:upper:]' '[:lower:]')

    if [[ ! "$unit" =~ ^[a-z0-9._-]+$ ]]; then
        log_error "Invalid custom unit: $1" >&2
        log_error "Custom units may only contain letters, numbers, dots, underscores, and hyphens" >&2
        return 1
    fi

    if [ "$unit" = "sat" ]; then
        log_error "Custom unit must be a non-sat unit" >&2
        return 1
    fi

    printf '%s' "$unit"
}

write_custom_unit_mint_config() {
    local port=$1
    local custom_unit=$2
    local config_file=$3
    local mnemonic=$4

    cat > "$config_file" <<EOF
[info]
url = "http://localhost:${port}/"
listen_host = "0.0.0.0"
listen_port = 3338
mnemonic = "${mnemonic}"

[database]
engine = "sqlite"

[ln]
ln_backend = "fakewallet"

[fake_wallet]
supported_units = ["sat", "${custom_unit}"]
fee_percent = 0.0
reserve_fee_min = 0
min_delay_time = 0
max_delay_time = 0
EOF
}

coverage_enabled_for_package() {
    local package_name=$1

    if [ "$ENABLE_COVERAGE" = "true" ] && [ "$package_name" = "core" ]; then
        return 0
    fi

    return 1
}

# Check if a package uses browser tests (has test:browser script)
is_browser_test_package() {
    local package_dir=$1
    local package_json="$package_dir/package.json"

    if [ -f "$package_json" ]; then
        if grep -q '"test:browser"' "$package_json" 2>/dev/null; then
            return 0
        fi
    fi
    return 1
}

# Check the Playwright browsers that packages/indexeddb/vitest.config.ts selects are installed.
# Installing them can change system packages, so that stays an explicit step for the caller.
check_playwright_browsers() {
    local browsers="chromium"
    if [ -n "${CI:-}" ]; then
        browsers="chromium firefox webkit"
    fi

    cd "$PROJECT_ROOT/packages/indexeddb"
    # shellcheck disable=SC2016
    if ! BROWSERS="$browsers" bun -e '
        import { existsSync } from "node:fs";
        import * as playwright from "playwright";
        const isMissing = (name) => !existsSync(playwright[name].executablePath());
        process.exit(process.env.BROWSERS.split(" ").some(isMissing) ? 1 : 0);
    '; then
        log_error "Playwright browsers for the indexeddb tests are not installed. Install them with:"
        log_error "  bun --cwd packages/indexeddb playwright install $browsers"
        return 1
    fi
}

# Discover integration test files
discover_integration_tests() {
    find "$PROJECT_ROOT/packages" -name "integration.test.ts" -type f | while read -r test_file; do
        # Extract package name from path: packages/package-name/src/test/integration.test.ts
        package_path=$(echo "$test_file" | sed -n 's|.*packages/\([^/]*\)/.*|\1|p')
        echo "$package_path|$test_file"
    done
}

# List available integration tests
list_tests() {
    log_info "Available integration tests:"
    echo ""
    discover_integration_tests | while IFS='|' read -r package test_file; do
        echo "  - $package"
        echo "    Path: $test_file"
    done
}

mint_container_name() {
    echo "cdk-mint-${RUN_ID}-$1"
}

needs_second_mint() {
    local package_name=$1
    local candidate

    for candidate in "${SECOND_MINT_PACKAGES[@]}"; do
        if [ "$candidate" = "$package_name" ]; then
            return 0
        fi
    done
    return 1
}

# Asks the OS for a free host port. Another process can still claim it before Docker binds it, so
# start_mint_container retries with a new port.
find_free_port() {
    bun -e 'const server = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } }); console.log(server.port); server.stop(true);'
}

run_mint_container() {
    local package_name=$1
    local port=$2
    local custom_unit="${3:-}"
    local mnemonic="${4:-$MINT_MNEMONIC}"
    local container_name
    container_name=$(mint_container_name "$package_name")

    if [ -n "$custom_unit" ]; then
        local config_file="${TMPDIR:-/tmp}/coco-integration-${container_name}.toml"
        write_custom_unit_mint_config "$port" "$custom_unit" "$config_file" "$mnemonic"
        MINT_CONFIG_FILES+=("$config_file")

        local price_host_args=()
        if [[ "$custom_unit" == usd && ( "$package_name" == core || "$package_name" == core-b ) ]]; then
            # Refuse CDK's price lookup locally so the fake wallet uses its built-in USD rate.
            price_host_args+=(--add-host=mempool.space:127.0.0.1)
        fi
        docker run -d "${PLATFORM_FLAG[@]}" "${price_host_args[@]}" \
            -p "${port}:3338" \
            --name "$container_name" \
            -v "${config_file}:/config/config.toml:ro" \
            "$MINTD_IMAGE" \
            sh -c "cdk-mintd -c /config/config.toml"
    else
        # Start new container
        docker run -d "${PLATFORM_FLAG[@]}" \
            -p "${port}:3338" \
            --name "$container_name" \
            -e CDK_MINTD_DATABASE=sqlite \
            -e CDK_MINTD_LN_BACKEND=fakewallet \
            -e CDK_MINTD_INPUT_FEE_PPK=100 \
            -e CDK_MINTD_LISTEN_HOST=0.0.0.0 \
            -e CDK_MINTD_LISTEN_PORT=3338 \
            -e CDK_MINTD_FAKE_WALLET_MIN_DELAY=0 \
            -e CDK_MINTD_FAKE_WALLET_MAX_DELAY=0 \
            -e CDK_MINTD_MNEMONIC="$mnemonic" \
            "$MINTD_IMAGE"
    fi
}

# Start a mint container for a specific package and set STARTED_MINT_URL.
# A package's second mint is started under the name "<package>-b".
start_mint_container() {
    local package_name=$1
    local custom_unit="${2:-}"
    local mnemonic="${3:-$MINT_MNEMONIC}"
    local port=""
    local attempt

    if [ -n "$custom_unit" ]; then
        log_info "Mint will support custom unit: $custom_unit"
    fi

    for ((attempt = 1; attempt <= MINT_START_ATTEMPTS; attempt++)); do
        port=$(find_free_port)
        log_info "Starting mint container for $package_name on port $port..."
        if run_mint_container "$package_name" "$port" "$custom_unit" "$mnemonic"; then
            break
        fi

        # A failed bind leaves the created container behind, holding the name.
        docker rm -f "$(mint_container_name "$package_name")" >/dev/null 2>&1 || true
        if [ "$attempt" -eq "$MINT_START_ATTEMPTS" ]; then
            log_error "Failed to start mint container after $MINT_START_ATTEMPTS attempts"
            return 1
        fi
        log_warn "Mint container failed to start on port $port, retrying with a new port..."
    done

    local mint_url="http://localhost:${port}"

    # Wait for mint to be ready
    log_info "Waiting for mint to be ready..."
    MAX_ATTEMPTS=150
    ATTEMPT=0

    while [ $ATTEMPT -lt $MAX_ATTEMPTS ]; do
        if curl -f -s "${mint_url}/v1/info" > /dev/null 2>&1; then
            log_info "Mint is ready!"
            STARTED_MINT_URL="$mint_url"
            return 0
        fi

        ATTEMPT=$((ATTEMPT + 1))
        if [ $ATTEMPT -eq $MAX_ATTEMPTS ]; then
            log_error "Mint failed to start after $MAX_ATTEMPTS attempts"
            log_info "Container logs:"
            docker logs "$container_name"
            return 1
        fi

        sleep 0.2
    done
}

# Stop and remove a mint container
stop_mint_container() {
    local package_name=$1
    local container_name
    container_name=$(mint_container_name "$package_name")

    log_info "Stopping mint container for $package_name..."
    # The container holds only throwaway state and mintd ignores SIGTERM, so `docker stop` would wait
    # out its 10 second grace period before killing it.
    docker rm -f "$container_name" >/dev/null 2>&1 || true
}

start_postgres_container() {
    local address attempt
    POSTGRES_CONTAINER="coco-postgres-${RUN_ID}"
    log_info "Starting temporary PostgreSQL container..."
    # Let Docker allocate the host port atomically and bind only on loopback.
    docker run -d --name "$POSTGRES_CONTAINER" -p 127.0.0.1::5432 \
        --tmpfs /var/lib/postgresql/data \
        -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=coco_test \
        postgres:17-alpine || return 1
    address=$(docker port "$POSTGRES_CONTAINER" 5432/tcp) || return 1

    # The temporary server during initdb only listens on a Unix socket.
    for ((attempt = 0; attempt < 150; attempt++)); do
        if docker exec "$POSTGRES_CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d coco_test >/dev/null; then
            export POSTGRES_URL="postgres://postgres:postgres@${address}/coco_test"
            return 0
        fi
        sleep 0.2
    done
    log_error "PostgreSQL failed to start"
    docker logs "$POSTGRES_CONTAINER"
    return 1
}

# Run a specific integration test
run_test() {
    local package_name=$1
    local test_pattern="${2:-}"
    local log_level="${3:-}"
    local custom_unit="${4:-}"
    local test_file

    # Find the test file for this package
    test_file=$(discover_integration_tests | grep "^${package_name}|" | cut -d'|' -f2)

    if [ -z "$test_file" ]; then
        log_error "No integration test found for package: $package_name"
        echo ""
        list_tests
        return 1
    fi

    if [ ! -f "$test_file" ]; then
        log_error "Test file not found: $test_file"
        return 1
    fi

    if [ "$package_name" = "postgres" ] && [ -z "${POSTGRES_URL:-}" ]; then
        local POSTGRES_URL
        start_postgres_container || return 1
    fi

    # Start mint container for this test
    if ! start_mint_container "$package_name" "$custom_unit"; then
        return 1
    fi
    local mint_url="$STARTED_MINT_URL"
    local second_mint_url=""

    if needs_second_mint "$package_name"; then
        if ! start_mint_container "${package_name}-b" "$custom_unit" "$SECOND_MINT_MNEMONIC"; then
            stop_mint_container "$package_name"
            return 1
        fi
        second_mint_url="$STARTED_MINT_URL"
    fi

    # Package roots are always under packages/<name>, even when the test file
    # lives outside src/test (for example packages/core/test/integration).
    local package_dir="$PROJECT_ROOT/packages/$package_name"
    local coverage_dir="$package_dir/coverage/integration"
    local package_coverage_enabled="false"

    if coverage_enabled_for_package "$package_name"; then
        package_coverage_enabled="true"
    elif [ "$ENABLE_COVERAGE" = "true" ]; then
        log_warn "Coverage is only supported for core integration tests; running $package_name without coverage"
    fi

    log_test "Running integration tests for: $package_name"
    if [ -n "$test_pattern" ]; then
        log_test "Filtering tests matching: $test_pattern"
    fi
    if [ -n "$log_level" ]; then
        log_test "Log level: $log_level"
    fi
    if [ -n "$custom_unit" ]; then
        log_test "Custom unit: $custom_unit"
    fi
    if [ "$package_coverage_enabled" = "true" ]; then
        rm -rf "$coverage_dir"
        log_test "Coverage output: $coverage_dir/lcov.info"
    fi
    cd "$package_dir"

    # Run the test
    local test_result=0

    # Check if this is a browser test package
    if is_browser_test_package "$package_dir"; then
        log_test "Using browser test runner (Vitest + Playwright)"

        # Set environment variables for Vitest (uses VITE_ prefix)
        export VITE_MINT_URL="$mint_url"
        if [ -n "$log_level" ]; then
            export VITE_TEST_LOG_LEVEL="$log_level"
        else
            unset VITE_TEST_LOG_LEVEL
        fi
        if [ -n "$custom_unit" ]; then
            export VITE_CUSTOM_UNIT="$custom_unit"
        else
            unset VITE_CUSTOM_UNIT
        fi

        if [ -n "$test_pattern" ]; then
            bun run test:browser -- --testNamePattern="$test_pattern" || test_result=$?
        else
            bun run test:browser || test_result=$?
        fi

        unset VITE_MINT_URL
        unset VITE_TEST_LOG_LEVEL
        unset VITE_CUSTOM_UNIT
    else
        # Standard test command for non-browser packages (uses vitest or bun:test)
        export MINT_URL="$mint_url"
        if [ -n "$second_mint_url" ]; then
            export MINT_URL_2="$second_mint_url"
        else
            unset MINT_URL_2
        fi
        if [ -n "$log_level" ]; then
            export TEST_LOG_LEVEL="$log_level"
        else
            unset TEST_LOG_LEVEL
        fi
        if [ -n "$custom_unit" ]; then
            export CUSTOM_UNIT="$custom_unit"
        else
            unset CUSTOM_UNIT
        fi

        # Core's `test` script rebuilds core and adapter-tests, which this script has just built.
        local test_command=(bun run test --)
        if [ "$package_name" = "core" ] || [ "$package_name" = "postgres" ]; then
            test_command=(bun test)
        fi

        local bun_args=()
        if [ "$package_coverage_enabled" = "true" ]; then
            bun_args+=(
                --coverage
                --coverage-reporter=lcov
                "--coverage-dir=$coverage_dir"
            )
        fi

        if [ -n "$test_pattern" ]; then
            "${test_command[@]}" "${bun_args[@]}" -t "$test_pattern" "$test_file" || test_result=$?
        else
            "${test_command[@]}" "${bun_args[@]}" "$test_file" || test_result=$?
        fi

        unset MINT_URL
        unset MINT_URL_2
        unset TEST_LOG_LEVEL
        unset CUSTOM_UNIT
    fi

    if [ "$package_coverage_enabled" = "true" ] && [ -f "$coverage_dir/lcov.info" ]; then
        log_info "Coverage report generated: $coverage_dir/lcov.info"
    fi

    # Stop the mint containers
    stop_mint_container "$package_name"
    if [ -n "$second_mint_url" ]; then
        stop_mint_container "${package_name}-b"
    fi

    return $test_result
}

# Run all integration tests
run_all_tests() {
    local test_pattern="${1:-}"
    local log_level="${2:-}"
    local custom_unit="${3:-}"
    local tests
    tests=$(discover_integration_tests)

    if [ -z "$tests" ]; then
        log_error "No integration tests found"
        exit 1
    fi

    local failed=0
    local total=0
    local temp_file

    # Create temp file to store results (avoids subshell variable issues)
    temp_file=$(mktemp)
    echo "$tests" > "$temp_file"

    while IFS='|' read -r package test_file; do
        [ -z "$package" ] && continue
        total=$((total + 1))
        log_test "Running integration tests for: $package"
        if [ -n "$test_pattern" ]; then
            log_test "Filtering tests matching: $test_pattern"
        fi
        if [ -n "$log_level" ]; then
            log_test "Log level: $log_level"
        fi
        if run_test "$package" "$test_pattern" "$log_level" "$custom_unit"; then
            log_info "✓ $package tests passed"
        else
            log_error "✗ $package tests failed"
            failed=$((failed + 1))
        fi
        echo ""
    done < "$temp_file"

    rm -f "$temp_file"

    if [ $failed -eq 0 ]; then
        log_info "All tests completed successfully!"
        return 0
    else
        log_error "$failed out of $total test suites failed"
        return 1
    fi
}

# Stop only this run's containers
cleanup() {
    log_info "Cleaning up test containers..."
    cd "$PROJECT_ROOT"
    local containers
    containers=$(docker ps -a --filter "name=cdk-mint-${RUN_ID}-" --format "{{.Names}}" 2>/dev/null || true)
    if [ -n "$containers" ]; then
        echo "$containers" | while read -r container; do
            [ -n "$container" ] && docker rm -f "$container" >/dev/null 2>&1 || true
        done
    fi
    if [ -n "$POSTGRES_CONTAINER" ]; then
        docker rm -f "$POSTGRES_CONTAINER" >/dev/null 2>&1 || true
    fi
    for config_file in "${MINT_CONFIG_FILES[@]}"; do
        rm -f "$config_file"
    done
}

# Set trap to cleanup on exit
trap cleanup EXIT

# Check if docker and curl are available
if ! command -v docker &> /dev/null; then
    log_error "Docker is not installed or not in PATH"
    exit 1
fi

if ! command -v curl &> /dev/null; then
    log_error "curl is not installed or not in PATH"
    exit 1
fi

# Parse command line arguments
COMMAND="all"
TEST_PATTERN=""
LOG_LEVEL=""
ENABLE_COVERAGE="false"
CUSTOM_UNIT_VALUE="${CUSTOM_UNIT:-}"

# Parse flags and positional arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        -t|--test-name-pattern)
            TEST_PATTERN="$2"
            shift 2
            ;;
        -t=*|--test-name-pattern=*)
            TEST_PATTERN="${1#*=}"
            shift
            ;;
        -l|--log-level)
            LOG_LEVEL="$2"
            shift 2
            ;;
        -l=*|--log-level=*)
            LOG_LEVEL="${1#*=}"
            shift
            ;;
        --coverage)
            ENABLE_COVERAGE="true"
            shift
            ;;
        --custom-unit)
            CUSTOM_UNIT_VALUE="$2"
            shift 2
            ;;
        --custom-unit=*)
            CUSTOM_UNIT_VALUE="${1#*=}"
            shift
            ;;
        list|--list)
            list_tests
            exit 0
            ;;
        help|--help|-h)
            echo "Usage: $0 [package-name|all|list] [-t PATTERN] [-l LEVEL] [--coverage] [--custom-unit UNIT]"
            echo ""
            echo "Options:"
            echo "  package-name              Run integration tests for a specific package (e.g., expo-sqlite, sqlite3)"
            echo "  all                       Run all integration tests (default)"
            echo "  list                      List available integration tests"
            echo "  -t, --test-name-pattern   Filter tests by name pattern (e.g., 'should create a melt quote')"
            echo "  -l, --log-level           Set log level: error, warn, info, debug (default: no logging)"
            echo "  --coverage                Generate lcov.info under packages/core/coverage/integration"
            echo "  --custom-unit UNIT        Start mintd with sat plus UNIT and run the suite using UNIT"
            echo "  help                      Show this help message"
            echo ""
            echo "Examples:"
            echo "  $0                                    # Run all tests"
            echo "  $0 expo-sqlite                        # Run all expo-sqlite tests"
            echo "  $0 expo-sqlite -t 'melt quote'        # Run expo-sqlite tests matching 'melt quote'"
            echo "  $0 core --coverage                    # Run core tests and emit coverage"
            echo "  $0 core --custom-unit usd"
            echo "  $0 all -t 'should create'            # Run all tests matching 'should create'"
            echo "  $0 expo-sqlite -l debug               # Run expo-sqlite tests with debug logging"
            echo "  $0 all -l info -t 'melt'             # Run all 'melt' tests with info logging"
            echo ""
            exit 0
            ;;
        all)
            COMMAND="all"
            shift
            ;;
        *)
            # Treat as package name
            COMMAND="$1"
            shift
            ;;
    esac
done

# Validate log level if provided
if [ -n "$LOG_LEVEL" ]; then
    case "$LOG_LEVEL" in
        error|warn|info|debug)
            ;;
        *)
            log_error "Invalid log level: $LOG_LEVEL"
            log_error "Valid levels are: error, warn, info, debug"
            exit 1
            ;;
    esac
fi

if [ -n "$CUSTOM_UNIT_VALUE" ]; then
    if ! CUSTOM_UNIT_VALUE=$(normalize_custom_unit "$CUSTOM_UNIT_VALUE"); then
        exit 1
    fi
fi

log_info "Building packages..."
cd "$PROJECT_ROOT/packages/core"
bun run build

cd "$PROJECT_ROOT/packages/adapter-tests"
bun run build

# Build storage adapters
if [ "$COMMAND" != "postgres" ]; then
    cd "$PROJECT_ROOT/packages/sqlite-bun"
    bun run build
fi
if [ "$COMMAND" = "postgres" ] || [ "$COMMAND" = "all" ]; then
    cd "$PROJECT_ROOT/packages/postgres"
    bun run build
fi

# Check if any browser tests will be run
uses_browser_tests() {
    if [ "$COMMAND" = "all" ]; then
        # Check all packages for browser tests
        while IFS='|' read -r package test_file; do
            [ -z "$package" ] && continue
            local pkg_dir=$(dirname "$test_file" | sed 's|/src/test||')
            if is_browser_test_package "$pkg_dir"; then
                echo "true"
                return
            fi
        done < <(discover_integration_tests)
    else
        # Check specific package
        local test_file_path
        test_file_path=$(discover_integration_tests | grep "^${COMMAND}|" | cut -d'|' -f2)
        if [ -n "$test_file_path" ]; then
            local pkg_dir=$(dirname "$test_file_path" | sed 's|/src/test||')
            if is_browser_test_package "$pkg_dir"; then
                echo "true"
                return
            fi
        fi
    fi
    echo "false"
}

if [ "$(uses_browser_tests)" = "true" ]; then
    if ! check_playwright_browsers; then
        exit 1
    fi
fi

# Run tests based on command
if [ "$COMMAND" = "all" ]; then
    if ! run_all_tests "$TEST_PATTERN" "$LOG_LEVEL" "$CUSTOM_UNIT_VALUE"; then
        exit 1
    fi
else
    if ! run_test "$COMMAND" "$TEST_PATTERN" "$LOG_LEVEL" "$CUSTOM_UNIT_VALUE"; then
        exit 1
    fi
fi

log_info "All tests completed successfully!"
