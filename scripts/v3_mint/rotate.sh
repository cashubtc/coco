#!/usr/bin/env bash
# The management port stays inside the mint's network namespace.
set -euo pipefail

unit=${CUSTOM_UNIT:-sat}
fee=0
if [[ "$unit" == sat ]]; then fee=100; fi

exec docker exec "${MINT_CONTAINER:?Missing mint container}" \
    cdk-mint-cli --addr http://127.0.0.1:8086 rotate-next-keyset \
    --unit "$unit" --keyset-version "${1:-v3}" --input-fee-ppk "$fee"
