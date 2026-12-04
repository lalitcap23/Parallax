import { describe, expect, it } from "vitest";
import { DEFAULT_SHIELD_CONFIG, annualizeHourlyRate, decide, hedgeScenario, marginUsage, shortFundingPerHour, shortLiquidationPrice, validateConfig, type ShieldState, } from "../src/shield.js";
const base: ShieldState = {
    xlmBalance: 10000,
    shortSize: 10000,
    markPx: 0.17,
    accountValue: 850,
    mmr: 0.1,
    enabled: true,
};
describe("hedge outcome (proposal example: 10,000 XLM at $0.17)", () => {
    it.each([-0.3, 0, 0.3])("total stays $1,700 for a %s move", (move) => {
        const s = hedgeScenario(10000, 10000, 0.17, move);
        expect(s.total).toBeCloseTo(1700, 6);
    });
    it("matches the worked numbers", () => {
        const down = hedgeScenario(10000, 10000, 0.17, -0.3);
        expect(down.holding).toBeCloseTo(1190, 6);
        expect(down.hedgePnl).toBeCloseTo(510, 6);
    });
});
describe("decide", () => {
    it("opens a hedge sized to the balance and asks for 2x margin", () => {
        const a = decide({ ...base, shortSize: 0, accountValue: 0 });
        expect(a).toEqual({ kind: "open", size: 10000, marginNeededUsd: 850 });
    });
    it("does nothing inside the rebalance band", () => {
        expect(decide({ ...base, xlmBalance: 10400 }).kind).toBe("none");
    });
    it("increases or decreases outside the band", () => {
        const up = decide({ ...base, xlmBalance: 12000 });
        expect(up.kind).toBe("increase");
        if (up.kind === "increase") {
            expect(up.delta).toBe(2000);
            expect(up.marginNeededUsd).toBe(170);
        }
        const down = decide({ ...base, xlmBalance: 8000 });
        expect(down).toEqual({ kind: "decrease", delta: 2000, reason: "balance_down" });
    });
    it("closes when the balance goes to zero or Shield is switched off", () => {
        expect(decide({ ...base, xlmBalance: 0 })).toEqual({ kind: "close", size: 10000 });
        expect(decide({ ...base, enabled: false })).toEqual({ kind: "close", size: 10000 });
        expect(decide({ ...base, enabled: false, shortSize: 0 }).kind).toBe("none");
    });
    it("ignores dust below the minimum order size", () => {
        expect(decide({ ...base, xlmBalance: 50, shortSize: 0, accountValue: 0 }).kind).toBe("none");
    });
    it("requests a top-up at 75% margin usage", () => {
        const a = decide({ ...base, accountValue: 200 });
        expect(a.kind).toBe("request_top_up");
        if (a.kind === "request_top_up") {
            expect(a.usage).toBeCloseTo(0.85, 9);
            expect(a.topUpUsd).toBe(83.34);
        }
    });
    it("auto-reduces at 90% usage down to 60%, before anything else", () => {
        const a = decide({ ...base, accountValue: 180, xlmBalance: 20000 });
        expect(a.kind).toBe("auto_reduce");
        if (a.kind === "auto_reduce") {
            const remaining = 10000 - a.delta;
            expect(marginUsage(remaining, 0.17, 0.1, 180)).toBeCloseTo(0.6, 9);
        }
    });
    it("validates inputs and config", () => {
        expect(() => decide({ ...base, markPx: 0 })).toThrow();
        expect(() => decide({ ...base, mmr: 0 })).toThrow();
        expect(() => decide({ ...base, xlmBalance: -1 })).toThrow();
        expect(() => validateConfig({ ...DEFAULT_SHIELD_CONFIG, warnUsage: 0.95 })).toThrow();
        expect(() => validateConfig(DEFAULT_SHIELD_CONFIG)).not.toThrow();
    });
});
describe("roundUpCents", () => {
    it("rounds up to the cent without float noise", async () => {
        const { roundUpCents } = await import("../src/shield.js");
        expect(roundUpCents(850.0000000000001)).toBe(850);
        expect(roundUpCents(83.3333)).toBe(83.34);
        expect(roundUpCents(0.001)).toBe(0.01);
        expect(roundUpCents(0)).toBe(0);
    });
});
describe("margin helpers", () => {
    it("at the liquidation price, equity equals maintenance margin", () => {
        const { shortSize: size, markPx: mark, mmr, accountValue: av } = base;
        const liq = shortLiquidationPrice(size, mark, mmr, av)!;
        const equityAtLiq = av + size * (mark - liq);
        expect(equityAtLiq).toBeCloseTo(size * liq * mmr, 9);
        expect(liq).toBeGreaterThan(mark);
        expect(shortLiquidationPrice(0, mark, mmr, av)).toBeNull();
    });
    it("usage edge cases", () => {
        expect(marginUsage(0, 1, 0.1, 0)).toBe(0);
        expect(marginUsage(1, 1, 0.1, 0)).toBe(Infinity);
    });
    it("funding: positive rate pays the short", () => {
        expect(shortFundingPerHour(10000, 0.17, 0.0000125)).toBeCloseTo(0.02125, 9);
        expect(annualizeHourlyRate(0.0000125)).toBeCloseTo(0.1095, 9);
    });
});
