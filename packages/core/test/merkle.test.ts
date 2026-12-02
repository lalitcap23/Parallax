import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { buildEpoch, buildTree, fromHex, getProof, leafHash, toHex, verifyProof } from "../src/merkle.js";
describe("leafHash matches the Soroban contract", () => {
    it("G-address vector", () => {
        const h = leafHash(7, "GBMUZ7DCFWJ47CI2FGFR4NIVSZNPPZENJJWNG7THSRWQWFZVNUNZJTR4", 1234567n);
        expect(toHex(h)).toBe("f00264a49baff66d378dae4de04980a02ef28ecca53361a15298e435e0fa8eb9");
    });
    it("C-address vector", () => {
        const h = leafHash(42, "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL", 987654321000n);
        expect(toHex(h)).toBe("1f984028e837d6c4d8005fd562f5fb951c615deee93e18e7bd892238a1626552");
    });
    it("rejects bad inputs", () => {
        const g = Keypair.random().publicKey();
        expect(() => leafHash(-1, g, 1n)).toThrow();
        expect(() => leafHash(2 ** 32, g, 1n)).toThrow();
        expect(() => leafHash(1, g, 0n)).toThrow();
        expect(() => leafHash(1, "not-an-address", 1n)).toThrow();
    });
});
describe("tree and proofs", () => {
    it.each([1, 2, 3, 4, 5, 7, 8, 11, 16, 17])("every leaf verifies for %i leaves", (n) => {
        const leaves = Array.from({ length: n }, (_, i) => leafHash(1, Keypair.random().publicKey(), BigInt(i + 1)));
        const tree = buildTree(leaves);
        leaves.forEach((leaf, i) => {
            expect(verifyProof(leaf, getProof(tree, i), tree.root)).toBe(true);
        });
    });
    it("a tampered proof or leaf fails", () => {
        const leaves = Array.from({ length: 6 }, (_, i) => leafHash(1, Keypair.random().publicKey(), BigInt(i + 1)));
        const tree = buildTree(leaves);
        const proof = getProof(tree, 2);
        expect(verifyProof(leaves[3]!, proof, tree.root)).toBe(false);
        const bad = proof.map((p) => p.slice());
        bad[0]![0] = bad[0]![0]! ^ 1;
        expect(verifyProof(leaves[2]!, bad, tree.root)).toBe(false);
    });
    it("rejects an empty tree and out-of-range indexes", () => {
        expect(() => buildTree([])).toThrow();
        const tree = buildTree([leafHash(1, Keypair.random().publicKey(), 1n)]);
        expect(getProof(tree, 0)).toEqual([]);
        expect(() => getProof(tree, 1)).toThrow();
    });
});
describe("buildEpoch", () => {
    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();
    const c = Keypair.random().publicKey();
    it("is deterministic regardless of input order and proofs verify", () => {
        const e1 = buildEpoch(5, [{ recipient: a, amount: 10n }, { recipient: b, amount: 20n }, { recipient: c, amount: 30n }]);
        const e2 = buildEpoch(5, [{ recipient: c, amount: 30n }, { recipient: a, amount: 10n }, { recipient: b, amount: 20n }]);
        expect(e1.root).toBe(e2.root);
        expect(e1.total).toBe(60n);
        for (const claim of e1.claims) {
            const ok = verifyProof(leafHash(5, claim.recipient, claim.amount), claim.proof.map(fromHex), fromHex(e1.root));
            expect(ok).toBe(true);
        }
    });
    it("rejects duplicate recipients (the contract allows one claim per recipient)", () => {
        expect(() => buildEpoch(1, [{ recipient: a, amount: 1n }, { recipient: a, amount: 2n }])).toThrow(/Duplicate/);
    });
});
describe("hex helpers", () => {
    it("round-trips and validates", () => {
        expect(toHex(fromHex("0x00ff10"))).toBe("00ff10");
        expect(() => fromHex("abc")).toThrow();
        expect(() => fromHex("zz")).toThrow();
    });
});
