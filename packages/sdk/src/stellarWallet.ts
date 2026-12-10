import { Keypair, Networks, Transaction, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { StellarDepositSdk, type DepositPlan, type DepositStep, type StellarRpc } from "./stellarDeposit.js";

const HASH_PATTERN = /^[0-9a-f]{64}$/i;

export interface StellarWalletSignOptions {
    address: string;
    networkPassphrase: string;
}

export type StellarWalletSigner = (xdr: string, options: StellarWalletSignOptions) => Promise<string>;

export type FreighterSignTransaction = (
    xdr: string,
    options: StellarWalletSignOptions,
) => Promise<{ signedTxXdr: string; signerAddress: string; error?: { message?: string } | null }>;

export function createFreighterSigner(signTransaction: FreighterSignTransaction): StellarWalletSigner {
    return async (xdr, options) => {
        const result = await signTransaction(xdr, options);
        if (result.error)
            throw new Error(result.error.message || "Freighter declined to sign");
        if (result.signerAddress !== options.address)
            throw new Error("Freighter signed with a different account");
        if (typeof result.signedTxXdr !== "string" || !result.signedTxXdr)
            throw new Error("Freighter returned no signed transaction");
        return result.signedTxXdr;
    };
}

export interface StellarTransactionRpc extends StellarRpc {
    sendTransaction(transaction: Transaction): Promise<Pick<rpc.Api.SendTransactionResponse, "status" | "hash" | "errorResult">>;
    getTransaction(hash: string): Promise<
        Pick<rpc.Api.GetMissingTransactionResponse, "status" | "txHash"> |
        Pick<rpc.Api.GetSuccessfulTransactionResponse, "status" | "txHash" | "ledger" | "envelopeXdr"> |
        Pick<rpc.Api.GetFailedTransactionResponse, "status" | "txHash" | "ledger" | "envelopeXdr" | "resultXdr">
    >;
}

export interface StellarConfirmationOptions {
    maxAttempts?: number;
    pollIntervalMs?: number;
}

export interface StellarDepositExecutionOptions extends StellarConfirmationOptions {
    maxFeeStroops: bigint;
}

export interface StellarTransactionConfirmation {
    hash: string;
    ledger: number;
}

export class StellarTransactionError extends Error {
    constructor(message: string, readonly hash: string, options?: ErrorOptions) {
        super(`${message} (${hash})`, options);
        this.name = "StellarTransactionError";
    }
}

export class StellarDepositBurnError extends Error {
    constructor(readonly approval: StellarTransactionConfirmation, cause: unknown) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        super(`Approval confirmed (${approval.hash}); burn did not confirm: ${detail}`, { cause });
        this.name = "StellarDepositBurnError";
    }
}

export async function checkHyperCoreTestnetRecipient(recipient: string, fetcher: typeof fetch = fetch): Promise<void> {
    if (typeof recipient !== "string" || !/^0x[0-9a-f]{40}$/i.test(recipient) || /^0x0{40}$/i.test(recipient))
        throw new Error("Invalid HyperCore recipient");

    const response = await fetcher("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "userRole", user: recipient.toLowerCase() }),
        signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
        throw new Error(`HyperCore recipient check failed (HTTP ${response.status})`);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("role" in body))
        throw new Error("Invalid HyperCore recipient check response");
    if (body.role !== "user" && body.role !== "subAccount" && body.role !== "vault")
        throw new Error("HyperCore testnet recipient needs an existing mainnet account");
}

export class StellarDepositWalletSdk extends StellarDepositSdk {
    private readonly activeAccounts = new Set<string>();

    constructor(private readonly transactionRpc: StellarTransactionRpc, private readonly fetcher: typeof fetch = fetch) {
        super(transactionRpc);
    }

    async execute(plan: DepositPlan, signer: StellarWalletSigner, options: StellarDepositExecutionOptions): Promise<{
        approval: StellarTransactionConfirmation;
        burn: StellarTransactionConfirmation;
    }> {
        const snapshot = structuredClone(plan);
        const executionOptions = { ...options };
        validateConfirmationOptions(executionOptions);
        return this.withAccount(snapshot.burn.caller, async () => {
            const { hash, sequence } = await this.submitStep(snapshot, "approval", signer, executionOptions.maxFeeStroops);
            const approval = await this.confirm(hash, executionOptions);
            try {
                const burnSubmission = await this.submitStep(snapshot, "burn", signer, executionOptions.maxFeeStroops, sequence);
                const burn = await this.confirm(burnSubmission.hash, executionOptions);
                return { approval, burn };
            } catch (cause) {
                throw new StellarDepositBurnError(approval, cause);
            }
        });
    }

    async submit(plan: DepositPlan, step: DepositStep, signer: StellarWalletSigner, maxFeeStroops: bigint): Promise<string> {
        const snapshot = structuredClone(plan);
        return this.withAccount(snapshot.burn.caller, async () => {
            const submission = await this.submitStep(snapshot, step, signer, maxFeeStroops);
            return submission.hash;
        });
    }

