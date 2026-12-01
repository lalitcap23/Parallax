import { parseUnits, formatUnits } from "./decimal.js";
export const BUILDER_FEE_MAX_PERPS = 100;
export const BUILDER_FEE_MAX_SPOT = 1000;
export const DEFAULT_BUILDER_FEE = 50;
export type Market = "perps" | "spot";
export function assertBuilderFee(f: number, market: Market = "perps"): void {
    const cap = market === "perps" ? BUILDER_FEE_MAX_PERPS : BUILDER_FEE_MAX_SPOT;
    if (!Number.isInteger(f) || f < 0 || f > cap) {
        throw new Error(`Builder fee must be an integer in [0, ${cap}] tenths of a bp, got ${f}`);
    }
}
export function tenthBpsToPercent(f: number, market: Market = "perps"): `${string}%` {
    assertBuilderFee(f, market);
    return `${formatUnits(BigInt(f), 3)}%`;
}
export function percentToTenthBps(percent: string, market: Market = "perps"): number {
    const m = /^(\d+(?:\.\d+)?)%$/.exec(percent.trim());
    if (!m || m[1] === undefined)
        throw new Error(`Invalid percent string: "${percent}"`);
    const f = Number(parseUnits(m[1], 3));
    assertBuilderFee(f, market);
    return f;
}
export function builderFeeOnNotional(notional: bigint, f: number): bigint {
    assertBuilderFee(f, "spot");
    if (notional < 0n)
        throw new Error("notional must be >= 0");
    return (notional * BigInt(f)) / 100000n;
}
export function splitFee(fee: bigint, partnerShareBps: number): {
    partner: bigint;
    protocol: bigint;
} {
    if (!Number.isInteger(partnerShareBps) || partnerShareBps < 0 || partnerShareBps > 10000) {
        throw new Error(`partnerShareBps must be an integer in [0, 10000], got ${partnerShareBps}`);
    }
    if (fee < 0n)
        throw new Error("fee must be >= 0");
    const partner = (fee * BigInt(partnerShareBps)) / 10000n;
    return { partner, protocol: fee - partner };
}
export interface AttributedFee {
    partnerPayout: string;
    fee: bigint;
}
export function aggregatePartnerPayouts(fees: readonly AttributedFee[], partnerShareBps: number): Map<string, bigint> {
    const totals = new Map<string, bigint>();
    for (const { partnerPayout, fee } of fees) {
        if (fee < 0n)
            throw new Error("fee must be >= 0");
        totals.set(partnerPayout, (totals.get(partnerPayout) ?? 0n) + fee);
    }
    const payouts = new Map<string, bigint>();
    for (const [addr, total] of totals) {
        const { partner } = splitFee(total, partnerShareBps);
        if (partner > 0n)
            payouts.set(addr, partner);
    }
    return payouts;
}
