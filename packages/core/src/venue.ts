import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import type { OrderAction, PerpMarket } from "./hyperliquid.js";
import { maintenanceMarginRate } from "./hyperliquid.js";
export interface VenueSnapshot {
    market: PerpMarket;
    markPx: number;
    hourlyFunding: number;
    accountValue: number;
    positionSize: number;
    mmr: number;
}
export interface OrderResult {
    ok: boolean;
    statuses: unknown[];
}
export interface Venue {
    snapshot(user: `0x${string}`, coin: string): Promise<VenueSnapshot>;
    submit(action: OrderAction): Promise<OrderResult>;
}
type InfoLike = Pick<InfoClient, "metaAndAssetCtxs" | "clearinghouseState">;
type ExchangeLike = Pick<ExchangeClient, "order">;
export class HyperliquidVenue implements Venue {
    constructor(private readonly info: InfoLike, private readonly exchange: ExchangeLike) { }
    async snapshot(user: `0x${string}`, coin: string): Promise<VenueSnapshot> {
        const [[meta, ctxs], state] = await Promise.all([
            this.info.metaAndAssetCtxs(),
            this.info.clearinghouseState({ user }),
        ]);
        const assetId = meta.universe.findIndex((u) => u.name === coin);
        const u = meta.universe[assetId];
        const ctx = ctxs[assetId];
        if (assetId < 0 || !u || !ctx)
            throw new Error(`Unknown market: ${coin}`);
        if (u.isDelisted)
            throw new Error(`Market is delisted: ${coin}`);
        const pos = state.assetPositions.find((p) => p.position.coin === coin);
        const market: PerpMarket = { assetId, coin, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage };
        return {
            market,
            markPx: toNumber(ctx.markPx, "markPx"),
            hourlyFunding: toNumber(ctx.funding, "funding"),
            accountValue: toNumber(state.marginSummary.accountValue, "accountValue"),
            positionSize: pos ? toNumber(pos.position.szi, "szi") : 0,
            mmr: maintenanceMarginRate(u.maxLeverage),
        };
    }
    async submit(action: OrderAction): Promise<OrderResult> {
        const { orders, grouping, builder } = action;
        const params = (builder ? { orders, grouping, builder } : { orders, grouping }) as Parameters<ExchangeLike["order"]>[0];
        const res = await this.exchange.order(params);
        return { ok: true, statuses: res.response.data.statuses };
    }
}
function toNumber(s: string, field: string): number {
    const n = Number(s);
    if (!Number.isFinite(n))
        throw new Error(`Venue returned a non-numeric ${field}: ${s}`);
    return n;
}
