import { CCTP_DOMAIN, IRIS_API } from "@parallax/core";

const HASH_PATTERN = /^(?:0x)?([0-9a-f]{64})$/i;

export type CctpForwardState = "PENDING" | "SENT" | "CONFIRMED" | "COMPLETE" | "FAILED";

export interface CctpDepositStatus {
    burnHash: string;
    status: "not_indexed" | "pending_attestation" | "attested" | "forwarding" | "forwarded" | "forwarding_failed";
    forwardState?: CctpForwardState;
    forwardTxHash?: string;
}

export interface CctpStatusOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
}

export async function getCctpDepositStatus(burnHash: string, options: CctpStatusOptions = {}): Promise<CctpDepositStatus> {
    const hash = normalizeHash(burnHash);
    if (!hash)
        throw new Error("Invalid Stellar burn transaction hash");
    const url = new URL(`${IRIS_API.testnet}/v2/messages/${CCTP_DOMAIN.stellar}`);
    url.searchParams.set("transactionHash", `0x${hash}`);
    const timeout = AbortSignal.timeout(10_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await (options.fetcher ?? fetch)(url, { signal });
    if (response.status === 404)
        return { burnHash: hash, status: "not_indexed" };
    if (!response.ok)
        throw new Error(`Circle Iris status request failed (HTTP ${response.status})`);

    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.messages))
        throw new Error("Invalid Circle Iris messages response");
    if ((body.sourceTxHash != null || body.messages.length > 0) && normalizeHash(body.sourceTxHash) !== hash)
        throw new Error("Circle Iris returned a different source transaction hash");
    if (body.messages.length === 0)
        return { burnHash: hash, status: "not_indexed" };
    const message: unknown = body.messages[0];
    if (body.messages.length !== 1 || !isRecord(message))
        throw new Error("Expected one CCTP V2 message for the burn");
    const decoded = message.decodedMessage;
    if (decoded != null && (!isRecord(decoded)
        || !matchesDomain(decoded.sourceDomain, CCTP_DOMAIN.stellar)
        || !matchesDomain(decoded.destinationDomain, CCTP_DOMAIN.hyperEvm)))
        throw new Error("Circle Iris message does not match the Stellar to HyperEVM route");

    if (message.status === "pending_confirmations" && (message.cctpVersion == null || message.cctpVersion === 2))
        return { burnHash: hash, status: "pending_attestation" };
    if (message.status !== "complete" || message.cctpVersion !== 2 || decoded == null)
        throw new Error("Invalid Circle Iris attestation status");

    const forwardState = message.forwardState;
    const details: Pick<CctpDepositStatus, "forwardState" | "forwardTxHash"> = {};
    if (message.forwardTxHash != null) {
        const forwardHash = normalizeHash(message.forwardTxHash);
        if (!forwardHash)
            throw new Error("Circle Iris returned an invalid forwarding hash");
        details.forwardTxHash = `0x${forwardHash}`;
    }
    let status: CctpDepositStatus["status"];
    switch (forwardState) {
        case undefined:
        case null:
            status = "attested";
            break;
        case "PENDING":
        case "SENT":
            status = "forwarding";
            details.forwardState = forwardState;
            break;
        case "CONFIRMED":
        case "COMPLETE":
            if (!details.forwardTxHash)
                throw new Error("Circle Iris omitted the confirmed forwarding hash");
            status = "forwarded";
            details.forwardState = forwardState;
            break;
        case "FAILED":
            status = "forwarding_failed";
            details.forwardState = forwardState;
            break;
        default:
            throw new Error("Unknown Circle Iris forwarding state");
    }
    return { burnHash: hash, status, ...details };
}

function normalizeHash(value: unknown): string | undefined {
    return typeof value === "string" ? HASH_PATTERN.exec(value)?.[1]?.toLowerCase() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesDomain(value: unknown, domain: number): boolean {
    return value === domain || value === String(domain);
}
