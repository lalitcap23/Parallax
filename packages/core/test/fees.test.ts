import { describe, expect, it } from "vitest";
import { aggregatePartnerPayouts, builderFeeOnNotional, percentToTenthBps, splitFee, tenthBpsToPercent, } from "../src/fees.js";
import { formatUnits, parseUnits, ceilDiv } from "../src/decimal.js";
describe("decimal", () => {
    it("parses and formats exactly", () => {
        expect(parseUnits("5", 7)).toBe(50000000n);
        expect(parseUnits("0.0000001", 7)).toBe(1n);
        expect(parseUnits("12.5", 6)).toBe(12500000n);
        expect(formatUnits(50000000n, 7)).toBe("5");
        expect(formatUnits(12500001n, 6)).toBe("12.500001");
        expect(formatUnits(-1n, 2)).toBe("-0.01");
    });
    it("rejects bad input", () => {
        expect(() => parseUnits("1.23", 1)).toThrow();
        expect(() => parseUnits("-1", 6)).toThrow();
        expect(() => parseUnits("1e5", 6)).toThrow();
        expect(() => parseUnits("", 6)).toThrow();
    });
    it("ceilDiv", () => {
        expect(ceilDiv(10n, 3n)).toBe(4n);
        expect(ceilDiv(9n, 3n)).toBe(3n);
        expect(ceilDiv(0n, 3n)).toBe(0n);
        expect(() => ceilDiv(1n, 0n)).toThrow();
    });
});
describe("builder fee units (tenths of a basis point)", () => {
    it("converts to the percent string approveBuilderFee expects", () => {
        expect(tenthBpsToPercent(50)).toBe("0.05%");
        expect(tenthBpsToPercent(1)).toBe("0.001%");
        expect(tenthBpsToPercent(10)).toBe("0.01%");
        expect(tenthBpsToPercent(100)).toBe("0.1%");
        expect(tenthBpsToPercent(0)).toBe("0%");
    });
    it("round-trips", () => {
        for (let f = 0; f <= 100; f++)
            expect(percentToTenthBps(tenthBpsToPercent(f))).toBe(f);
    });
    it("enforces the perps cap of 0.1% and integer units", () => {
        expect(() => tenthBpsToPercent(101)).toThrow();
        expect(() => tenthBpsToPercent(-1)).toThrow();
        expect(() => tenthBpsToPercent(2.5)).toThrow();
        expect(() => percentToTenthBps("0.2%")).toThrow();
        expect(() => percentToTenthBps("0.0005%")).toThrow();
        expect(tenthBpsToPercent(1000, "spot")).toBe("1%");
    });
    it("fee on notional: a $1,000 trade at 0.05% earns $0.50", () => {
        expect(builderFeeOnNotional(parseUnits("1000", 6), 50)).toBe(parseUnits("0.5", 6));
        expect(builderFeeOnNotional(1n, 50)).toBe(0n);
    });
});
describe("partner split", () => {
    it("parts always sum to the fee; partner rounds down", () => {
        for (const fee of [0n, 1n, 7n, 999999n, 123456789n]) {
            for (const bps of [0, 1, 3000, 3500, 4000, 10000]) {
                const { partner, protocol } = splitFee(fee, bps);
                expect(partner + protocol).toBe(fee);
                expect(partner).toBe((fee * BigInt(bps)) / 10000n);
            }
        }
        expect(() => splitFee(1n, 10001)).toThrow();
        expect(() => splitFee(-1n, 100)).toThrow();
    });
    it("aggregates per partner before splitting", () => {
        const payouts = aggregatePartnerPayouts([
            { partnerPayout: "A", fee: 3n },
            { partnerPayout: "A", fee: 3n },
            { partnerPayout: "B", fee: 1n },
        ], 5000);
        expect(payouts.get("A")).toBe(3n);
        expect(payouts.has("B")).toBe(false);
    });
});
