import { describe, expect, it } from "vitest";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import { CCTP_DOMAIN, HYPEREVM_CCTP_FORWARDER, STELLAR_CCTP, buildStellarToHyperCoreDeposit, encodeHyperCoreHook, evmAddressToBytes32, irisFeeUrl, quoteMaxFee7, stellarUsdcContractId, toScArgs, type IrisFeeEntry, } from "../src/cctp.js";
import { parseUnits } from "../src/decimal.js";
import { toHex } from "../src/merkle.js";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
describe("HyperCore forward hook", () => {
    it("matches Circle's 56-byte layout for perps", () => {
        const h = encodeHyperCoreHook("0xAbCdEf0123456789abcdef0123456789ABCDEF01", "perps");
        expect(h.length).toBe(56);
        expect(new TextDecoder().decode(h.slice(0, 12))).toBe("cctp-forward");
        expect(Array.from(h.slice(12, 24)).every((b) => b === 0)).toBe(true);
        expect(toHex(h.slice(24, 28))).toBe("00000000");
        expect(toHex(h.slice(28, 32))).toBe("00000018");
        expect(toHex(h.slice(32, 52))).toBe("abcdef0123456789abcdef0123456789abcdef01");
        expect(toHex(h.slice(52, 56))).toBe("00000000");
    });
    it("uses uint32 max for spot", () => {
        expect(toHex(encodeHyperCoreHook(RECIPIENT, "spot").slice(52))).toBe("ffffffff");
    });
    it("header equals the Stellar docs' cctp-forward constant", () => {
        expect(toHex(encodeHyperCoreHook(RECIPIENT).slice(0, 28))).toBe("636374702d666f7277617264" + "00".repeat(16));
    });
});
describe("addresses and constants", () => {
    it("left-pads EVM addresses", () => {
        const b = evmAddressToBytes32(RECIPIENT);
        expect(toHex(b)).toBe("00".repeat(12) + "11".repeat(20));
        expect(() => evmAddressToBytes32("0x123")).toThrow();
    });
    it("derives the USDC Stellar Asset Contract IDs", () => {
        expect(stellarUsdcContractId("mainnet")).toBe("CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75");
        expect(stellarUsdcContractId("testnet")).toBe("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    });
    it("uses the documented domains and fee URL", () => {
        expect(CCTP_DOMAIN).toEqual({ stellar: 27, hyperEvm: 19, arbitrum: 3 });
        expect(irisFeeUrl("testnet")).toBe("https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/27/19?forward=true&hyperCoreDeposit=true");
    });
});
describe("max fee quote", () => {
    const entries: IrisFeeEntry[] = [
        { finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 200000, med: 216109, high: 250000 } },
        { finalityThreshold: 2000, minimumFee: 1, forwardFee: { low: 200000, med: 216109, high: 250000 } },
    ];
    it("reproduces Circle's worked example: 10 USDC -> 0.217109 USDC", () => {
        const fee7 = quoteMaxFee7(parseUnits("10", 7), entries);
        expect(fee7).toBe(parseUnits("0.217109", 7));
    });
    it("uses the 2000 threshold entry and rounds fractional bps up", () => {
        const e: IrisFeeEntry[] = [{ finalityThreshold: 2000, minimumFee: 0.5, forwardFee: { low: 0, med: 0, high: 0 } }];
        expect(quoteMaxFee7(parseUnits("3", 7), e)).toBe(1500n);
        expect(quoteMaxFee7(parseUnits("1.000001", 7), e)).toBe(510n);
    });
    it("fails loudly on missing data", () => {
        expect(() => quoteMaxFee7(1n, [{ finalityThreshold: 1000, minimumFee: 1 }])).toThrow(/2000/);
        expect(() => quoteMaxFee7(1n, [{ finalityThreshold: 2000, minimumFee: 1 }])).toThrow(/forwardFee/);
    });
    it("rejects malformed forwarding fees", () => {
        for (const med of [-1, 2.5, NaN, Infinity, 2 ** 53]) {
            const entry = { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 1, med, high: 3 } };
            expect(() => quoteMaxFee7(10000000n, [entry])).toThrow(/forwarding fee/);
        }
    });
});
describe("deposit_for_burn_with_hook args", () => {
    const caller = Keypair.random().publicKey();
    it("targets the forwarder for both mintRecipient and destinationCaller", () => {
        const args = buildStellarToHyperCoreDeposit({
            network: "mainnet",
            caller,
            amount7: parseUnits("25.1234567", 7),
            hyperCoreRecipient: RECIPIENT,
            maxFee7: parseUnits("0.3", 7),
        });
        const fwd = toHex(evmAddressToBytes32(HYPEREVM_CCTP_FORWARDER.mainnet));
        expect(toHex(args.mintRecipient)).toBe(fwd);
        expect(toHex(args.destinationCaller)).toBe(fwd);
        expect(args.contractId).toBe(STELLAR_CCTP.mainnet.tokenMessengerMinter);
        expect(args.destinationDomain).toBe(19);
        expect(args.minFinalityThreshold).toBe(2000);
        expect(args.burnToken).toBe(stellarUsdcContractId("mainnet"));
        expect(args.amount).toBe(parseUnits("25.123456", 7));
    });
    it("rejects amounts that do not cover fees and invalid callers", () => {
        const base = { network: "testnet" as const, caller, hyperCoreRecipient: RECIPIENT };
        expect(() => buildStellarToHyperCoreDeposit({ ...base, amount7: 2000000n, maxFee7: 2000000n })).toThrow();
        expect(() => buildStellarToHyperCoreDeposit({ ...base, amount7: 9n, maxFee7: 0n })).toThrow(/small/);
        expect(() => buildStellarToHyperCoreDeposit({ ...base, caller: "GBAD", amount7: 100000000n, maxFee7: 1n })).toThrow();
    });
    it("caps the testnet burn amount at 1000 USDC", () => {
        const base = { network: "testnet" as const, caller, hyperCoreRecipient: RECIPIENT, maxFee7: 10n };
        expect(buildStellarToHyperCoreDeposit({ ...base, amount7: parseUnits("1000", 7) }).amount).toBe(parseUnits("1000", 7));
        expect(() => buildStellarToHyperCoreDeposit({ ...base, amount7: parseUnits("1000.000001", 7) })).toThrow(/1000 USDC/);
    });
    it("encodes nine ScVals in contract parameter order", () => {
        const args = buildStellarToHyperCoreDeposit({
            network: "testnet",
            caller,
            amount7: parseUnits("5", 7),
            hyperCoreRecipient: RECIPIENT,
            maxFee7: parseUnits("0.25", 7),
        });
        const sc = toScArgs(args);
        expect(sc).toHaveLength(9);
        const decoded = sc.map((val) => xdr.ScVal.fromXDR(val.toXDR("base64"), "base64"));
        const kinds = decoded.map((val) => (val as unknown as {
            type: string;
        }).type);
        expect(kinds).toEqual([
            "scvAddress", "scvI128", "scvU32", "scvBytes", "scvAddress", "scvBytes", "scvI128", "scvU32", "scvBytes",
        ]);
        expect((decoded[2] as unknown as {
            u32: number;
        }).u32).toBe(19);
        const hook = (decoded[8] as unknown as {
            bytes: {
                value: Uint8Array;
            };
        }).bytes.value;
        expect(toHex(hook)).toBe(toHex(args.hookData));
    });
});
describe("approve before burn", () => {
    it("approves exactly the burn amount to the TokenMessengerMinter", async () => {
        const { buildCctpApprove, approveToScArgs } = await import("../src/cctp.js");
        const deposit = buildStellarToHyperCoreDeposit({
            network: "testnet",
            caller: Keypair.random().publicKey(),
            amount7: parseUnits("5.1234567", 7),
            hyperCoreRecipient: RECIPIENT,
            maxFee7: parseUnits("0.25", 7),
        });
        const ap = buildCctpApprove(deposit, "testnet", 1000000);
        expect(ap.spender).toBe(STELLAR_CCTP.testnet.tokenMessengerMinter);
        expect(ap.contractId).toBe(stellarUsdcContractId("testnet"));
        expect(ap.amount).toBe(deposit.amount);
        expect(ap.from).toBe(deposit.caller);
        expect(approveToScArgs(ap)).toHaveLength(4);
        expect(() => buildCctpApprove(deposit, "testnet", 0)).toThrow();
    });
});
