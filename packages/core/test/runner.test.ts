import { describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import { OrderRequest } from "@nktkas/hyperliquid/api/exchange";
import { runShieldTick, type ShieldUser } from "../src/shieldRunner.js";
import { HyperliquidVenue, type Venue, type VenueSnapshot } from "../src/venue.js";
import type { OrderAction } from "../src/hyperliquid.js";
const USER: ShieldUser = { tradingAccount: "0x1111111111111111111111111111111111111111", enabled: true };
const BUILDER = { address: "0xabcdef0123456789abcdef0123456789abcdef01", fee: 50 };
function fakeVenue(snap: Partial<VenueSnapshot>) {
    const submitted: OrderAction[] = [];
    const venue: Venue = {
        snapshot: async () => ({
            market: { assetId: 27, coin: "XLM", szDecimals: 0, maxLeverage: 5 },
            markPx: 0.17,
            hourlyFunding: 0.0000125,
            accountValue: 850,
            positionSize: -10000,
            mmr: 0.1,
            ...snap,
        }),
        submit: async (a) => {
            submitted.push(a);
            return { ok: true, statuses: [] };
        },
    };
    return { venue, submitted };
}
const deps = (venue: Venue, xlm: number) => ({ venue, builder: BUILDER, getXlmBalance: async () => xlm });
describe("runShieldTick", () => {
    it("does not open a hedge before margin is deposited", async () => {
        const { venue, submitted } = fakeVenue({ positionSize: 0, accountValue: 0 });
        const out = await runShieldTick(USER, deps(venue, 10000));
        expect(out).toMatchObject({ status: "needs_deposit", amountUsd: 850 });
        expect(submitted).toHaveLength(0);
    });
    it("opens a short once funded, with a schema-valid order", async () => {
        const { venue, submitted } = fakeVenue({ positionSize: 0, accountValue: 850 });
        const out = await runShieldTick(USER, deps(venue, 10000));
        expect(out).toMatchObject({ status: "submitted", side: "sell", size: "10000" });
        const order = submitted[0]!;
        expect(() => v.parse(OrderRequest.entries.action, order)).not.toThrow();
        expect(order.orders[0]!.b).toBe(false);
        expect(order.orders[0]!.r).toBe(false);
    });
    it("reduces with reduce-only buys", async () => {
        const { venue, submitted } = fakeVenue({});
        const out = await runShieldTick(USER, deps(venue, 8000));
        expect(out).toMatchObject({ status: "submitted", side: "buy", size: "2000" });
        expect(submitted[0]!.orders[0]!.r).toBe(true);
    });
    it("closes fully when Shield is switched off", async () => {
        const { venue, submitted } = fakeVenue({});
        const out = await runShieldTick({ ...USER, enabled: false }, deps(venue, 10000));
        expect(out).toMatchObject({ status: "submitted", side: "buy", size: "10000" });
        expect(submitted[0]!.orders[0]!.r).toBe(true);
    });
    it("asks for a top-up instead of trading when margin is tight", async () => {
        const { venue, submitted } = fakeVenue({ accountValue: 200 });
        const out = await runShieldTick(USER, deps(venue, 10000));
        expect(out.status).toBe("needs_top_up");
        expect(submitted).toHaveLength(0);
    });
    it("refuses to run on an account holding a long XLM position", async () => {
        const { venue } = fakeVenue({ positionSize: 500 });
        await expect(runShieldTick(USER, deps(venue, 10000))).rejects.toThrow(/sub-account/);
    });
    it("skips orders that truncate to zero", async () => {
        const { venue, submitted } = fakeVenue({ positionSize: -10.6, markPx: 100, accountValue: 1000000 });
        const out = await runShieldTick(USER, deps(venue, 10));
        expect(out.status).toBe("skipped_dust");
        expect(submitted).toHaveLength(0);
    });
});
describe("HyperliquidVenue", () => {
    const info = {
        metaAndAssetCtxs: vi.fn(async () => [
            { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "XLM", szDecimals: 0, maxLeverage: 5 }] },
            [{ markPx: "97000", funding: "0.00001" }, { markPx: "0.17", funding: "0.0000125" }],
        ]),
        clearinghouseState: vi.fn(async () => ({
            marginSummary: { accountValue: "850.5" },
            assetPositions: [{ position: { coin: "XLM", szi: "-10000" } }],
        })),
    };
    const exchange = { order: vi.fn(async () => ({ status: "ok", response: { type: "order", data: { statuses: [{ filled: {} }] } } })) };
    const venue = new HyperliquidVenue(info as never, exchange as never);
    it("maps market data and positions", async () => {
        const s = await venue.snapshot(USER.tradingAccount, "XLM");
        expect(s).toEqual({
            market: { assetId: 1, coin: "XLM", szDecimals: 0, maxLeverage: 5 },
            markPx: 0.17,
            hourlyFunding: 0.0000125,
            accountValue: 850.5,
            positionSize: -10000,
            mmr: 0.1,
        });
        await expect(venue.snapshot(USER.tradingAccount, "DOGE")).rejects.toThrow(/Unknown market/);
    });
    it("submits orders without the action type field", async () => {
        const action: OrderAction = {
            type: "order",
            grouping: "na",
            orders: [{ a: 1, b: true, p: "0.18", s: "10", r: true, t: { limit: { tif: "Ioc" } } }],
            builder: { b: BUILDER.address as `0x${string}`, f: 50 },
        };
        const r = await venue.submit(action);
        expect(r.ok).toBe(true);
        expect(exchange.order).toHaveBeenCalledWith({ orders: action.orders, grouping: "na", builder: action.builder });
    });
});
