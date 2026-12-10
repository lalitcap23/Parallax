import { Account, Keypair, Networks, Operation, Transaction, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
    checkHyperCoreTestnetRecipient,
    createDepositPlan,
    createFreighterSigner,
    StellarDepositWalletSdk,
    type StellarTransactionRpc,
} from "../src/index.js";

const wallet = Keypair.random();
const address = wallet.publicKey();
const recipient = "0x1111111111111111111111111111111111111111";
const options = { maxFeeStroops: 1000000n, maxAttempts: 2, pollIntervalMs: 0 };
const status = rpc.Api.GetTransactionStatus;

function plan() {
    return createDepositPlan({
        network: "testnet",
        stellarAddress: address,
        hyperCoreRecipient: recipient,
        amount7: 100000000n,
        feeEntries: [{ finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 1, med: 1, high: 1 } }],
        latestLedger: 1000,
    });
}

function fixtures() {
    let sequence = "7";
    const submitted = new Map<string, Transaction>();
    const signTransaction = vi.fn(async (xdr: string) => {
        const transaction = new Transaction(xdr, Networks.TESTNET);
        transaction.sign(wallet);
        return { signedTxXdr: transaction.toXdr(), signerAddress: address };
    });
    const signer = createFreighterSigner(signTransaction);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ role: "user" }));
    const rpcMock = {
        getNetwork: vi.fn(async () => ({ passphrase: Networks.TESTNET })),
        getLatestLedger: vi.fn(async () => ({ sequence: 1000 })),
        getAccount: vi.fn(async () => new Account(address, sequence)),
        prepareTransaction: vi.fn(async (transaction: Transaction) => transaction),
        sendTransaction: vi.fn<StellarTransactionRpc["sendTransaction"]>(async (transaction) => {
            const hash = Buffer.from(transaction.hash()).toString("hex");
            submitted.set(hash, transaction);
            return { status: "PENDING", hash };
        }),
        getTransaction: vi.fn<StellarTransactionRpc["getTransaction"]>(async (hash) => {
            const transaction = submitted.get(hash);
            if (!transaction)
                return { status: status.NOT_FOUND, txHash: hash };
            sequence = transaction.sequence;
            return { status: status.SUCCESS, txHash: hash, ledger: 1001, envelopeXdr: transaction.toEnvelope() };
        }),
    };
    return { rpcMock, signTransaction, signer, submitted, fetcher, sdk: new StellarDepositWalletSdk(rpcMock, fetcher) };
}

