# Parallax ⚡

**Perps for every Stellar wallet.** Parallax is building the infrastructure for wallets to offer BTC, ETH, and XLM perpetual trading, plus **Shield**: an XLM short designed to offset price moves in a user's Stellar XLM balance without selling that balance.

Orders execute on Hyperliquid. The planned funding route moves native Stellar USDC through Circle CCTP into HyperCore. Parallax is designed around user controlled accounts: trading agents may place and cancel orders, while withdrawals and account approvals require the user's own signing key.

> **Project status:** This repository is a tested prototype, not a live wallet product. It contains a Soroban fee contract, a TypeScript core engine, and a testnet deposit preparation SDK. Nothing here has been deployed or audited. Mainnet deposits are disabled in the SDK.

## The idea

| Feature | Intended wallet experience | What this repository provides today |
| --- | --- | --- |
| **Trade** | Long or short BTC, ETH, and XLM from a Stellar wallet | Hyperliquid order builders and a venue adapter; no wallet UI or production order service |
| **Shield** | Hedge an XLM holding with a short XLM perp | A decision engine and one tick runner with margin and reduce only safeguards; no hosted scheduler |
| **Deposit** | Move Stellar USDC to a HyperCore trading account | CCTP V2 call builders and a testnet SDK that prepares wallet signable transactions; no submission or attestation tracker |
| **Partner fees** | Share trading revenue with integrated wallets | Fee aggregation, Merkle proofs, and a Soroban `FeeSplitter` contract; no deployed epoch job |

Shield is a hedge, not a promise of a fixed dollar value. Perpetual positions can incur funding costs, slippage, and liquidation risk. The wallet and service must show these risks before a user enables it.

## How the pieces fit

```mermaid
flowchart LR
    W[Stellar wallet<br/>user owned USDC and XLM] -->|CCTP V2 deposit| H[HyperCore<br/>user trading account]
    H -->|perp orders| M[Hyperliquid markets]
    A[Agent key<br/>trade permission only] -->|place and cancel| H
    F[Parallax fee accounting] -->|ordered payout list| S[FeeSplitter on Stellar]
    S -->|Merkle claim| P[Wallet partners]
```

The deposit route is **Stellar domain 27 → HyperEVM domain 19 → HyperCore**. The Stellar wallet signs an exact USDC approval and then a CCTP burn with a HyperCore forwarding hook. The reverse withdrawal route is part of the roadmap and is not implemented here.

## What is implemented

| Path | Purpose |
| --- | --- |
| [`packages/core/src/decimal.ts`](packages/core/src/decimal.ts) | Exact base unit math with `bigint` |
| [`packages/core/src/fees.ts`](packages/core/src/fees.ts) | Builder fee units, partner splits, and payout aggregation |
| [`packages/core/src/merkle.ts`](packages/core/src/merkle.ts) | Ordered payout lists, epoch trees, and proofs using the same hashes as the contract |
| [`packages/core/src/cctp.ts`](packages/core/src/cctp.ts) | Stellar USDC approval, CCTP burn arguments, fee quote, and forwarding hook |
| [`packages/core/src/hyperliquid.ts`](packages/core/src/hyperliquid.ts) | Perp order and builder fee approval payloads |
| [`packages/core/src/shield.ts`](packages/core/src/shield.ts) | Pure Shield decisions and margin risk calculations |
| [`packages/core/src/venue.ts`](packages/core/src/venue.ts) | Venue interface and Hyperliquid adapter |
| [`packages/core/src/shieldRunner.ts`](packages/core/src/shieldRunner.ts) | One Shield cycle: read, decide, and submit a safe order when funded |
| [`packages/sdk/src/stellarDeposit.ts`](packages/sdk/src/stellarDeposit.ts) | Testnet deposit plan and transaction preparation |
| [`contracts/fee-splitter/src/lib.rs`](contracts/fee-splitter/src/lib.rs) | Soroban contract that derives each epoch root and funded total from its payout list |

The core package exposes these modules through [`packages/core/src/index.ts`](packages/core/src/index.ts). See [architecture and trust model](docs/ARCHITECTURE.md) for the full flow and testnet checklist.

## Run locally

