import { describe, expect, it, vi } from "vitest";
import { getCctpDepositStatus } from "../src/index.js";

const burnHash = "a".repeat(64);
const forwardTxHash = `0x${"b".repeat(64)}`;
const sourceTxHash = `0x${burnHash}`;
const message = {
    cctpVersion: 2,
    status: "complete",
    decodedMessage: { sourceDomain: "27", destinationDomain: "19" },
};

function iris(messages: unknown[], sourceHash = sourceTxHash) {
    return vi.fn<typeof fetch>(async () => Response.json({ messages, sourceTxHash: sourceHash }));
}

describe("Circle Iris deposit tracking", () => {
    it("queries Stellar testnet by burn transaction hash and handles pre-indexing", async () => {
        const fetcher = iris([]);
        await expect(getCctpDepositStatus(burnHash.toUpperCase(), { fetcher })).resolves.toEqual({ burnHash, status: "not_indexed" });
        expect(fetcher.mock.calls[0]?.[0].toString()).toBe(`https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${sourceTxHash}`);
        const notFound: typeof fetch = async () => new Response(null, { status: 404 });
        await expect(getCctpDepositStatus(burnHash, { fetcher: notFound })).resolves.toMatchObject({ status: "not_indexed" });
    });

    it("distinguishes attestation, forwarding and forwarding failure", async () => {
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, status: "pending_confirmations", decodedMessage: null }]) })).resolves.toMatchObject({ status: "pending_attestation" });
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([message]) })).resolves.toMatchObject({ status: "attested" });
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, forwardState: "SENT" }]) })).resolves.toMatchObject({ status: "forwarding", forwardState: "SENT" });
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, forwardState: "CONFIRMED", forwardTxHash }]) })).resolves.toMatchObject({ status: "forwarded", forwardTxHash });
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, forwardState: "FAILED" }]) })).resolves.toMatchObject({ status: "forwarding_failed" });
    });

    it("rejects malformed or mismatched Iris records", async () => {
        const httpError: typeof fetch = async () => new Response(null, { status: 503 });
        await expect(getCctpDepositStatus(burnHash, { fetcher: httpError })).rejects.toThrow("HTTP 503");
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([message], forwardTxHash) })).rejects.toThrow("different source");
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, decodedMessage: { sourceDomain: 27, destinationDomain: 3 } }]) })).rejects.toThrow("does not match");
        await expect(getCctpDepositStatus(burnHash, { fetcher: iris([{ ...message, forwardState: "COMPLETE" }]) })).rejects.toThrow("omitted the confirmed forwarding hash");
    });
});