describe("Stellar wallet deposits", () => {
    it("confirms approval before fetching a fresh account and submitting the burn", async () => {
        const { sdk, rpcMock, signer, submitted, signTransaction, fetcher } = fixtures();
        const result = await sdk.execute(plan(), signer, options);
        expect(result.approval.hash).not.toBe(result.burn.hash);
        expect(submitted.get(result.approval.hash)?.sequence).toBe("8");
        expect(submitted.get(result.burn.hash)?.sequence).toBe("9");
        expect(rpcMock.getTransaction).toHaveBeenCalledWith(result.approval.hash);
        expect(rpcMock.getTransaction.mock.invocationCallOrder[0]).toBeLessThan(rpcMock.getAccount.mock.invocationCallOrder[1]!);
        expect(signTransaction).toHaveBeenCalledWith(expect.any(String), { address, networkPassphrase: Networks.TESTNET });
        expect(fetcher).toHaveBeenCalledWith("https://api.hyperliquid.xyz/info", expect.objectContaining({
            body: JSON.stringify({ type: "userRole", user: recipient }),
        }));
    });

    it("accepts a simulation fee within the cap and checks allowance expiry before signing a burn", async () => {
        const { sdk, rpcMock, signer, signTransaction, submitted } = fixtures();
        rpcMock.prepareTransaction.mockImplementation(async (transaction) =>
            TransactionBuilder.cloneFrom(transaction, { fee: "250" }).build()
        );
        const hash = await sdk.submit(plan(), "approval", signer, options.maxFeeStroops);
        expect(submitted.get(hash)?.fee).toBe("250");
        rpcMock.getLatestLedger.mockResolvedValue({ sequence: 1019 });
        await expect(sdk.submit(plan(), "burn", signer, options.maxFeeStroops)).rejects.toThrow("expires too soon");
        expect(signTransaction).toHaveBeenCalledTimes(1);
    });

    it("retains the approval hash when the burn account sequence is stale", async () => {
        const { sdk, rpcMock, signer, submitted } = fixtures();
        rpcMock.getAccount.mockImplementation(async () => new Account(address, "7"));
        await expect(sdk.execute(plan(), signer, options)).rejects.toMatchObject({
            approval: { hash: expect.stringMatching(/^[0-9a-f]{64}$/), ledger: 1001 },
            cause: expect.objectContaining({ message: expect.stringContaining("sequence has not advanced") }),
        });
        expect(submitted.size).toBe(1);
    });

    it("rejects changed transactions, wrong signers, and wrong network signatures", async () => {
        const { sdk, rpcMock } = fixtures();
        const changed = new TransactionBuilder(new Account(address, "7"), {
            fee: "100",
            networkPassphrase: Networks.TESTNET,
        }).addOperation(Operation.bumpSequence({ bumpTo: "42" })).setTimeout(60).build();
        changed.sign(wallet);
        await expect(sdk.submit(plan(), "approval", async () => changed.toXdr(), options.maxFeeStroops)).rejects.toThrow("changed the prepared transaction");
        for (const [network, signer] of [[Networks.PUBLIC, wallet], [Networks.TESTNET, Keypair.random()]] as const) {
            await expect(sdk.submit(plan(), "approval", async (xdr) => {
                const transaction = new Transaction(xdr, network);
                transaction.sign(signer);
                return transaction.toXdr();
            }, options.maxFeeStroops)).rejects.toThrow("did not sign for the source account");
        }
        expect(rpcMock.sendTransaction).not.toHaveBeenCalled();
    });

    it("does not prompt the wallet for an ineligible recipient or a changed simulation", async () => {
        const { sdk, rpcMock, signer, signTransaction, fetcher } = fixtures();
        fetcher.mockResolvedValueOnce(Response.json({ role: "missing" }));
        await expect(sdk.submit(plan(), "approval", signer, options.maxFeeStroops)).rejects.toThrow("existing mainnet account");
        rpcMock.prepareTransaction.mockImplementation(async (transaction) => new Transaction(transaction.toXdr(), Networks.PUBLIC));
        await expect(sdk.submit(plan(), "approval", signer, options.maxFeeStroops)).rejects.toThrow("RPC changed");
        expect(signTransaction).not.toHaveBeenCalled();
        await expect(checkHyperCoreTestnetRecipient("invalid", fetcher)).rejects.toThrow("Invalid HyperCore recipient");
    });

    it("rejects a wallet cancellation without submitting", async () => {
        const { sdk, rpcMock } = fixtures();
        const signer = createFreighterSigner(async () => ({
            signedTxXdr: "",
            signerAddress: "",
            error: { message: "User rejected the request" },
        }));
        await expect(sdk.submit(plan(), "approval", signer, options.maxFeeStroops)).rejects.toThrow("User rejected the request");
        expect(rpcMock.sendTransaction).not.toHaveBeenCalled();
    });

    it("returns the hash on ambiguous submission and checks the confirmation envelope", async () => {
        const { sdk, rpcMock, signer, submitted } = fixtures();
        rpcMock.sendTransaction.mockRejectedValueOnce(new Error("Connection reset"));
        await expect(sdk.submit(plan(), "approval", signer, options.maxFeeStroops)).rejects.toMatchObject({
            hash: expect.stringMatching(/^[0-9a-f]{64}$/),
            message: expect.stringContaining("outcome is unknown"),
        });
        const hash = await sdk.submit(plan(), "approval", signer, options.maxFeeStroops);
        rpcMock.getTransaction.mockResolvedValueOnce({ status: status.NOT_FOUND, txHash: hash });
        await expect(sdk.confirm(hash, options)).resolves.toEqual({ hash, ledger: 1001 });
        rpcMock.getTransaction.mockResolvedValue({ status: status.SUCCESS, txHash: "b".repeat(64), ledger: 1001, envelopeXdr: submitted.get(hash)!.toEnvelope() });
        await expect(sdk.confirm("b".repeat(64), options)).rejects.toThrow("different confirmed transaction");
    });

    it("stops polling after the configured limit without signing a burn", async () => {
        const { sdk, rpcMock, signer, signTransaction } = fixtures();
        rpcMock.getTransaction.mockImplementation(async (hash) => ({ status: status.NOT_FOUND, txHash: hash }));
        await expect(sdk.execute(plan(), signer, options)).rejects.toMatchObject({
            hash: expect.stringMatching(/^[0-9a-f]{64}$/),
            message: expect.stringContaining("timed out"),
        });
        expect(rpcMock.getTransaction).toHaveBeenCalledTimes(2);
        expect(signTransaction).toHaveBeenCalledTimes(1);
    });
});
