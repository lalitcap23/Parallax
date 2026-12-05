import { formatSize } from "@nktkas/hyperliquid/utils";
import { buildMarketOrder, type BuilderConfig } from "./hyperliquid.js";
import { decide, DEFAULT_SHIELD_CONFIG, type ShieldAction, type ShieldConfig } from "./shield.js";
import type { OrderResult, Venue } from "./venue.js";
export interface ShieldUser {
    tradingAccount: `0x${string}`;
    enabled: boolean;
}
export interface ShieldDeps {
    venue: Venue;
    getXlmBalance: (user: ShieldUser) => Promise<number>;
    builder: BuilderConfig;
    config?: ShieldConfig;
    coin?: string;
}
export type TickOutcome = {
    status: "idle";
    action: ShieldAction;
} | {
    status: "needs_deposit";
    action: ShieldAction;
    amountUsd: number;
} | {
    status: "needs_top_up";
    action: ShieldAction;
    amountUsd: number;
} | {
    status: "submitted";
    action: ShieldAction;
    side: "sell" | "buy";
    size: string;
    result: OrderResult;
} | {
    status: "skipped_dust";
    action: ShieldAction;
};
export async function runShieldTick(user: ShieldUser, deps: ShieldDeps): Promise<TickOutcome> {
    const coin = deps.coin ?? "XLM";
    const config = deps.config ?? DEFAULT_SHIELD_CONFIG;
    const [snap, xlmBalance] = await Promise.all([
        deps.venue.snapshot(user.tradingAccount, coin),
        deps.getXlmBalance(user),
    ]);
    if (snap.positionSize > 0) {
        throw new Error("Trading account holds a long XLM position; Shield must run in a dedicated sub-account");
    }
    const action = decide({
        xlmBalance,
        shortSize: -snap.positionSize,
        markPx: snap.markPx,
        accountValue: snap.accountValue,
        mmr: snap.mmr,
        enabled: user.enabled,
    }, config);
    switch (action.kind) {
        case "none":
            return { status: "idle", action };
        case "request_top_up":
            return { status: "needs_top_up", action, amountUsd: action.topUpUsd };
        case "open":
        case "increase": {
            if (action.marginNeededUsd > 0) {
                return { status: "needs_deposit", action, amountUsd: action.marginNeededUsd };
            }
            const size = action.kind === "open" ? action.size : action.delta;
            return submit(action, "sell", size, false, snap.market, snap.markPx, deps.builder, deps.venue);
        }
        case "decrease":
        case "auto_reduce":
            return submit(action, "buy", action.delta, true, snap.market, snap.markPx, deps.builder, deps.venue);
        case "close":
            return submit(action, "buy", action.size, true, snap.market, snap.markPx, deps.builder, deps.venue);
    }
}
async function submit(action: ShieldAction, side: "sell" | "buy", rawSize: number, reduceOnly: boolean, market: Parameters<typeof buildMarketOrder>[0]["market"], mid: number, builder: BuilderConfig, venue: Venue): Promise<TickOutcome> {
    let size: string;
    try {
        size = formatSize(rawSize, market.szDecimals);
    }
    catch {
        return { status: "skipped_dust", action };
    }
    const order = buildMarketOrder({ market, isBuy: side === "buy", size, mid, reduceOnly, builder });
    const result = await venue.submit(order);
    return { status: "submitted", action, side, size, result };
}
