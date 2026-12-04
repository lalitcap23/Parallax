export interface ShieldConfig {
    leverage: number;
    rebalanceBand: number;
    minOrderUsd: number;
    warnUsage: number;
    reduceUsage: number;
    reduceTargetUsage: number;
}
export const DEFAULT_SHIELD_CONFIG: ShieldConfig = {
    leverage: 2,
    rebalanceBand: 0.05,
    minOrderUsd: 10,
    warnUsage: 0.75,
    reduceUsage: 0.9,
    reduceTargetUsage: 0.6,
};
export interface ShieldState {
    xlmBalance: number;
    shortSize: number;
    markPx: number;
    accountValue: number;
    mmr: number;
    enabled: boolean;
}
export type ShieldAction = {
    kind: "none";
    reason: string;
} | {
    kind: "open";
    size: number;
    marginNeededUsd: number;
} | {
    kind: "increase";
    delta: number;
    marginNeededUsd: number;
} | {
    kind: "decrease";
    delta: number;
    reason: "balance_down";
} | {
    kind: "auto_reduce";
    delta: number;
    usage: number;
} | {
    kind: "request_top_up";
    usage: number;
    topUpUsd: number;
} | {
    kind: "close";
    size: number;
};
export function validateConfig(c: ShieldConfig): void {
    const ok = c.leverage >= 1 &&
        c.rebalanceBand > 0 && c.rebalanceBand < 1 &&
        c.minOrderUsd >= 0 &&
        0 < c.reduceTargetUsage && c.reduceTargetUsage < c.warnUsage && c.warnUsage < c.reduceUsage && c.reduceUsage < 1;
    if (!ok)
        throw new Error("Invalid Shield config: need 0 < reduceTarget < warn < reduce < 1, leverage >= 1");
}
export function marginUsage(size: number, markPx: number, mmr: number, accountValue: number): number {
    if (size <= 0)
        return 0;
    if (accountValue <= 0)
        return Infinity;
    return (size * markPx * mmr) / accountValue;
}
export function shortLiquidationPrice(size: number, markPx: number, mmr: number, accountValue: number): number | null {
    if (size <= 0)
        return null;
    return (accountValue + size * markPx) / (size * (1 + mmr));
}
export function shortFundingPerHour(size: number, markPx: number, hourlyFundingRate: number): number {
    return size * markPx * hourlyFundingRate;
}
export function annualizeHourlyRate(hourlyRate: number): number {
    return hourlyRate * 24 * 365;
}
export function hedgeScenario(xlm: number, shortSize: number, entryPx: number, movePct: number) {
    const newPx = entryPx * (1 + movePct);
    const holding = xlm * newPx;
    const hedgePnl = shortSize * (entryPx - newPx);
    return { price: newPx, holding, hedgePnl, total: holding + hedgePnl };
}
export function roundUpCents(usd: number): number {
    return Math.ceil(Math.round(usd * 1e6) / 1e4) / 100;
}
export function decide(state: ShieldState, config: ShieldConfig = DEFAULT_SHIELD_CONFIG): ShieldAction {
    validateConfig(config);
    const { xlmBalance, shortSize, markPx, accountValue, mmr } = state;
    if (!(markPx > 0) || !Number.isFinite(markPx))
        throw new Error(`Invalid mark price: ${markPx}`);
    if (xlmBalance < 0 || shortSize < 0)
        throw new Error("Balances and sizes must be >= 0");
    if (!(mmr > 0 && mmr < 1))
        throw new Error(`Invalid maintenance margin rate: ${mmr}`);
    if (!state.enabled) {
        return shortSize > 0 ? { kind: "close", size: shortSize } : { kind: "none", reason: "disabled" };
    }
    const usage = marginUsage(shortSize, markPx, mmr, accountValue);
    if (usage >= config.reduceUsage) {
        const safeSize = accountValue > 0 ? (config.reduceTargetUsage * accountValue) / (markPx * mmr) : 0;
        const delta = Math.min(shortSize, shortSize - safeSize);
        return { kind: "auto_reduce", delta: Math.max(delta, 0), usage };
    }
    if (usage >= config.warnUsage) {
        const targetValue = (shortSize * markPx * mmr) / config.reduceTargetUsage;
        return { kind: "request_top_up", usage, topUpUsd: roundUpCents(Math.max(targetValue - accountValue, 0)) };
    }
    const target = xlmBalance;
    const diff = target - shortSize;
    const diffUsd = Math.abs(diff) * markPx;
    if (shortSize === 0) {
        if (target * markPx < config.minOrderUsd)
            return { kind: "none", reason: "below_min_order" };
        const marginNeededUsd = roundUpCents(Math.max((target * markPx) / config.leverage - accountValue, 0));
        return { kind: "open", size: target, marginNeededUsd };
    }
    if (target === 0)
        return { kind: "close", size: shortSize };
    const drift = Math.abs(diff) / target;
    if (drift <= config.rebalanceBand || diffUsd < config.minOrderUsd) {
        return { kind: "none", reason: "within_band" };
    }
    if (diff > 0) {
        const newNotional = target * markPx;
        const marginNeededUsd = roundUpCents(Math.max(newNotional / config.leverage - accountValue, 0));
        return { kind: "increase", delta: diff, marginNeededUsd };
    }
    return { kind: "decrease", delta: -diff, reason: "balance_down" };
}
