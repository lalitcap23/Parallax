const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
export function parseUnits(value: string, decimals: number): bigint {
    assertDecimals(decimals);
    const match = DECIMAL_RE.exec(value.trim());
    if (!match)
        throw new Error(`Invalid decimal amount: "${value}"`);
    const whole = match[1] ?? "0";
    const frac = match[2] ?? "";
    if (frac.length > decimals) {
        throw new Error(`"${value}" has more than ${decimals} decimal places`);
    }
    return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}
export function formatUnits(value: bigint, decimals: number): string {
    assertDecimals(decimals);
    const negative = value < 0n;
    const abs = negative ? -value : value;
    const base = 10n ** BigInt(decimals);
    const whole = abs / base;
    const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
    const body = frac ? `${whole}.${frac}` : `${whole}`;
    return negative ? `-${body}` : body;
}
export function ceilDiv(a: bigint, b: bigint): bigint {
    if (a < 0n || b <= 0n)
        throw new Error("ceilDiv expects a >= 0 and b > 0");
    return (a + b - 1n) / b;
}
function assertDecimals(decimals: number): void {
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
        throw new Error(`Invalid decimals: ${decimals}`);
    }
}
