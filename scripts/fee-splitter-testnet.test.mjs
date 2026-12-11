import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Asset, Keypair, Networks } from '@stellar/stellar-sdk';

const dir = mkdtempSync(join(tmpdir(), 'parallax-epoch-'));
const config = {
  network: 'testnet', source: 'test-admin', admin: Keypair.random().publicKey(),
  token: Asset.native().contractId(Networks.TESTNET), contract: Asset.native().contractId(Networks.TESTNET),
  epoch: 7, claim_deadline: Math.floor(Date.now() / 1000) + 3600,
  payouts: [
    { recipient: Keypair.random().publicKey(), amount: '1000000' },
    { recipient: Keypair.random().publicKey(), amount: '2000000' },
  ],
};
const run = value => {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(value));
  return spawnSync(process.execPath, ['scripts/fee-splitter-testnet.mjs', 'smoke', path], {
    encoding: 'utf8', env: { ...process.env, STELLAR_BIN: '/nonexistent-cli-proves-offline-mode' },
  });
};
test('offline smoke orders payouts and generates one funded post and every claim', () => {
  const result = run(config);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const epoch = lines.find(line => line.root);
  assert.equal(epoch.total, '3000000');
  assert.deepEqual(epoch.payouts.map(payout => payout.recipient), config.payouts.map(payout => payout.recipient).sort());
  const commands = lines.filter(line => line.args).map(line => line.args);
  const post = commands.find(args => args.includes('post_epoch'));
  assert.deepEqual(JSON.parse(post[post.indexOf('--payouts') + 1]), epoch.payouts);
  assert.equal(commands.filter(args => args.includes('claim')).length, 2);
  assert(commands.every(args => args.includes('testnet')));
});
test('rejects mainnet, secret-shaped sources, unsafe amounts, duplicate payouts, and excessive recipients', () => {
  for (const change of [
    { network: 'mainnet' }, { source: 'S'.repeat(56) },
    { payouts: [{ ...config.payouts[0], amount: 1 }] },
    { payouts: [config.payouts[0], config.payouts[0]] },
    { payouts: Array.from({ length: 65 }, () => config.payouts[0]) },
    { claim_deadline: 0 },
  ]) assert.notEqual(run({ ...config, ...change }).status, 0);
});
test.after(() => rmSync(dir, { recursive: true, force: true }));