Use Node.js 22 or newer, npm, and Rust 1.85 or newer. The repository has npm workspaces for TypeScript and a Cargo workspace for the contract.

```bash
npm ci
npm test --workspaces
npm run typecheck --workspaces
npm run build --workspaces

cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

The contract release build also needs the Rust WASM target and Stellar CLI v30 or newer:

```bash
rustup target add wasm32v1-none
stellar contract build
```

The current test suites contain **74 core TypeScript tests, 5 SDK TypeScript tests, and 17 contract tests**. Tests cover invalid inputs and failure paths as well as successful flows.

## Prepare a Stellar testnet deposit

`@parallax/sdk` prepares transactions; it does not sign or send them. Your wallet integration must provide the user's Stellar G-address and HyperCore recipient address, retrieve current Circle fee entries and the latest Stellar ledger, then handle signing, submission, and confirmation.

```ts
import { parseUnits, type IrisFeeEntry } from "@parallax/core";
import { createDepositPlan, createStellarRpc, StellarDepositSdk } from "@parallax/sdk";

async function prepareDeposit(
  stellarAddress: string,
  hyperCoreRecipient: string,
  feeEntries: IrisFeeEntry[],
  maxFeeStroops: bigint,
) {
  const rpc = createStellarRpc("https://soroban-testnet.stellar.org");
  const latestLedger = (await rpc.getLatestLedger()).sequence;
  const plan = createDepositPlan({
    network: "testnet",
    stellarAddress,
    hyperCoreRecipient,
    amount7: parseUnits("10", 7),
    feeEntries,
    latestLedger,
  });
  const sdk = new StellarDepositSdk(rpc);
  const approval = await sdk.prepare(plan, "approval", maxFeeStroops);
  return { sdk, plan, approval };
}
```

Fetch the fee entries from the URL returned by `irisFeeUrl("testnet")` in `@parallax/core`. The SDK expects entries with a `finalityThreshold` of `2000` and a `forwardFee`. After the wallet submits **and confirms** the approval, call `sdk.prepare(plan, "burn", maxFeeStroops)` to get a burn transaction with a fresh account sequence. Have the wallet sign and submit that transaction separately. If the approval is nearing expiry, create a new plan.

Two fee amounts have different units:

- `plan.burn.maxFee` is the **CCTP fee limit**, in 7 decimal Stellar USDC base units.
- `maxFeeStroops` is the **Stellar transaction fee cap** passed to `prepare`, in stroops of XLM.

`plan.amountBurned7` is truncated to CCTP's 6 decimal precision. `plan.dust7` shows the remainder that stays in the wallet. The approval covers exactly the burn amount. The SDK checks the RPC network, source account, approval lifetime, plan integrity, and prepared transaction fee before returning a transaction.

## Safety properties

- Token amounts and fee splits use `bigint`; size formatting truncates instead of rounding up.
- The CCTP destination and forwarding hook are built from fixed network constants and tested byte by byte.
- Shield refuses a long XLM position in its dedicated account. Hedge reductions are reduce only, and hedge increases wait for margin already on the venue.
- Agent keys are for trading. User signed approvals and withdrawals remain outside their authority.
- FeeSplitter computes the root and total from the posted payout list, rejects duplicate recipients and invalid amounts, and transfers the full total before accepting claims. An epoch supports up to 64 partners.
- The Rust and TypeScript Merkle tests share leaf and root vectors so the two implementations can be checked against the same bytes.

These checks do not replace live testnet validation or an external security audit.

## Roadmap

1. Implement a user signed withdrawal route from HyperCore back to Stellar.
2. Add passkey based accounts, user controlled trading keys, and agent key lifecycle management.
3. Build the order service, Shield scheduler, CCTP attestation tracker, limits, and kill switch.
4. Run the partner fee epoch job and deploy FeeSplitter to testnet.
5. Integrate wallet signing, submission, transaction status, and a wallet facing Trade and Shield UI.
6. Complete the [testnet checklist](docs/ARCHITECTURE.md#testnet-checklist-before-mainnet), backtest Shield, and obtain an external audit before mainnet use.

Parallax is intended as **Stellar's gateway to perps**. The code here is the foundation for that experience, and the roadmap above marks the work still needed to deliver it.
