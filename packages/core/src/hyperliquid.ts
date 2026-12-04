import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { assertBuilderFee, tenthBpsToPercent } from "./fees.js";
export type Tif = "Gtc" | "Ioc" | "Alo";
export type Grouping = "na" | "normalTpsl" | "positionTpsl";
export interface OrderWire {
    a: number;
    b: boolean;
    p: string;
    s: string;
    r: boolean;
    t: {
        limit: {
            tif: Tif;
        };
    } | {
        trigger: {
            isMarket: boolean;
            triggerPx: string;
            tpsl: "tp" | "sl";
        };
    };
    c?: `0x${string}`;
}
export interface OrderAction {
    type: "order";
    orders: OrderWire[];
    grouping: Grouping;
    builder?: {
        b: `0x${string}`;
        f: number;
    };
}
export interface BuilderConfig {
    address: string;
    fee: number;
}
export interface PerpMarket {
    assetId: number;
    coin: string;
    szDecimals: number;
    maxLeverage: number;
}
export const DEFAULT_SLIPPAGE = 0.03;
export function slippagePrice(mid: number, isBuy: boolean, slippage = DEFAULT_SLIPPAGE): number {
    if (!(mid > 0) || !Number.isFinite(mid))
        throw new Error(`Invalid mid price: ${mid}`);
    if (!(slippage > 0 && slippage < 0.5))
        throw new Error(`Slippage must be in (0, 0.5), got ${slippage}`);
    return isBuy ? mid * (1 + slippage) : mid * (1 - slippage);
}
function builderField(cfg: BuilderConfig): {
    b: `0x${string}`;
    f: number;
} {
    if (!/^0x[0-9a-fA-F]{40}$/.test(cfg.address))
        throw new Error(`Invalid builder address: ${cfg.address}`);
    assertBuilderFee(cfg.fee, "perps");
    return { b: cfg.address.toLowerCase() as `0x${string}`, f: cfg.fee };
}
export interface MarketOrderParams {
    market: PerpMarket;
    isBuy: boolean;
    size: number | string;
    mid: number;
    reduceOnly?: boolean;
    slippage?: number;
    stopLossPx?: number;
    builder: BuilderConfig;
}
export function buildMarketOrder(p: MarketOrderParams): OrderAction {
    const { market, isBuy } = p;
    const size = formatSize(p.size, market.szDecimals);
    const px = formatPrice(slippagePrice(p.mid, isBuy, p.slippage), market.szDecimals);
    const entry: OrderWire = {
        a: market.assetId,
        b: isBuy,
        p: px,
        s: size,
        r: p.reduceOnly ?? false,
        t: { limit: { tif: "Ioc" } },
    };
    const orders: OrderWire[] = [entry];
    if (p.stopLossPx !== undefined) {
        if (p.reduceOnly)
            throw new Error("A reduce-only order cannot carry a stop-loss");
        if (isBuy ? p.stopLossPx >= p.mid : p.stopLossPx <= p.mid) {
            throw new Error("Stop-loss must be below the market for longs and above it for shorts");
        }
        const triggerPx = formatPrice(p.stopLossPx, market.szDecimals);
        const stopLimit = formatPrice(slippagePrice(p.stopLossPx, !isBuy, p.slippage), market.szDecimals);
        orders.push({
            a: market.assetId,
            b: !isBuy,
            p: stopLimit,
            s: size,
            r: true,
            t: { trigger: { isMarket: true, triggerPx, tpsl: "sl" } },
        });
    }
    return {
        type: "order",
        orders,
        grouping: orders.length > 1 ? "normalTpsl" : "na",
        builder: builderField(p.builder),
    };
}
export function buildApproveBuilderFee(cfg: BuilderConfig): {
    builder: `0x${string}`;
    maxFeeRate: `${string}%`;
} {
    const { b, f } = builderField(cfg);
    return { builder: b, maxFeeRate: tenthBpsToPercent(f) };
}
export function maintenanceMarginRate(maxLeverage: number): number {
    if (!(maxLeverage >= 1))
        throw new Error(`Invalid max leverage: ${maxLeverage}`);
    return 1 / (2 * maxLeverage);
}
