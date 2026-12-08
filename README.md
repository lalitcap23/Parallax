# Parallax

Perps and protection infrastructure for Stellar. Any Stellar wallet can offer one-tap
**Trade** (long/short BTC, ETH, XLM) and **Shield** (protect an XLM holding without
selling it). Orders execute on Hyperliquid; funds start and end as native USDC on Stellar
via Circle CCTP; users keep their keys.

This repository contains the core engine and an early Stellar wallet SDK. It has not been
deployed or audited. The SDK prepares testnet deposits; wallets sign and submit them.

## What is in here

```
contracts/fee-splitter/   Soroban contract that pays wallet partners their fee share
packages/core/            TypeScript engine (no network calls except via adapters)
  src/decimal.ts          exact bigint money math
  src/fees.ts             builder-fee units (tenths of a bp), partner splits
  src/merkle.ts           epoch Merkle trees, byte-identical to the contract
  src/cctp.ts             Stellar -> HyperCore USDC deposits (approve + burn args)
  src/hyperliquid.ts      order / builder-fee payloads, margin constants
  src/shield.ts           Shield decision engine (pure)
  src/venue.ts            Venue interface + Hyperliquid adapter
  src/shieldRunner.ts     one Shield tick: read state, decide, place orders safely
packages/sdk/             Stellar testnet deposit planning and transaction preparation
docs/ARCHITECTURE.md      how the pieces fit, trust model, open items
```

## Run it

```bash
# Contract (Rust 1.85+)
cargo test --workspace
cargo clippy --workspace --all-targets

# Build the contract WASM (needs the wasm target, not available in this sandbox)
rustup target add wasm32v1-none
cargo build -p parallax-fee-splitter --target wasm32v1-none --release

# TypeScript (Node 22+)
npm install
npm test --workspace @parallax/core
npm run typecheck --workspace @parallax/core
npm run build --workspace @parallax/core
npm test --workspace @parallax/sdk
npm run typecheck --workspace @parallax/sdk
npm run build --workspace @parallax/sdk
```

Current status: **14 contract tests, 76 TypeScript tests, 0 clippy warnings, strict TS.**

## Stellar deposit SDK

`@parallax/sdk` creates a deposit plan from Circle fee entries and prepares one Soroban
transaction at a time. Supply the current Stellar ledger sequence, the wallet's G-address,
the user's HyperCore address, and an amount in 7-decimal USDC subunits. The plan shows the
exact approval, burn amount, fee, and any sub-6-decimal dust. Fetch the fee entries from
`irisFeeUrl("testnet")` in `@parallax/core`, then call `createDepositPlan`.

Use `StellarDepositSdk.prepare(plan, "approval", maxFeeStroops)` first. Have the connected
wallet sign and submit that transaction, and wait for successful confirmation. Then call
`prepare(plan, "burn", maxFeeStroops)` to fetch a fresh account sequence and prepare the
burn for wallet signing. The SDK verifies the RPC network, checks the approval lifetime and
prepared fee, and rejects changed plans. Mainnet deposits are disabled pending audit.

The SDK does not hold signing keys or send transactions. Wallet integration, confirmation,
CCTP attestation tracking, and the return path are still required for an end-to-end flow.

## How correctness is checked

| Risk | Check |
|---|---|
| TS and Rust hash leaves differently, so partners can never claim | Cross-language test vectors: the contract prints leaf hashes for a G- and a C-address; the TS suite asserts the same bytes |
| Malformed Hyperliquid orders | Every built order and fee approval is validated against the official SDK's own valibot schemas |
| Wrong price or size precision | Uses the SDK's `formatPrice` / `formatSize` (tick and lot-size rules) |
| Funds stranded by a wrong CCTP recipient | Forwarder address, domains and hook layout are constants with byte-level tests against Circle's documented layout |
| Wrong USDC contract | The Stellar USDC contract ID is derived from the issuer and matches the known mainnet and testnet IDs |
| Float rounding in money | Money is bigint throughout; USD amounts shown to users round up to the cent |
| Shield flips a user long or trades unfunded | Reduce-only on every hedge reduction; no open/increase until margin is on the venue; refuses accounts with a long XLM position |

## Facts this code relies on (verified December 2026)

- Hyperliquid builder fee `f` is in tenths of a bp, max 100 (0.1%) on perps; the
  approval must be signed by the user's main wallet; agent (API) wallets can place and
  cancel orders but cannot withdraw. *Hyperliquid docs; Chainstack API reference.*
- Order wire format, `maxFeeRate` percent string, tif and grouping values. *@nktkas/hyperliquid schemas.*
- CCTP on Stellar: domain 27; `deposit_for_burn_with_hook(caller, amount, destination_domain,
  mint_recipient, burn_token, destination_caller, max_fee, min_finality_threshold, hook_data)`;
  7-decimal amounts; Stellar burns attest at threshold 2000; contract IDs. *Stellar docs, Circle docs.*
- HyperCore deposits from any CCTP chain: HyperEVM domain 19, CctpForwarder as both
  `mintRecipient` and `destinationCaller`, 56-byte forward hook. *Circle docs.*

## Not built yet (next milestones)

1. **Withdraw path** HyperCore -> Stellar (user-signed; CCTP back to the Stellar smart account).
2. **Accounts**: passkey smart account on Stellar and the embedded EVM trading key; agent
   key creation, storage in a KMS, rotation.
3. **Backend service**: Shield scheduler, CCTP attestation tracker, order service with
   kill switch and per-user limits, geo-blocking.
4. **Epoch job**: read builder-fee fills from Hyperliquid, attribute to wallet partners,
   bridge fees to Stellar, `post_epoch`.
5. **Wallet SDK and web app**: testnet deposit preparation is available; wallet signing,
   submission, status and the web app remain to be built.
6. **Testnet end-to-end run**, then an external security audit before any mainnet funds.

See `docs/ARCHITECTURE.md` for the testnet checklist.
