import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Address } from '@stellar/stellar-sdk';
import { buildEpoch } from '../packages/core/dist/merkle.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const [action, path, mode] = process.argv.slice(2);
const execute = mode === '--execute';
const cli = process.env.STELLAR_BIN || 'stellar';
const stringify = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item);
const fail = message => { throw new Error(message); };
const address = (value, kind) => {
  if (typeof value !== 'string' || !value.startsWith(kind)) fail(`Expected a ${kind} address`);
  Address.fromString(value);
  return value;
};
const run = (args, send = false) => {
  if (!execute) {
    console.log(stringify({ executable: cli, args }));
    return;
  }
  const result = spawnSync(cli, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`Stellar CLI exited ${result.status}`);
  const output = result.stdout.trim();
  if (send) console.log(output);
  return output;
};

try {
  if (!['build', 'deploy', 'smoke'].includes(action) || (mode && mode !== '--execute')) {
    fail('Usage: node scripts/fee-splitter-testnet.mjs build|deploy|smoke config.json [--execute]');
  }
  if (execute) {
    const version = spawnSync(cli, ['--version'], { encoding: 'utf8' });
    if (version.error) throw version.error;
    const major = /^stellar (\d+)\./m.exec(version.stdout)?.[1];
    if (!major || Number(major) < 30) fail('Stellar CLI v30+ required');
  }
  if (action === 'build') {
    run(['contract', 'build', '--locked', '--package', 'parallax-fee-splitter'], true);
  } else {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config.network !== 'testnet') fail('Only network=testnet is supported');
    if (typeof config.source !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(config.source)) fail('source must be a saved CLI identity name, never a secret');
    const admin = address(config.admin, 'G');
    const token = address(config.token, 'C');
    const common = ['--source-account', config.source, '--network', 'testnet'];
    if (execute) {
      const actual = run(['keys', 'address', config.source]);
      if (actual !== admin) fail('Source identity does not match configured admin');
    }
    if (action === 'deploy') {
      run(['contract', 'deploy', '--wasm', 'target/wasm32v1-none/release/parallax_fee_splitter.wasm', ...common, '--', '--admin', admin, '--token', token], true);
    } else {
      const id = address(config.contract, 'C');
      if (!Array.isArray(config.payouts)) fail('payouts must be an array');
      const epoch = buildEpoch(config.epoch, config.payouts.map(payout => {
        address(payout.recipient, 'G');
        if (payout.recipient === admin) fail('Use recipients distinct from admin so balance deltas can be verified');
        if (typeof payout.amount !== 'string' || !/^[1-9][0-9]*$/.test(payout.amount)) fail('Amounts must be positive integer strings in token base units');
        return { recipient: payout.recipient, amount: BigInt(payout.amount) };
      }));
      if (!Number.isSafeInteger(config.claim_deadline) || config.claim_deadline <= Math.floor(Date.now() / 1000) || config.claim_deadline > Math.floor(Date.now() / 1000) + 90 * 86400) fail('claim_deadline must be future Unix seconds within 90 days');
      const invoke = (contract, method, args = [], send = false) => run(['contract', 'invoke', '--id', contract, ...common, '--send', send ? 'yes' : 'no', '--', method, ...args], send);
      const value = (contract, method, args) => {
        const output = invoke(contract, method, args);
        return execute ? JSON.parse(output) : undefined;
      };
      const balance = recipient => {
        const result = value(token, 'balance', ['--id', recipient]);
        return execute ? BigInt(result) : 0n;
      };
      if (execute && value(id, 'admin') !== admin) fail('Deployed admin mismatch');
      if (execute && value(id, 'token') !== token) fail('Deployed token mismatch');
      const existing = value(id, 'epoch', ['--epoch', String(epoch.epoch)]);
      if (execute && existing !== null) fail('Epoch already exists; choose a fresh epoch');
      const before = new Map(epoch.claims.map(claim => [claim.recipient, balance(claim.recipient)]));
      const contractBefore = balance(id);
      const adminBefore = balance(admin);
      if (execute && adminBefore < epoch.total) fail('Admin token balance is insufficient');
      console.log(stringify({ network: 'testnet', epoch: epoch.epoch, root: epoch.root, total: epoch.total, payouts: epoch.payouts }));
      invoke(id, 'post_epoch', ['--epoch', String(epoch.epoch), '--payouts', stringify(epoch.payouts), '--claim_deadline', String(config.claim_deadline)], true);
      const posted = value(id, 'epoch', ['--epoch', String(epoch.epoch)]);
      if (execute && (posted.root !== epoch.root || BigInt(posted.total) !== epoch.total || BigInt(posted.claimed) !== 0n)) fail('Posted epoch does not match local Merkle tree');
      if (execute && balance(id) !== contractBefore + epoch.total) fail('Contract did not receive epoch funding');
      for (const claim of epoch.claims) {
        invoke(id, 'claim', ['--epoch', String(epoch.epoch), '--recipient', claim.recipient, '--amount', String(claim.amount), '--proof', stringify(claim.proof)], true);
        const claimed = value(id, 'is_claimed', ['--epoch', String(epoch.epoch), '--recipient', claim.recipient]);
        const after = balance(claim.recipient);
        if (execute && (claimed !== true || after - before.get(claim.recipient) !== claim.amount)) fail('Claim flag or recipient balance delta mismatch');
      }
      const final = value(id, 'epoch', ['--epoch', String(epoch.epoch)]);
      const finalBalance = balance(id);
      if (execute && (BigInt(final.claimed) !== epoch.total || finalBalance !== contractBefore)) fail('Final epoch accounting mismatch');
      if (execute) console.log('Funded epoch and all claims verified on testnet.');
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
