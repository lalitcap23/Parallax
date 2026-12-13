# Parallax architecture

## Components

```
 Stellar wallet (LOBSTR, Freighter, Beans)          Hyperliquid (HyperCore)
 ┌──────────────────────────────┐                   ┌─────────────────────────┐
 │ Passkey smart account         │   CCTP (27->19)   │ User trading account     │
 │ USDC balance                  │ ───────────────▶  │  (EVM key, user-owned)   │
 │                               │ ◀───────────────  │ Shield sub-account       │
 └──────────────┬───────────────┘   CCTP (19->27)   └───────────▲─────────────┘
                │                                                │ orders (agent key,
 ┌──────────────▼───────────────┐                   ┌───────────┴─────────────┐ cannot withdraw)
 │ FeeSplitter (Soroban)         │ ◀── fees epoch ── │ Parallax backend         │
 │ pays wallet partners          │                   │ order svc, Shield runner │
 └──────────────────────────────┘                   └─────────────────────────┘
```

## Trust model

| Key | Holder | Can | Cannot |
|---|---|---|---|
| Passkey | user's device | everything; signs withdrawals and approvals | leave the device |
| Trading master key | embedded wallet unlocked by the passkey | approve agent and builder fee, withdraw | act without the passkey |
| Agent key | Parallax backend (KMS) | place, modify, cancel orders | withdraw or transfer funds |
| FeeSplitter admin | multisig | post and fund epochs, reclaim after deadline | redirect a posted leaf's funds |

## Deposit flow (implemented in `packages/core/src/cctp.ts`)

1. `buildStellarToHyperCoreDeposit` computes the burn; amount truncated to 6-decimal precision.
2. `quoteMaxFee7` sets `max_fee` from Circle's fee API (`/v2/burn/USDC/fees/27/19?forward=true&hyperCoreDeposit=true`, threshold 2000 entry).
3. The user signs two Soroban calls: USDC `approve` (exact amount) then `deposit_for_burn_with_hook`.
4. Circle attests; the CctpForwarder on HyperEVM mints and forwards into the user's HyperCore perps balance.

`packages/sdk` prepares, signs through a supplied wallet signer, submits and confirms the
approval and burn as separate testnet Soroban transactions. It checks the RPC network, fee cap,
approval expiry, recipient eligibility, wallet signature and deposit plan. Circle Iris status
polling reports attestation and destination forwarding. The `apps/testnet` browser console
uses Freighter/Varial for the user approvals. HyperCore credit still requires independent
balance verification, and live end-to-end testing remains pending.

## Shield loop (implemented in `shield.ts` and `shieldRunner.ts`)

Each tick reads the Stellar XLM balance and the venue snapshot, then:
1. Shield off: close the hedge.
2. Margin usage >= 90%: auto-reduce to 60% usage. Usage >= 75%: ask the user to top up.
3. Otherwise keep the short within 5% of the XLM balance, ignoring changes under $10.
4. Never open or increase without the margin already on the venue.

Shield must run in a **dedicated Hyperliquid sub-account** so Trade positions cannot
distort its margin math; the runner refuses an account holding a long XLM position.

## Fee distribution (implemented in `fees.ts`, `merkle.ts`, the contract)

1. Builder fees accrue to the Parallax builder address on Hyperliquid.
2. Each epoch, fees are attributed to wallet partners and totalled per partner.
3. `buildEpoch` produces an ordered payout list, root, total, and per-partner proofs.
4. The admin multisig bridges the partner total to Stellar and calls `post_epoch` with the
   ordered payout list. The contract rejects duplicate recipients and invalid amounts, computes
   the root and total itself, and pulls the full total. Each epoch is capped at 64 payouts.
   Partners (or anyone) can then call `claim` with a proof.
5. Claim windows are capped at 90 days; unclaimed funds return to the admin after the deadline.

## Testnet checklist before mainnet

- [ ] Hyperliquid testnet: approve agent and builder fee from a test master key; place
      orders through `HyperliquidVenue`; confirm builder fees accrue.
- [ ] CCTP testnet: approve + burn from a Stellar testnet account into HyperCore testnet;
      measure deposit-to-tradable time (target < 2 minutes).
- [ ] Build and implement the withdraw path; full round trip on testnet.
- [ ] Deploy FeeSplitter to Stellar testnet; post and claim a real epoch.
- [ ] Backtest Shield on 12 months of XLM funding.
- [ ] External audit of the contract, key handling and backend; bug bounty.
