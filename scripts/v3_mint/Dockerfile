# syntax=docker/dockerfile:1
FROM rust:1.100.1-slim-trixie@sha256:bdf548b9314415469f081d13981d641e7720fb716ca288af2006993cdf8fd819 AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git pkg-config protobuf-compiler libssl-dev cmake \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/cdk
ARG CDK_REV
RUN git init -q && git remote add origin https://github.com/cashubtc/cdk.git \
    && git fetch --depth 1 origin "$CDK_REV" && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$CDK_REV"

# Use CDK's pinned Rust version without installing its mobile and cross-compilation targets.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/usr/src/cdk/target \
    cargo +1.100.1 build --release --locked --no-default-features \
        -p cdk-mintd --bin cdk-mintd --features fakewallet,sqlite,management-rpc \
        -p cdk-mint-rpc --bin cdk-mint-cli \
    && install -s target/release/cdk-mintd target/release/cdk-mint-cli /usr/local/bin/

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/bin/cdk-mint* /usr/local/bin/
ARG CDK_REV
LABEL org.opencontainers.image.revision="${CDK_REV}" cashu.cdk.rev="${CDK_REV}"
RUN echo "$CDK_REV" > /etc/coco-v3-mint-rev
CMD ["sh", "-ec", "cdk-mintd config init --new-mint --file /tmp/mintd.toml && exec cdk-mintd"]
