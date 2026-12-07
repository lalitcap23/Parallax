import { Account, Keypair, Networks, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { createDepositPlan, createStellarRpc, StellarDepositSdk, type StellarRpc } from "../src/index.js";
const stellarAddress = Keypair.random().publicKey();
const recipient = "0x1111111111111111111111111111111111111111";
const feeEntries = [{ finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 1, med: 1, high: 1 } }];
function plan() {
    return createDepositPlan({
        network: "testnet",
        stellarAddress,
        hyperCoreRecipient: recipient,
        amount7: 10000009n,
        feeEntries,
        latestLedger: 1000,
    });
}
describe("Stellar deposit planning", () => {
    it("uses an exact approval and exposes truncated dust", () => {
        const result = plan();
        expect(result.amountBurned7).toBe(10000000n);
        expect(result.dust7).toBe(9n);
        expect(result.approval.amount).toBe(result.burn.amount);
        expect(result.approval.spender).toBe(result.burn.contractId);
        expect(result.approval.expirationLedger).toBe(1020);
        expect(result.burn.maxFee).toBe(10n);
    });
    it("rejects mainnet and invalid funding inputs", () => {
        expect(() => createDepositPlan({ network: "mainnet", stellarAddress, hyperCoreRecipient: recipient, amount7: 1000000n, feeEntries, latestLedger: 1000 })).toThrow("Mainnet");
        expect(() => createDepositPlan({ network: "testnet", stellarAddress, hyperCoreRecipient: recipient, amount7: 9n, feeEntries, latestLedger: 1000 })).toThrow("Amount too small");
        expect(() => createDepositPlan({ network: "testnet", stellarAddress, hyperCoreRecipient: recipient, amount7: 1000000n, feeEntries, latestLedger: 0 })).toThrow("latest ledger");
        expect(() => createDepositPlan({ network: "testnet", stellarAddress, hyperCoreRecipient: recipient, amount7: 1000000n, feeEntries, latestLedger: 0xffffffff })).toThrow("approval lifetime");
    });
    it("requires an HTTPS RPC endpoint", () => {
        expect(() => createStellarRpc("http://localhost:8000")).toThrow("HTTPS");
    });
});
describe("Stellar transaction preparation", () => {
    function server(passphrase = Networks.TESTNET, fee = "100", ledger = 1000) {
        const prepareTransaction = vi.fn(async (transaction: Transaction) => {
            const prepared = Object.create(transaction) as Transaction;
            Object.defineProperty(prepared, "fee", { value: fee });
            return prepared;
        });
        const rpc: StellarRpc = {
            getNetwork: async () => ({ passphrase }),
            getLatestLedger: async () => ({ sequence: ledger }),
            getAccount: async () => new Account(stellarAddress, "7"),
            prepareTransaction,
        };
        return { rpc, prepareTransaction };
    }
    it("prepares separate approval and burn calls from a fresh account", async () => {
        const mock = server();
        const sdk = new StellarDepositSdk(mock.rpc);
        const approval = await sdk.prepare(plan(), "approval", 1000000n);
        const burn = await sdk.prepare(plan(), "burn", 1000000n);
        expect(approval.operations).toHaveLength(1);
        expect(burn.operations).toHaveLength(1);
        expect(approval.source).toBe(stellarAddress);
        expect(burn.source).toBe(stellarAddress);
        expect(mock.prepareTransaction).toHaveBeenCalledTimes(2);
    });
    it("rejects the wrong network, a changed approval, and excessive fees", async () => {
        await expect(new StellarDepositSdk(server(Networks.PUBLIC).rpc).prepare(plan(), "burn", 1000n)).rejects.toThrow("not on Stellar testnet");
        const changed = plan();
        changed.approval.amount += 1n;
        await expect(new StellarDepositSdk(server().rpc).prepare(changed, "approval", 1000n)).rejects.toThrow("does not match");
        const changedBurn = plan();
        changedBurn.burn.destinationDomain = 1;
        await expect(new StellarDepositSdk(server().rpc).prepare(changedBurn, "burn", 1000n)).rejects.toThrow("plan has changed");
        await expect(new StellarDepositSdk(server(Networks.TESTNET, "100", 1019).rpc).prepare(plan(), "approval", 1000n)).rejects.toThrow("expires too soon");
        await expect(new StellarDepositSdk(server(Networks.TESTNET, "1001").rpc).prepare(plan(), "burn", 1000n)).rejects.toThrow("exceeds fee cap");
    });
});
