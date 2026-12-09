import { Account, BASE_FEE, Contract, Networks, StrKey, Transaction, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { approveToScArgs, buildCctpApprove, buildStellarToHyperCoreDeposit, quoteMaxFee7, toScArgs, type ApproveArgs, type DepositForBurnArgs, type IrisFeeEntry, type Network, } from "@parallax/core";
const MAX_I128 = (1n << 127n) - 1n;
const MAX_U32 = 0xffffffff;
export interface DepositPlan {
    network: Network;
    approval: ApproveArgs;
    burn: DepositForBurnArgs;
    amountRequested7: bigint;
    amountBurned7: bigint;
    dust7: bigint;
}
export interface DepositRequest {
    network: Network;
    stellarAddress: string;
    hyperCoreRecipient: string;
    amount7: bigint;
    feeEntries: readonly IrisFeeEntry[];
    latestLedger: number;
    approvalLifetimeLedgers?: number;
}
export function createDepositPlan(request: DepositRequest): DepositPlan {
    if (request.network !== "testnet")
        throw new Error("Mainnet deposits are disabled pending audit");
    if (typeof request.stellarAddress !== "string" || !StrKey.isValidEd25519PublicKey(request.stellarAddress)) {
        throw new Error("Deposit source must be a Stellar G-address");
    }
    if (typeof request.amount7 !== "bigint" || request.amount7 <= 0n || request.amount7 > MAX_I128)
        throw new Error("Invalid deposit amount");
    if (!Number.isSafeInteger(request.latestLedger) || request.latestLedger < 1) {
        throw new Error("Invalid latest ledger");
    }
    const lifetime = request.approvalLifetimeLedgers ?? 20;
    if (!Number.isSafeInteger(lifetime) || lifetime < 1 || request.latestLedger + lifetime > MAX_U32) {
        throw new Error("Invalid approval lifetime");
    }
    const fee = quoteMaxFee7(request.amount7, request.feeEntries);
    if (fee < 0n || fee > MAX_I128)
        throw new Error("Invalid CCTP fee");
    const burn = buildStellarToHyperCoreDeposit({
        network: request.network,
        caller: request.stellarAddress,
        amount7: request.amount7,
        hyperCoreRecipient: request.hyperCoreRecipient,
        maxFee7: fee,
    });
    const approval = buildCctpApprove(burn, request.network, request.latestLedger + lifetime);
    return {
        network: request.network,
        approval,
        burn,
        amountRequested7: request.amount7,
        amountBurned7: burn.amount,
        dust7: request.amount7 - burn.amount,
    };
}
export interface StellarRpc {
    getNetwork(): Promise<{
        passphrase: string;
    }>;
    getLatestLedger(): Promise<{
        sequence: number;
    }>;
    getAccount(address: string): Promise<Account>;
    prepareTransaction(transaction: Transaction): Promise<Transaction>;
}
export type DepositStep = "approval" | "burn";
export class StellarDepositSdk {
    constructor(private readonly server: StellarRpc) { }
    async prepare(input: DepositPlan, step: DepositStep, maxFeeStroops: bigint): Promise<Transaction> {
        const plan = structuredClone(input);
        if (plan.network !== "testnet")
            throw new Error("Mainnet deposits are disabled pending audit");
        if (step !== "approval" && step !== "burn")
            throw new Error("Invalid deposit step");
        if (typeof maxFeeStroops !== "bigint" || maxFeeStroops < BigInt(BASE_FEE) || maxFeeStroops > BigInt(MAX_U32))
            throw new Error("Fee cap must be between the base fee and u32 maximum");
        validatePlan(plan);
        const network = await this.server.getNetwork();
        if (network.passphrase !== Networks.TESTNET)
            throw new Error("RPC is not on Stellar testnet");
        const ledger = await this.server.getLatestLedger();
        if (!Number.isSafeInteger(ledger.sequence) || ledger.sequence < 1 || ledger.sequence > MAX_U32) {
            throw new Error("RPC returned an invalid latest ledger");
        }
        if (plan.approval.expirationLedger <= ledger.sequence + 2) {
            throw new Error("Approval expires too soon; create a new deposit plan");
        }
        const source = plan.burn.caller;
        const account = await this.server.getAccount(source);
        if (account.accountId() !== source)
            throw new Error("RPC returned a different account");
        const call = step === "approval"
            ? new Contract(plan.approval.contractId).call(plan.approval.method, ...approveToScArgs(plan.approval))
            : new Contract(plan.burn.contractId).call(plan.burn.method, ...toScArgs(plan.burn));
        const transaction = new TransactionBuilder(account, {
            fee: BASE_FEE,
            networkPassphrase: Networks.TESTNET,
        }).addOperation(call).setTimeout(60).build();
        const prepared = await this.server.prepareTransaction(transaction);
        if (!(prepared instanceof Transaction) || typeof prepared.fee !== "string" || !/^\d+$/.test(prepared.fee))
            throw new Error("RPC returned an invalid prepared transaction");
        if (BigInt(prepared.fee) > maxFeeStroops)
            throw new Error("Prepared transaction exceeds fee cap");
        const original = transaction.toEnvelope();
        const result = prepared.toEnvelope();
        if (original.type !== "envelopeTypeTx" || result.type !== "envelopeTypeTx"
            || prepared.networkPassphrase !== Networks.TESTNET || prepared.signatures.length !== 0) {
            throw new Error("RPC changed the prepared transaction");
        }
        const before = original.value.tx;
        const after = result.value.tx;
        const expectedOp = before.operations[0];
        const preparedOp = after.operations[0];
        if (before.sourceAccount.toXdr("base64") !== after.sourceAccount.toXdr("base64")
            || before.seqNum !== after.seqNum
            || before.cond.toXdr("base64") !== after.cond.toXdr("base64")
            || before.memo.toXdr("base64") !== after.memo.toXdr("base64")
            || before.fee > after.fee
            || BigInt(after.fee) !== BigInt(prepared.fee)
            || after.operations.length !== 1
            || expectedOp?.body.type !== "invokeHostFunction"
            || preparedOp?.body.type !== "invokeHostFunction"
            || preparedOp.sourceAccount !== null
            || preparedOp.body.value.auth.some((entry) => entry.credentials.type !== "sorobanCredentialsSourceAccount")
            || expectedOp.body.value.hostFunction.toXdr("base64") !== preparedOp.body.value.hostFunction.toXdr("base64")) {
            throw new Error("RPC changed the prepared transaction");
        }
        return prepared;
    }
}
function validatePlan(plan: DepositPlan): void {
    const burn = plan.burn;
    if (typeof burn.caller !== "string" || !StrKey.isValidEd25519PublicKey(burn.caller))
        throw new Error("Deposit source must be a Stellar G-address");
    if (typeof plan.amountRequested7 !== "bigint" || plan.amountRequested7 <= 0n || plan.amountRequested7 > MAX_I128
        || typeof burn.maxFee !== "bigint" || burn.maxFee < 0n || burn.maxFee > MAX_I128)
        throw new Error("Invalid deposit amount or CCTP fee");
    if (!Number.isSafeInteger(plan.approval.expirationLedger) || plan.approval.expirationLedger < 1
        || plan.approval.expirationLedger > MAX_U32)
        throw new Error("Invalid approval expiration ledger");
    if (!(burn.hookData instanceof Uint8Array))
        throw new Error("Deposit plan has changed");
    const recipient = `0x${Array.from(burn.hookData.slice(32, 52), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    const expected = buildStellarToHyperCoreDeposit({
        network: plan.network,
        caller: burn.caller,
        amount7: plan.amountRequested7,
        hyperCoreRecipient: recipient,
        maxFee7: burn.maxFee,
    });
    const matchesBurn = burn.contractId === expected.contractId
        && burn.method === expected.method
        && burn.amount === expected.amount
        && burn.destinationDomain === expected.destinationDomain
        && burn.burnToken === expected.burnToken
        && burn.minFinalityThreshold === expected.minFinalityThreshold
        && bytesEqual(burn.mintRecipient, expected.mintRecipient)
        && bytesEqual(burn.destinationCaller, expected.destinationCaller)
        && bytesEqual(burn.hookData, expected.hookData)
        && plan.amountBurned7 === burn.amount
        && plan.dust7 === plan.amountRequested7 - burn.amount;
    if (!matchesBurn)
        throw new Error("Deposit plan has changed");
    const approval = buildCctpApprove(expected, plan.network, plan.approval.expirationLedger);
    if (plan.approval.contractId !== approval.contractId
        || plan.approval.method !== approval.method
        || plan.approval.from !== approval.from
        || plan.approval.spender !== approval.spender
        || plan.approval.amount !== approval.amount) {
        throw new Error("Approval does not match burn");
    }
}
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
    return left instanceof Uint8Array && left.length === right.length && left.every((byte, index) => byte === right[index]);
}
export function createStellarRpc(url: string): rpc.Server {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:")
        throw new Error("Stellar RPC URL must use HTTPS");
    return new rpc.Server(parsed.toString(), { timeout: 10_000 });
}
