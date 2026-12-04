import { describe, expect, it } from "vitest";
import * as v from "valibot";
import { ApproveBuilderFeeRequest, OrderRequest } from "@nktkas/hyperliquid/api/exchange";
import { buildApproveBuilderFee, buildMarketOrder, maintenanceMarginRate, slippagePrice, type PerpMarket, } from "../src/hyperliquid.js";
const XLM: PerpMarket = { assetId: 27, coin: "XLM", szDecimals: 0, maxLeverage: 5 };
const BTC: PerpMarket = { assetId: 0, coin: "BTC", szDecimals: 5, maxLeverage: 40 };
const BUILDER = { address: "0xABCDEF0123456789abcdef0123456789ABCDEF01", fee: 50 };
const orderActionSchema = OrderRequest.entries.action;
const approveActionSchema = ApproveBuilderFeeRequest.entries.action;
describe("market orders", () => {
    it("builds a valid IOC order with the builder code (validated by the SDK schema)", () => {
        const action = buildMarketOrder({ market: BTC, isBuy: true, size: "0.0123456789", mid: 97123.45, builder: BUILDER });
        expect(() => v.parse(orderActionSchema, action)).not.toThrow();
        expect(action.grouping).toBe("na");
        expect(action.builder).toEqual({ b: BUILDER.address.toLowerCase(), f: 50 });
        const o = action.orders[0]!;
        expect(o.s).toBe("0.01234");
        expect(o.t).toEqual({ limit: { tif: "Ioc" } });
        expect(Number(o.p)).toBeGreaterThan(97123.45);
    });
    it("pairs an entry with a reduce-only stop-loss on the opposite side", () => {
        const action = buildMarketOrder({
            market: XLM, isBuy: false, size: 10000, mid: 0.17, stopLossPx: 0.2, builder: BUILDER,
        });
        expect(() => v.parse(orderActionSchema, action)).not.toThrow();
        expect(action.grouping).toBe("normalTpsl");
        const [entry, stop] = action.orders;
        expect(entry!.b).toBe(false);
        expect(Number(entry!.p)).toBeLessThan(0.17);
        expect(stop!.b).toBe(true);
        expect(stop!.r).toBe(true);
        expect(stop!.s).toBe("10000");
        expect(stop!.t).toEqual({ trigger: { isMarket: true, triggerPx: "0.2", tpsl: "sl" } });
    });
    it("rejects a stop-loss on the wrong side and bad builder settings", () => {
        expect(() => buildMarketOrder({ market: XLM, isBuy: true, size: 10, mid: 0.17, stopLossPx: 0.18, builder: BUILDER })).toThrow();
        expect(() => buildMarketOrder({ market: XLM, isBuy: false, size: 10, mid: 0.17, stopLossPx: 0.16, builder: BUILDER })).toThrow();
        expect(() => buildMarketOrder({ market: XLM, isBuy: true, size: 10, mid: 0.17, builder: { ...BUILDER, fee: 101 } })).toThrow();
        expect(() => buildMarketOrder({ market: XLM, isBuy: true, size: 10, mid: 0.17, builder: { ...BUILDER, address: "0x12" } })).toThrow();
        expect(() => buildMarketOrder({ market: XLM, isBuy: true, size: 0.4, mid: 0.17, builder: BUILDER })).toThrow();
    });
    it("slippage bounds", () => {
        expect(slippagePrice(100, true, 0.03)).toBeCloseTo(103);
        expect(slippagePrice(100, false, 0.03)).toBeCloseTo(97);
        expect(() => slippagePrice(0, true)).toThrow();
        expect(() => slippagePrice(100, true, 0.6)).toThrow();
    });
});
describe("approveBuilderFee", () => {
    it("produces a payload the SDK schema accepts", () => {
        const fields = buildApproveBuilderFee(BUILDER);
        expect(fields).toEqual({ builder: BUILDER.address.toLowerCase(), maxFeeRate: "0.05%" });
        const action = {
            type: "approveBuilderFee",
            signatureChainId: "0x66eee",
            hyperliquidChain: "Testnet",
            nonce: Date.now(),
            ...fields,
        };
        expect(() => v.parse(approveActionSchema, action)).not.toThrow();
    });
});
describe("margin", () => {
    it("maintenance margin is half the initial margin at max leverage", () => {
        expect(maintenanceMarginRate(5)).toBeCloseTo(0.1);
        expect(maintenanceMarginRate(40)).toBeCloseTo(0.0125);
        expect(() => maintenanceMarginRate(0)).toThrow();
    });
});
