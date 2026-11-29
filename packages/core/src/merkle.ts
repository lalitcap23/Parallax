import { sha256 } from "@noble/hashes/sha2.js";
import { Address } from "@stellar/stellar-sdk";
export type Hash = Uint8Array;
const I128_MAX = (1n << 127n) - 1n;
export const MAX_EPOCH_PAYOUTS = 64;
export function leafHash(epoch: number, recipient: string, amount: bigint): Hash {
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
        throw new Error(`epoch must be a u32, got ${epoch}`);
    }
    if (amount <= 0n || amount > I128_MAX)
        throw new Error("amount must be a positive i128");
    const epochBytes = new Uint8Array(4);
    new DataView(epochBytes.buffer).setUint32(0, epoch, false);
    const addrXdr = new Uint8Array(Address.fromString(recipient).toScVal().toXDR());
    return sha256(concat([Uint8Array.of(0x00), epochBytes, addrXdr, i128BigEndian(amount)]));
}
export function nodeHash(a: Hash, b: Hash): Hash {
    const [lo, hi] = compareBytes(a, b) <= 0 ? [a, b] : [b, a];
    return sha256(concat([Uint8Array.of(0x01), lo, hi]));
}
export interface MerkleTree {
    levels: Hash[][];
    root: Hash;
}
export function buildTree(leaves: readonly Hash[]): MerkleTree {
    if (leaves.length === 0)
        throw new Error("Cannot build a tree with no leaves");
    const levels: Hash[][] = [leaves.slice()];
    let current = levels[0]!;
    while (current.length > 1) {
        const next: Hash[] = [];
        for (let i = 0; i < current.length; i += 2) {
            const left = current[i]!;
            const right = current[i + 1];
            next.push(right === undefined ? left : nodeHash(left, right));
        }
        levels.push(next);
        current = next;
    }
    return { levels, root: current[0]! };
}
export function getProof(tree: MerkleTree, index: number): Hash[] {
    const leafCount = tree.levels[0]!.length;
    if (!Number.isInteger(index) || index < 0 || index >= leafCount) {
        throw new Error(`Leaf index ${index} out of range`);
    }
    const proof: Hash[] = [];
    let idx = index;
    for (const level of tree.levels.slice(0, -1)) {
        const sibling = level[idx ^ 1];
        if (sibling !== undefined)
            proof.push(sibling);
        idx = Math.floor(idx / 2);
    }
    return proof;
}
export function verifyProof(leaf: Hash, proof: readonly Hash[], root: Hash): boolean {
    let acc = leaf;
    for (const sibling of proof)
        acc = nodeHash(acc, sibling);
    return compareBytes(acc, root) === 0;
}
export interface EpochEntry {
    readonly recipient: string;
    readonly amount: bigint;
}
export interface EpochClaim extends EpochEntry {
    proof: string[];
}
export interface BuiltEpoch {
    epoch: number;
    root: string;
    total: bigint;
    payouts: readonly EpochEntry[];
    claims: EpochClaim[];
}
export function buildEpoch(epoch: number, entries: readonly EpochEntry[]): BuiltEpoch {
    if (entries.length > MAX_EPOCH_PAYOUTS)
        throw new Error(`Epoch has more than ${MAX_EPOCH_PAYOUTS} payouts`);
    const seen = new Set<string>();
    for (const e of entries) {
        if (seen.has(e.recipient))
            throw new Error(`Duplicate recipient in epoch: ${e.recipient}`);
        seen.add(e.recipient);
    }
    const sorted = entries.map((entry) => ({ recipient: entry.recipient, amount: entry.amount })).sort((a, b) => (a.recipient < b.recipient ? -1 : 1));
    const leaves = sorted.map((e) => leafHash(epoch, e.recipient, e.amount));
    const total = sorted.reduce((sum, entry) => sum + entry.amount, 0n);
    if (total > I128_MAX)
        throw new Error("Epoch total exceeds i128");
    const tree = buildTree(leaves);
    return {
        epoch,
        root: toHex(tree.root),
        total,
        payouts: sorted,
        claims: sorted.map((e, i) => ({ ...e, proof: getProof(tree, i).map(toHex) })),
    };
}
export function toHex(b: Uint8Array): string {
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
export function fromHex(hex: string): Uint8Array {
    const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
    if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean))
        throw new Error("Invalid hex");
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++)
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
}
function i128BigEndian(v: bigint): Uint8Array {
    const out = new Uint8Array(16);
    let x = v;
    for (let i = 15; i >= 0; i--) {
        out[i] = Number(x & 0xffn);
        x >>= 8n;
    }
    return out;
}
function compareBytes(a: Uint8Array, b: Uint8Array): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        const d = a[i]! - b[i]!;
        if (d !== 0)
            return d;
    }
    return a.length - b.length;
}
function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }
    return out;
}
