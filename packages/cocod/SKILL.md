---
name: cocod
description: A Cashu ecash wallet CLI for Bitcoin and Lightning payments. Use when managing Cashu tokens, sending/receiving payments via Lightning (bolt11) or ecash, handling HTTP 402 X-Cashu payment requests, or viewing wallet history.
compatibility: Requires the cocod CLI, a private package in this repository that runs from workspace source (packages/cocod). Supports Cashu ecash protocol, Lightning Network payments, and NUT-24 HTTP 402 X-Cashu flows.
metadata:
  project: cocod
  type: cashu-wallet
  skill_version: 0.0.17
  requires_cocod_version: 0.0.17
  networks:
    - cashu
    - bitcoin
    - lightning
---

# Cocod - Cashu Wallet CLI

Cocod is a Cashu wallet for managing ecash tokens and making Bitcoin/Lightning payments. It uses the Cashu protocol for privacy-preserving ecash transactions.

If a web/API request returns HTTP `402 Payment Required` with an `X-Cashu` header, use this skill to parse and settle the request with cocod.

## Agent Safety Policy (Required)

When acting as an AGENT with this skill:

- Always ask for explicit user permission before running any command/flow that can spend wallet funds, unless the user has already clearly instructed you to execute that spend action.
- Prefer preview/inspection commands before execution whenever available. For example, run `cocod x-cashu parse <request>` to inspect costs and requirements before `cocod x-cashu handle <request>`.
- Treat `~/.cocod` as sensitive. Never log, print, or expose its contents (including config, mnemonic material, wallet state, sockets, and pid files) unless the user explicitly requests a specific safe subset.
- Always surface issues and errors encountered while using the CLI or this skill. Do not hide failures behind partial success messaging.
- Do not manually work around CLI issues, missing behavior, or unexpected command failures without explicit user permission.

## What is Cashu?

Cashu is a Chaumian ecash protocol that lets you hold and transfer Bitcoin-backed tokens privately. It enables unlinkable transactions using blind signatures.

## Installation

The package is private and runs from workspace source. From the repo root:

```bash
bun install
bun run build            # cocod resolves @cashu/coco-* through their dist/ exports
cd packages/cocod && bun link   # provides a global `cocod` command
```

Alternatively, install the last standalone release from npm:

```bash
bun install -g cocod
```

## Version Compatibility

This skill is version-pinned to an exact `cocod` version.

- `metadata.skill_version` must match the version in `packages/cocod/package.json`.
- `metadata.requires_cocod_version` is pinned to that exact same version.

Check your installed CLI version:

```bash
cocod --version
```

If the version does not match the pinned values in this file, update `cocod` before using this skill — rebuild and relink if installed from the workspace, or update the npm install.

## Quick Start

```bash
# Initialize a Wallet and record the host-generated Wallet Recovery Material
cocod wallet initialize

# Check balance
cocod balance
```

## Commands

### Core Wallet

```bash
# Show Cocod Process, Wallet Seed Access, and Coco Session status
cocod status

# Initialize a Wallet with host-generated Wallet Recovery Material
cocod wallet initialize [--passphrase <passphrase>]

# Retrieve Wallet Recovery Material again if the initialization response was lost
cocod wallet recovery-material [--passphrase <passphrase>]

# Start or stop the Coco Session without changing the Wallet
cocod session start [--passphrase <passphrase>]
cocod session stop

# Get wallet balance
cocod balance

# Check Cocod Process reachability
cocod health
```

### Receiving Payments

```bash
# Receive Cashu token
cocod receive cashu <token>

# Create Lightning invoice to receive
cocod receive bolt11 <amount> [--mint-url <url>]
```

### Sending Payments

AGENT rule: commands in this section spend wallet funds. Ask for permission first unless the user already explicitly requested the spend action.

```bash
# Create Cashu token to send to someone
cocod send cashu <amount> [--mint-url <url>]

# Pay a Lightning invoice
cocod send bolt11 <invoice> [--mint-url <url>]
```

### HTTP 402 Web Payments (NUT-24)

Use these commands when a server responds with HTTP `402` and an `X-Cashu` payment request.

AGENT rule: `cocod x-cashu handle <request>` can spend funds. Prefer `cocod x-cashu parse <request>` first to preview amount/requirements, then ask permission before handling unless already instructed.

