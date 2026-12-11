# FeeSplitter testnet tooling

The current contract accepts an ordered `Vec<Payout>` in `post_epoch`, with at most 64 positive, unique recipients. The script uses `@parallax/core` to derive that ordered list, its root, and every claim proof.

Install Node 22+, Rust with `wasm32v1-none`, and [Stellar CLI v30+](https://developers.stellar.org/docs/tools/cli/install-cli). Build the TypeScript package first:

```sh
npm install
npm run build --workspace @parallax/core
node scripts/fee-splitter-testnet.mjs build unused.json --execute
```

`STELLAR_BIN` can point to an installed CLI executable. The build uses `stellar contract build --locked --package parallax-fee-splitter`. Its artifact is `target/wasm32v1-none/release/parallax_fee_splitter.wasm`.

Create a local JSON file outside the repository. Use a saved CLI identity name for `source`; never place seeds or private keys in this file. Configure an already funded admin and recipient. `token` must be a testnet SEP-41 token contract whose units match the supplied amounts. Using native XLM's Stellar Asset Contract avoids recipient trustlines for a first test; this verifies FeeSplitter funding and claims but does not verify USDC issuance or bridging. A USDC recipient must already have the correct trustline.

```json
{
  "network": "testnet",
  "source": "parallax-test-admin",
  "admin": "REPLACE_WITH_ADMIN_G_ADDRESS",
  "token": "REPLACE_WITH_TESTNET_TOKEN_C_ADDRESS",
  "contract": "REPLACE_AFTER_DEPLOY_WITH_CONTRACT_C_ADDRESS",
  "epoch": 1,
  "claim_deadline": 0,
  "payouts": [
    { "recipient": "REPLACE_WITH_RECIPIENT_G_ADDRESS", "amount": "1000000" }
  ]
}
```

Set `claim_deadline` to Unix seconds in the future, no more than 90 days ahead. Amounts are integer strings in token base units, never decimal token amounts. Choose a fresh u32 epoch. Recipients must differ from admin so the script can verify exact recipient balance increases without source fee interference.

Every stage defaults to printing JSON arrays of CLI arguments without running the CLI, reading keys, or contacting the network:

```sh
node scripts/fee-splitter-testnet.mjs deploy /absolute/path/testnet.json
node scripts/fee-splitter-testnet.mjs smoke /absolute/path/testnet.json
```

For an intentional future testnet launch, append `--execute` to deploy, record its returned contract address in the local JSON, then run smoke with `--execute`. Deployment does not generate or fund identities. Smoke verifies source identity, deployed admin and token, checks that the epoch is unused and admin token balance covers payouts, posts the ordered payouts, verifies root and total and funded contract balance, submits every claim, and verifies each claim flag and recipient balance increase. Finally it checks claimed total and contract balance restoration. Fees and storage rent require additional XLM in the source account. Network writes use `--send yes`; reads explicitly use `--send no`.

A failed run can leave a posted or partly claimed epoch. Inspect the public ledger before retrying. The script refuses existing epochs and does not resume or silently repost. Use a fresh epoch only when intentionally creating another funded distribution.

Commands follow the official [deployment guide](https://developers.stellar.org/docs/build/smart-contracts/getting-started/deploy-to-testnet) and [CLI manual](https://developers.stellar.org/docs/tools/cli/stellar-cli). Constructor arguments are passed after `--`; claims use the exact SDK-generated proofs.

Local validation completed with Stellar CLI 30.0.1: optimized WASM 9,845 bytes, SHA-256 `de89a6d0c9fa09b722b1e6cfe418de367f152cc319efa20129d5d2eb925660d6`. This build result does not establish deployment or a successful on-chain claim. No accounts or transactions are created by offline validation.
