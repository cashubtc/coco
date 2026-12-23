#!/usr/bin/env bash
# Shared by the wallet and Keycloak integration runners.
V3_MINT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Docker can lose a race after the OS releases this port. The wallet runner retries failed binds.
find_free_port() {
    bun -e 'const server = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } }); console.log(server.port); server.stop(true);'
}

prepare_v3_image() {
    V3_PLATFORM="linux/$(docker version --format '{{.Server.Arch}}')"
    if [[ -z "${CDK_V3_IMAGE:-}" ]]; then
        "$V3_MINT_DIR/build.sh" || return 1
        CDK_V3_IMAGE=$("$V3_MINT_DIR/build.sh" --print-image)
    else
        if ! docker image inspect "$CDK_V3_IMAGE" >/dev/null 2>&1; then
            docker pull --platform "$V3_PLATFORM" "$CDK_V3_IMAGE" || return 1
        fi
        echo "Using $CDK_V3_IMAGE ($V3_PLATFORM)"
    fi
    local actual
    actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$CDK_V3_IMAGE") || return 1
    if [[ "$actual" != "$V3_PLATFORM" ]]; then
        echo "Expected native $V3_PLATFORM image, got $actual for $CDK_V3_IMAGE" >&2
        return 1
    fi
    export CDK_V3_IMAGE V3_PLATFORM
}

write_v3_mint_config() {
    local port=$1 unit=$2 version=$3
    local fee=100 units='"sat"'
    if [[ "$unit" != sat ]]; then
        fee=0
        units+=", \"$unit\""
    fi

    cat <<EOF_CONFIG
[info]
url = "http://localhost:$port/"
listen_host = "0.0.0.0"
listen_port = 3338
mnemonic = "env:CDK_MINTD_MNEMONIC"
input_fee_ppk = $fee
keyset_version = "$version"

[database]
engine = "sqlite"

[mint_management_rpc]
enabled = true
address = "127.0.0.1"
port = 8086
allow_insecure = true

[fake_wallet]
supported_units = [$units]
fee_percent = 0.0
reserve_fee_min = 0
custom_payment_methods = []
min_delay_time = 0
max_delay_time = 0
fixed_exchange_rates = true

[[payment_backend]]
backend = "fakewallet"
unit = "sat"
EOF_CONFIG

    if [[ "$unit" == sat ]]; then
        cat <<'EOF_ONCHAIN'

[onchain]
onchain_backend = "fakewallet"
min_mint = 1
max_mint = 1000000
min_melt = 1
max_melt = 1000000
EOF_ONCHAIN
    else
        cat <<EOF_UNIT

[[payment_backend]]
backend = "fakewallet"
unit = "$unit"
EOF_UNIT
    fi
}

mint_diagnostics() {
    local container=$1 url=$2 config=${3:-}
    local destination=/dev/null path
    local paths=(info keysets)
    if [[ -n "${V3_AUTH_CONFIG:-}" ]]; then paths+=(auth/blind/keysets); fi
    if [[ -n "${RUNNER_TEMP:-}" && "$MINT_PROFILE" != legacy ]]; then
        mkdir -p "$RUNNER_TEMP/v3-ci-diagnostics"
        destination="$RUNNER_TEMP/v3-ci-diagnostics/$container.log"
    fi
    {
        echo "Container $container, profile $MINT_PROFILE, unit ${CUSTOM_UNIT_VALUE:-sat}"
        docker inspect --format '{{.Config.Image}} {{.Image}} {{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$container"
        if [[ "$MINT_PROFILE" != legacy ]]; then
            docker image inspect --format '{{json .RepoDigests}}' "$CDK_V3_IMAGE"
            docker exec "$container" cdk-mintd --version
            docker exec "$container" cat /etc/coco-v3-mint-rev
            # Only v3 configs use an environment reference. Legacy TOML contains the mnemonic.
            if [[ -f "$config" ]]; then cat "$config"; fi
            for path in "${paths[@]}"; do
                echo "GET /v1/$path"
                curl -fsS --max-time 3 "$url/v1/$path"
                echo
            done
        fi
        docker logs --tail 200 "$container"
    } 2>&1 | tee "$destination" >&2
}
