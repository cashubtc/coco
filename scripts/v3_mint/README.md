# CDK v3 integration mint

Run `bun install --frozen-lockfile` and start Docker with Compose and BuildKit available. From
the repository root, `./scripts/v3_mint/check.sh` runs the entire Stage 0 check. It builds the
image locally if needed, verifies its embedded source revision and requires the legacy-only
image to fail v3 readiness. The probe uses `@cashu/cashu-ts@5.0.0-rc.15` directly. It does not
load Coco, open its `02` admission gates or run wallet suites.

Use only disposable test mints. The fixture mnemonics and Keycloak password are public test
values. FakeWallet settles quotes without payment.

## Run one profile

```bash
bun run v3:mint:build
bun run test:integration core --mint-profile v3 --fixture-only
bun run test:integration core --mint-profile v3 --custom-unit usd --fixture-only
bun run test:integration core --mint-profile mixed --fixture-only
./scripts/auth_mint/test-auth-integration.sh --mint-profile v3 --fixture-only
```

Both runners accept `--mint-profile legacy|v3|mixed` (`MINT_PROFILE`) and `--v3-image IMAGE`
(`CDK_V3_IMAGE`). The default legacy runs retain `cashubtc/mintd:0.17.0-rc.0` and
`cashubtc/mintd:0.15.2-test-static-4` for auth. Omitting `--fixture-only` runs the selected
Coco suite after startup. Full v3 wallet support is a separate activation step.

- **v3** uses SQLite and FakeWallet. The sat fixture charges 100 ppk and enables BOLT11,
  BOLT12 and onchain. The custom-unit fixture adds the selected unit alongside sat at 0 ppk
  and uses fixed exchange rates. Core gets two independently seeded mints.
- **mixed** starts the primary on v2 (`01`), mints a proof and rotates the target unit live to
  v3 (`02`). CDK permits one active keyset per unit. The probe checks the old ID became
  inactive and spends both versions together. Before a Coco suite the runner rotates the
  primary back to v2 for funding. Run `"$MINT_ROTATE_CMD"` in the suite's environment to
  rotate it to v3 again. Core's second mint stays on v3. Management RPC listens only on
  container loopback and the helper uses `docker exec`.
- **v3 auth** uses the existing Keycloak 25.0.0 realm and endpoint policy. CDK serves auth
  keysets separately at `/v1/auth/blind/keysets`. The probe tries a blind auth token (BAT)
  first with a changed query, then with a changed body. Both changes must fail with
  `31002` and the original must succeed. In mixed mode the runner also rotates the auth keyset.
  CDK advertises the quote GET path without its ID or a wildcard. The probe asks the SDK to
  sign the full GET path explicitly because rc.15 matches that advertisement literally.

## Exercise Coco authentication

Run the auth suite without `--fixture-only` to test Coco after the probe. The legacy runner
uses the local realm directly and has no v3 readiness probe.

```bash
./scripts/auth_mint/test-auth-integration.sh --mint-profile legacy
./scripts/auth_mint/test-auth-integration.sh --mint-profile v3
./scripts/auth_mint/test-auth-integration.sh --mint-profile mixed
```

The in-memory tests log in through `manager.auth`, close and reopen the Coco Session, and
exercise `manager.quotes.mint.refresh`. For CDK's bare GET advertisement Coco requests a BAT
for the full quote path. Legacy and mixed runs also create and claim a BOLT11 quote through
Coco on admitted monetary keysets. The mixed run uses v3 BATs with `01` sat outputs and
separately rotates the auth keyset with tokens still in the pool. The v3-only run checks that
public creation fails before a quote is requested. It imports a locked cashu-ts fixture quote
for the authenticated GET. Public monetary `02` admission stays closed.

The persistent test uses Bun SQLite, the public auth provider and Coco's HTTP transport.
The test attaches the provider's BAT manually for a POST to `/v1/restore` with a fresh
blinded output. This verifies provider interoperability only. The production `wallet.restore`
flow is outside this test because cashu-ts rc.15 `Mint.restore` bypasses SDK authentication.
A local proxy mounts CDK under a path prefix and drops one successful reply. The test checks the
pool at transmission, closes the database, retries with a fresh BAT and drains the pool to
exercise automatic refill. For v3 BATs, changing only the signed method, path, query encoding
or body whitespace must produce `31002`. The standalone probe verifies v3 monetary issuance
and Swap.

To probe a running disposable mint or check the legacy negative control, run

```bash
bun scripts/v3_mint/verify-v3-mint.ts --mint-url http://localhost:3338 --unit sat --mode v3-only
bun run test:integration core --mint-profile legacy --fixture-only  # expected exit 1
```

On an already rotated mint, `--mode mixed` checks for a retired `01` keyset and spends fresh
`02` proofs. Use the mixed runner above to fund before rotation and spend both versions in
one swap. For `--mode v3-auth`, supply the runner's `AUTH_TEST_*` environment.

Every run checks the target keyset, its 96-byte G2 keys, locked issuance, BLS pairings and a
signed swap. The v3-only mint must reject an unlocked quote with `20009`. Unsigned and
incorrectly signed swaps must each return `20008` and leave the inputs `UNSPENT`. A final
signed spend must change their state to `SPENT`.

## Image provenance and CI

[build.sh](build.sh) pins [CDK `fcfa980547f43ecb1cc5a84b694871f4c4e717ad`](https://github.com/cashubtc/cdk/commit/fcfa980547f43ecb1cc5a84b694871f4c4e717ad).
That revision includes BLS issuance, mint witness verification (#3061) and request-bound blind
auth (#2951). The build uses CDK's Rust 1.100.1 toolchain, locked dependencies and
`--no-default-features --features fakewallet,sqlite,management-rpc` to build `cdk-mintd`
and `cdk-mint-cli` for the Docker host's native architecture. After changing the Dockerfile,
run `./scripts/v3_mint/build.sh --rebuild`. The image imports a read-only TOML file with
`cdk-mintd config init --new-mint --file /tmp/mintd.toml` before starting the daemon.

The [image workflow](../../.github/workflows/build-v3-mint-image.yml) tests the local Linux
amd64 image before publishing from master. Once the GHCR package is publicly readable, set
the repository variable `CDK_V3_IMAGE` to the complete `ghcr.io/<owner>/coco-cdk-v3:<sha12>@sha256:<digest>`
printed in the workflow summary. The [fixture check](../../.github/workflows/v3-mint-fixture-check.yml)
builds from source before the first publication and on PRs changing the image build. Otherwise
it pulls the immutable reference and fails if the image is unavailable or has the wrong CDK
revision. Local arm64 builds use the same source pin without amd64 emulation.