Compatibility: cocod accepts `creqA` and `creqB` requests. Coco enforces NUT-10 spending
conditions: P2PK-locked requests are paid with locked outputs, and unsupported or malformed
conditions are rejected before any proofs move. `x-cashu handle` uses a fixed request amount and
its declared unit; amountless requests can be inspected but cannot be paid by this CLI command.

```bash
# Parse an encoded X-Cashu request from a 402 response header
cocod x-cashu parse <request>

# Settle the request and get an X-Cashu payment header value
cocod x-cashu handle <request>
```

Typical flow:

1. Read `X-Cashu` from the `402` response.
2. Run `cocod x-cashu parse <request>` to inspect amount and mint requirements.
3. Run `cocod x-cashu handle <request>` to generate payment token header value.
4. Retry the original web request with returned `X-Cashu: cashuB...` header.

### Mints

```bash
# Register and trust a Mint
cocod mints add <url>

# List trusted Mints
cocod mints list

# Get mint information
cocod mints info <url>
```

### Lightning Address (NPC)

Lightning Addresses are email-style identifiers (like `name@npubx.cash`) that let others pay you over Lightning. If you have not purchased a username, NPC provides a free address from your Nostr npub; purchasing a username gives you a human-readable handle. Buying a username is a two-step flow so you can review the required sats before confirming payment.

AGENT rule: `cocod npc username <name> --confirm` is a spend action. Ask permission before running `--confirm` unless already instructed.

```bash
# Get your NPC Lightning Address
cocod npc address

# Reserve/buy an NPC username (two-step)
cocod npc username <name>
cocod npc username <name> --confirm
```

### Recovering a Failed Payment

If the prepare response was lost, use `cocod operations prepared <type>` to find candidates by Mint, amount, unit and time. Check the ID before cancelling.

When `send`, `receive`, or `x-cashu handle` fails after preparing an Operation, the error reports the Operation's ID and state. A failed payment may still have reached the Mint, so inspect the Operation before retrying or cancelling.

AGENT rule: surface the reported state to the user and ask permission before cancelling, unless already instructed. Do not rerun a failed payment command while its Operation is `executing` or `pending`.

If the state could not be read, keep the Operation ID and inspect it when the connection returns before deciding what to do next. The CLI never retries execution automatically.

```bash
# List prepared work (melt, send, or receive)
cocod operations prepared <type> --limit 20

# Show an Operation (mint, melt, send, or receive)
cocod operations show <type> <id>

# Cancel a prepared Operation and release its reservations (type: melt, send, or receive)
cocod operations cancel <type> <id>

# Private administrative output. The result can contain a bearer token or receipt.
cocod operations result <send|melt> <id>
```

### History

History watch refetches the newest page after reconnecting and refetches entries named by events, suppressing unchanged documents for 256 recent IDs. Older entries may print again. Use paginated history for entries beyond the `--limit` reconnect page.

```bash
# View wallet history
cocod history

# With pagination
cocod history --offset 0 --limit 20

# Watch for real-time updates; reconnects until a non-retryable failure such as a stopped Coco Session
cocod history --watch

# Limit with watch
cocod history --limit 50 --watch
```

### Daemon Control

```bash
# Start the background daemon (started automatically when not running when required)
cocod daemon

# Stop the Cocod Process (distinct from stopping only the Coco Session)
cocod stop
```

## Examples

**Initialize with protected Wallet Seed Access:**

```bash
cocod wallet initialize --passphrase "my-secret"
```

**Receive via Lightning:**

```bash
cocod receive bolt11 5000
# Returns: lnbc50u1... (share this invoice to receive)
```

**Pay a Lightning invoice:**

```bash
cocod send bolt11 lnbc100u1p3w7j3...
```

**Send Cashu to a friend:**

```bash
cocod send cashu 1000
# Returns: cashuAeyJ0b2tlbiI6...
# Friend receives with: cocod receive cashu cashuAeyJ0b2tlbiI6...
```

**Check status and balance:**

```bash
cocod status
cocod balance
```

**View recent history:**

```bash
cocod history --limit 10
```

## Concepts

- **Cashu**: Privacy-preserving ecash protocol using blind signatures
- **Mint**: Server that issues and redeems Cashu tokens
- **Token**: Transferable Cashu string representing satoshi value
- **Bolt11**: Lightning Network invoice format
- **NPC**: Lightning Address service for receiving payments
- **Mnemonic**: Seed phrase for wallet recovery