    async confirm(hash: string, options: StellarConfirmationOptions = {}): Promise<StellarTransactionConfirmation> {
        if (typeof hash !== "string" || !HASH_PATTERN.test(hash))
            throw new Error("Invalid Stellar transaction hash");
        const normalizedHash = hash.toLowerCase();
        const { maxAttempts, pollIntervalMs } = validateConfirmationOptions(options);
        let network: Awaited<ReturnType<StellarRpc["getNetwork"]>>;
        try {
            network = await this.transactionRpc.getNetwork();
        } catch (cause) {
            throw new StellarTransactionError("Could not verify Stellar RPC network", normalizedHash, { cause });
        }
        if (network.passphrase !== Networks.TESTNET)
            throw new StellarTransactionError("RPC is not on Stellar testnet", normalizedHash);

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let result: Awaited<ReturnType<StellarTransactionRpc["getTransaction"]>>;
            try {
                result = await this.transactionRpc.getTransaction(normalizedHash);
            } catch (cause) {
                if (attempt + 1 === maxAttempts)
                    throw new StellarTransactionError("Stellar confirmation request failed", normalizedHash, { cause });
                await delay(pollIntervalMs);
                continue;
            }
            if (typeof result.txHash !== "string" || result.txHash.toLowerCase() !== normalizedHash)
                throw new StellarTransactionError("RPC returned a different transaction hash", normalizedHash);
            if (result.status === rpc.Api.GetTransactionStatus.SUCCESS || result.status === rpc.Api.GetTransactionStatus.FAILED) {
                let confirmedHash: string;
                try {
                    confirmedHash = toHex(TransactionBuilder.fromXDR(result.envelopeXdr, Networks.TESTNET).hash());
                } catch (cause) {
                    throw new StellarTransactionError("RPC returned an invalid confirmation envelope", normalizedHash, { cause });
                }
                if (confirmedHash !== normalizedHash)
                    throw new StellarTransactionError("RPC returned a different confirmed transaction", normalizedHash);
            }
            if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
                if (!Number.isSafeInteger(result.ledger) || result.ledger < 1)
                    throw new StellarTransactionError("RPC returned an invalid confirmation ledger", normalizedHash);
                return { hash: normalizedHash, ledger: result.ledger };
            }
            if (result.status === rpc.Api.GetTransactionStatus.FAILED)
                throw new StellarTransactionError(`Stellar transaction failed on-chain (${result.resultXdr.result.type})`, normalizedHash);
            if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND)
                throw new StellarTransactionError("Unknown Stellar confirmation status", normalizedHash);
            if (attempt + 1 < maxAttempts)
                await delay(pollIntervalMs);
        }
        throw new StellarTransactionError("Stellar confirmation timed out; look up this hash before submitting again", normalizedHash);
    }

    private async withAccount<T>(address: string, action: () => Promise<T>): Promise<T> {
        if (this.activeAccounts.has(address))
            throw new Error("A Stellar deposit is already in progress for this account");
        this.activeAccounts.add(address);
        try {
            return await action();
        } finally {
            this.activeAccounts.delete(address);
        }
    }

    private async submitStep(
        plan: DepositPlan,
        step: DepositStep,
        signer: StellarWalletSigner,
        maxFeeStroops: bigint,
        previousSequence?: bigint,
    ): Promise<{ hash: string; sequence: bigint }> {
        const prepared = await this.prepare(plan, step, maxFeeStroops);
        const sequence = BigInt(prepared.sequence);
        if (previousSequence !== undefined && sequence <= previousSequence)
            throw new Error("Stellar RPC account sequence has not advanced since approval");
        const recipient = `0x${toHex(plan.burn.hookData.subarray(32, 52))}`;
        await checkHyperCoreTestnetRecipient(recipient, this.fetcher);
        const preparedHash = toHex(prepared.hash());
        const signedXdr = await signer(prepared.toXdr(), { address: prepared.source, networkPassphrase: Networks.TESTNET });
        if (typeof signedXdr !== "string" || !signedXdr)
            throw new Error("Wallet returned no signed transaction");
        let signed: ReturnType<typeof TransactionBuilder.fromXDR>;
        try {
            signed = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
        } catch (cause) {
            throw new Error("Wallet returned invalid transaction XDR", { cause });
        }
        if (!(signed instanceof Transaction) || toHex(signed.hash()) !== preparedHash)
            throw new Error("Wallet changed the prepared transaction");

        const account = Keypair.fromPublicKey(prepared.source);
        const signedHash = signed.hash();
        if (!signed.signatures.some((signature) =>
            toHex(signature.hint.value) === toHex(account.signatureHint()) && account.verify(signedHash, signature.signature)
        ))
            throw new Error("Wallet did not sign for the source account on Stellar testnet");

        let result: Awaited<ReturnType<StellarTransactionRpc["sendTransaction"]>>;
        try {
            result = await this.transactionRpc.sendTransaction(signed);
        } catch (cause) {
            throw new StellarTransactionError("Stellar submission outcome is unknown; look up this hash before submitting again", preparedHash, { cause });
        }
        if (typeof result.hash !== "string" || result.hash.toLowerCase() !== preparedHash)
            throw new StellarTransactionError("RPC returned a different submission hash", preparedHash);
        if (result.status === "PENDING" || result.status === "DUPLICATE")
            return { hash: preparedHash, sequence };
        if (result.status === "ERROR") {
            const reason = result.errorResult?.result.type ?? "unknown reason";
            throw new StellarTransactionError(`Stellar RPC rejected the transaction (${reason})`, preparedHash);
        }
        throw new StellarTransactionError(`Stellar RPC did not accept the transaction (${result.status})`, preparedHash);
    }
}

function validateConfirmationOptions(options: StellarConfirmationOptions): Required<StellarConfirmationOptions> {
    const maxAttempts = options.maxAttempts ?? 30;
    const pollIntervalMs = options.pollIntervalMs ?? 2_000;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 120)
        throw new Error("Stellar confirmation attempts must be between 1 and 120");
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0 || pollIntervalMs > 10_000)
        throw new Error("Stellar confirmation polling interval must be between 0 and 10000 ms");
    return { maxAttempts, pollIntervalMs };
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function toHex(bytes: Uint8Array): string {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
