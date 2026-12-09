import { Address, Asset, Networks, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { ceilDiv } from "./decimal.js";
export type Network = "mainnet" | "testnet";
export const CCTP_DOMAIN = { stellar: 27, hyperEvm: 19, arbitrum: 3 } as const;
export const STELLAR_MIN_FINALITY_THRESHOLD = 2000;
export const STELLAR_CCTP = {
    mainnet: {
        tokenMessengerMinter: "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
        messageTransmitter: "CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV",
        cctpForwarder: "CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T",
    },
    testnet: {
        tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
        messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
        cctpForwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
    },
} as const;
export const HYPEREVM_CCTP_FORWARDER = {
    mainnet: "0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757",
    testnet: "0x02e39ECb8368b41bF68FF99ff351aC9864e5E2a2",
} as const;
export const STELLAR_USDC_ISSUER = {
    mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
} as const;
export const IRIS_API = {
    mainnet: "https://iris-api.circle.com",
    testnet: "https://iris-api-sandbox.circle.com",
} as const;
export const STELLAR_USDC_DECIMALS = 7;
export function stellarUsdcContractId(network: Network): string {
    const passphrase = network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
    return new Asset("USDC", STELLAR_USDC_ISSUER[network]).contractId(passphrase);
}
export function evmAddressToBytes32(address: string): Uint8Array {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address))
        throw new Error(`Invalid EVM address: ${address}`);
    const out = new Uint8Array(32);
    for (let i = 0; i < 20; i++)
        out[12 + i] = parseInt(address.slice(2 + i * 2, 4 + i * 2), 16);
    return out;
}
export type HyperCoreDex = "perps" | "spot";
export function encodeHyperCoreHook(recipient: string, dex: HyperCoreDex = "perps"): Uint8Array {
    const out = new Uint8Array(56);
    const magic = new TextEncoder().encode("cctp-forward");
    out.set(magic, 0);
    const view = new DataView(out.buffer);
    view.setUint32(24, 0, false);
    view.setUint32(28, 24, false);
    out.set(evmAddressToBytes32(recipient).slice(12), 32);
    view.setUint32(52, dex === "perps" ? 0 : 0xffffffff, false);
    return out;
}
export interface IrisFeeEntry {
    finalityThreshold: number;
    minimumFee: number;
    forwardFee?: {
        low: number;
        med: number;
        high: number;
    };
}
export function irisFeeUrl(network: Network): string {
    return `${IRIS_API[network]}/v2/burn/USDC/fees/${CCTP_DOMAIN.stellar}/${CCTP_DOMAIN.hyperEvm}?forward=true&hyperCoreDeposit=true`;
}
export function quoteMaxFee7(amount7: bigint, entries: readonly IrisFeeEntry[], tier: "low" | "med" | "high" = "med"): bigint {
    const entry = entries.find((e) => e.finalityThreshold === STELLAR_MIN_FINALITY_THRESHOLD);
    if (!entry)
        throw new Error("No fee entry for finalityThreshold 2000");
    if (!entry.forwardFee)
        throw new Error("Fee entry has no forwardFee; request with forward=true");
    const amount6 = amount7 / 10n;
    if (!Number.isFinite(entry.minimumFee) || entry.minimumFee < 0) {
        throw new Error(`Invalid minimumFee: ${entry.minimumFee}`);
    }
    const feeMicroBps = BigInt(Math.ceil(entry.minimumFee * 1000000));
    const protocol6 = ceilDiv(amount6 * feeMicroBps, 10000n * 1000000n);
    const forward = entry.forwardFee[tier];
    if (!Number.isSafeInteger(forward) || forward < 0)
        throw new Error(`Invalid forwarding fee for tier ${tier}`);
    const forward6 = BigInt(forward);
    return (protocol6 + forward6) * 10n;
}
export interface DepositForBurnArgs {
    contractId: string;
    method: "deposit_for_burn_with_hook";
    caller: string;
    amount: bigint;
    destinationDomain: number;
    mintRecipient: Uint8Array;
    burnToken: string;
    destinationCaller: Uint8Array;
    maxFee: bigint;
    minFinalityThreshold: number;
    hookData: Uint8Array;
}
export function buildStellarToHyperCoreDeposit(params: {
    network: Network;
    caller: string;
    amount7: bigint;
    hyperCoreRecipient: string;
    maxFee7: bigint;
    dex?: HyperCoreDex;
}): DepositForBurnArgs {
    const { network, caller, hyperCoreRecipient, maxFee7 } = params;
    Address.fromString(caller);
    const amount = params.amount7 - (params.amount7 % 10n);
    if (amount <= 0n)
        throw new Error("Amount too small");
    if (network === "testnet" && amount > 1000n * 10_000_000n)
        throw new Error("HyperCore testnet deposits are limited to 1000 USDC");
    if (maxFee7 < 0n)
        throw new Error("maxFee must be >= 0");
    if (maxFee7 >= amount)
        throw new Error("Amount does not cover CCTP fees");
    const forwarder = evmAddressToBytes32(HYPEREVM_CCTP_FORWARDER[network]);
    return {
        contractId: STELLAR_CCTP[network].tokenMessengerMinter,
        method: "deposit_for_burn_with_hook",
        caller,
        amount,
        destinationDomain: CCTP_DOMAIN.hyperEvm,
        mintRecipient: forwarder,
        burnToken: stellarUsdcContractId(network),
        destinationCaller: forwarder,
        maxFee: maxFee7,
        minFinalityThreshold: STELLAR_MIN_FINALITY_THRESHOLD,
        hookData: encodeHyperCoreHook(hyperCoreRecipient, params.dex ?? "perps"),
    };
}
export function toScArgs(a: DepositForBurnArgs): xdr.ScVal[] {
    return [
        new Address(a.caller).toScVal(),
        nativeToScVal(a.amount, { type: "i128" }),
        nativeToScVal(a.destinationDomain, { type: "u32" }),
        xdr.ScVal.scvBytes(a.mintRecipient),
        new Address(a.burnToken).toScVal(),
        xdr.ScVal.scvBytes(a.destinationCaller),
        nativeToScVal(a.maxFee, { type: "i128" }),
        nativeToScVal(a.minFinalityThreshold, { type: "u32" }),
        xdr.ScVal.scvBytes(a.hookData),
    ];
}
export interface ApproveArgs {
    contractId: string;
    method: "approve";
    from: string;
    spender: string;
    amount: bigint;
    expirationLedger: number;
}
export function buildCctpApprove(deposit: DepositForBurnArgs, network: Network, expirationLedger: number): ApproveArgs {
    if (!Number.isInteger(expirationLedger) || expirationLedger <= 0) {
        throw new Error("expirationLedger must be a positive ledger sequence");
    }
    return {
        contractId: stellarUsdcContractId(network),
        method: "approve",
        from: deposit.caller,
        spender: STELLAR_CCTP[network].tokenMessengerMinter,
        amount: deposit.amount,
        expirationLedger,
    };
}
export function approveToScArgs(a: ApproveArgs): xdr.ScVal[] {
    return [
        new Address(a.from).toScVal(),
        new Address(a.spender).toScVal(),
        nativeToScVal(a.amount, { type: "i128" }),
        nativeToScVal(a.expirationLedger, { type: "u32" }),
    ];
}
