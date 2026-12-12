import { formatUnits, irisFeeUrl, parseUnits, type IrisFeeEntry } from "@parallax/core";
import {
  StellarDepositWalletSdk,
  StellarDepositBurnError,
  createDepositPlan,
  createFreighterSigner,
  createStellarRpc,
  getCctpDepositStatus,
  type DepositPlan,
} from "@parallax/sdk";
import { getNetworkDetails, isConnected, requestAccess, signTransaction } from "@stellar/varial-sdk";
import "./style.css";

const RPC_URL = "https://soroban-testnet.stellar.org";
const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const MAX_STELLAR_FEE_STROOPS = 1_000_000n;
const root = document.querySelector<HTMLDivElement>("#app");

if (!root) throw new Error("App root is missing");

root.innerHTML = `
  <div class="shell">
    <header class="topbar">
      <div class="brand"><span class="brand-mark">P</span><span>PARALLAX <small>TESTNET</small></span></div>
      <span class="network"><span class="network-dot"></span> Stellar → HyperCore</span>
    </header>
    <main>
      <section class="intro">
        <div class="eyebrow">USDC BRIDGE / TESTNET</div>
        <h1>Move USDC into<br><em>HyperCore.</em></h1>
        <p>Plan a Stellar USDC deposit, review Circle’s current fee, then approve two transactions in Freighter. Your wallet signs both steps.</p>
      </section>
      <section class="panel" aria-label="Deposit form">
        <div class="panel-heading"><span>01 / PREPARE DEPOSIT</span><span class="testnet-tag">TESTNET ONLY</span></div>
        <div class="wallet-row"><div><div class="label">STELLAR WALLET</div><div id="wallet-address" class="wallet-address">Not connected</div></div><button id="connect" class="button secondary" type="button">Connect wallet</button></div>
        <form id="deposit-form">
          <label for="amount">AMOUNT <span>STELLAR USDC</span></label>
          <div class="input-wrap"><input id="amount" name="amount" type="text" inputmode="decimal" autocomplete="off" placeholder="10.00" required /><strong>USDC</strong></div>
          <label for="recipient">HYPERCORE RECIPIENT <span>0x ADDRESS</span></label>
          <input id="recipient" name="recipient" type="text" autocomplete="off" spellcheck="false" placeholder="0x..." required />
          <button id="quote" class="button primary" type="submit">Review deposit <span>↗</span></button>
        </form>
      </section>
      <section id="review" class="panel review hidden" aria-label="Deposit review">
        <div class="panel-heading"><span>02 / REVIEW & SIGN</span><span>2 WALLET APPROVALS</span></div>
        <div class="review-grid"><div><span>AMOUNT BURNED</span><strong id="review-amount">—</strong></div><div><span>MAX CIRCLE FEE</span><strong id="review-fee">—</strong></div><div><span>MINIMUM AFTER FEE</span><strong id="review-net">—</strong></div><div><span>STELLAR FEE CAP / TX</span><strong>0.1 XLM</strong></div></div>
        <p class="detail">Circle’s quote is live. Stellar USDC has 7 decimals; CCTP burns at 6 decimals. Any fractional dust stays in your Stellar wallet. Your recipient must already have a HyperCore mainnet account for a testnet deposit to forward.</p>
        <div class="review-actions"><button id="execute" class="button primary" type="button">Approve & deposit <span>↗</span></button><button id="reset" class="button plain" type="button">Change details</button></div>
      </section>
      <section class="panel status-panel" aria-label="Deposit status"><div class="panel-heading"><span>03 / STATUS</span><span id="stage">READY</span></div><p id="message" class="status-message" role="status" aria-live="polite">Connect Freighter to begin.</p><div id="transactions" class="transactions"></div><button id="refresh" class="button secondary hidden" type="button">Refresh Circle status</button></section>
      <p class="footnote">No private key is sent to Parallax. Use testnet USDC only. Check your wallet network before signing.</p>
    </main>
  </div>`;

function element<T extends HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing element: ${selector}`);
  return found;
}

const connectButton = element<HTMLButtonElement>("#connect");
const quoteButton = element<HTMLButtonElement>("#quote");
const executeButton = element<HTMLButtonElement>("#execute");
const refreshButton = element<HTMLButtonElement>("#refresh");
const form = element<HTMLFormElement>("#deposit-form");
const review = element<HTMLElement>("#review");
const message = element<HTMLElement>("#message");
const stage = element<HTMLElement>("#stage");
const transactions = element<HTMLElement>("#transactions");
const rpc = createStellarRpc(RPC_URL);
const sdk = new StellarDepositWalletSdk(rpc);

let walletAddress: string | null = null;
let plan: DepositPlan | null = null;
let burnHash: string | null = null;
let busy = false;

function setStatus(label: string, detail: string): void {
  stage.textContent = label;
  message.textContent = detail;
}

function setBusy(value: boolean): void {
  busy = value;
  connectButton.disabled = value;
  quoteButton.disabled = value;
  executeButton.disabled = value;
  refreshButton.disabled = value;
  element<HTMLInputElement>("#amount").disabled = value;
  element<HTMLInputElement>("#recipient").disabled = value;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function addTransaction(label: string, hash: string): void {
  const line = document.createElement("div");
  const name = document.createElement("span");
  const link = document.createElement("a");
  name.textContent = label;
  link.textContent = `${hash.slice(0, 10)}…${hash.slice(-8)} ↗`;
  link.href = `https://stellar.expert/explorer/testnet/tx/${hash}`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  line.append(name, link);
  transactions.append(line);
}

async function connectWallet(): Promise<string> {
  const connection = await isConnected();
  if (connection.error) throw new Error(connection.error.message || "Wallet connection failed");
  if (!connection.isConnected) throw new Error("Install or unlock the Varial/Freighter browser wallet");
  const access = await requestAccess();
  if (access.error) throw new Error(access.error.message || "Wallet access was declined");
  const network = await getNetworkDetails();
  if (network.error) throw new Error(network.error.message || "Could not read wallet network");
  if (network.networkPassphrase !== TESTNET_PASSPHRASE) throw new Error("Switch your wallet to Stellar testnet");
  if (!/^G[A-Z2-7]{55}$/.test(access.address)) throw new Error("Select a Stellar G-address in your wallet");
  walletAddress = access.address;
  element<HTMLElement>("#wallet-address").textContent = `${access.address.slice(0, 7)}…${access.address.slice(-7)}`;
  connectButton.textContent = "Connected";
  return access.address;
}

async function loadFeeEntries(): Promise<IrisFeeEntry[]> {
  const response = await fetch(irisFeeUrl("testnet"), { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Circle fee quote failed (HTTP ${response.status})`);
  const entries: unknown = await response.json();
  if (!Array.isArray(entries)) throw new Error("Circle returned an invalid fee quote");
  return entries as IrisFeeEntry[];
}

async function refreshCircleStatus(): Promise<void> {
  if (!burnHash) return;
  const result = await getCctpDepositStatus(burnHash);
  const messages: Record<typeof result.status, string> = {
    not_indexed: "Circle has not indexed the burn yet. Refresh in a moment.",
    pending_attestation: "Circle indexed the burn and is preparing its attestation.",
    attested: "Circle attested the burn. Forwarding is pending.",
    forwarding: "Circle is forwarding USDC toward HyperCore.",
    forwarded: "Circle reports forwarding complete. Verify the credit in your HyperCore testnet account.",
    forwarding_failed: "Circle reports a forwarding failure. Inspect the burn and destination transaction before retrying.",
  };
  setStatus(result.status.replaceAll("_", " ").toUpperCase(), messages[result.status]);
  if (result.forwardTxHash && !transactions.querySelector("[data-forward]")) {
    const line = document.createElement("div");
    line.dataset.forward = "true";
    line.textContent = `Circle destination transaction: ${result.forwardTxHash}`;
    transactions.append(line);
  }
}

connectButton.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  try {
    await connectWallet();
    setStatus("CONNECTED", "Enter a testnet USDC amount and HyperCore recipient.");
  } catch (cause) {
    setStatus("WALLET ERROR", errorMessage(cause));
  } finally {
    setBusy(false);
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  try {
    const address = await connectWallet();
    const amount7 = parseUnits(element<HTMLInputElement>("#amount").value.trim(), 7);
    const recipient = element<HTMLInputElement>("#recipient").value.trim();
    setStatus("QUOTING", "Fetching Circle’s testnet fee and the latest Stellar ledger.");
    const [feeEntries, ledger] = await Promise.all([loadFeeEntries(), rpc.getLatestLedger()]);
    plan = createDepositPlan({ network: "testnet", stellarAddress: address, hyperCoreRecipient: recipient, amount7, feeEntries, latestLedger: ledger.sequence });
    burnHash = null;
    refreshButton.classList.add("hidden");
    transactions.replaceChildren();
    element<HTMLElement>("#review-amount").textContent = `${formatUnits(plan.amountBurned7, 7)} USDC`;
    element<HTMLElement>("#review-fee").textContent = `${formatUnits(plan.burn.maxFee, 7)} USDC`;
    element<HTMLElement>("#review-net").textContent = `${formatUnits(plan.amountBurned7 - plan.burn.maxFee, 7)} USDC`;
    review.classList.remove("hidden");
    setStatus("READY TO SIGN", "Review the amount and fees, then approve both wallet prompts.");
  } catch (cause) {
    plan = null;
    review.classList.add("hidden");
    setStatus("QUOTE ERROR", errorMessage(cause));
  } finally {
    setBusy(false);
  }
});

executeButton.addEventListener("click", async () => {
  if (busy || !plan) return;
  setBusy(true);
  try {
    const address = await connectWallet();
    if (address !== plan.burn.caller) throw new Error("Wallet account changed; review a new deposit plan");
    setStatus("SIGNING", "Freighter will request approval, then the CCTP burn. Keep this page open.");
    const signer = createFreighterSigner(signTransaction);
    const result = await sdk.execute(plan, signer, { maxFeeStroops: MAX_STELLAR_FEE_STROOPS });
    addTransaction("USDC approval", result.approval.hash);
    addTransaction("CCTP burn", result.burn.hash);
    burnHash = result.burn.hash;
    refreshButton.classList.remove("hidden");
    setStatus("BURN CONFIRMED", "Both Stellar transactions confirmed. Checking Circle’s forwarding status.");
    try {
      await refreshCircleStatus();
    } catch (cause) {
      setStatus("STATUS UNAVAILABLE", `${errorMessage(cause)}. You can refresh Circle status below.`);
    }
    plan = null;
    executeButton.disabled = true;
  } catch (cause) {
    if (cause instanceof StellarDepositBurnError) {
      addTransaction("USDC approval", cause.approval.hash);
      plan = null;
      review.classList.add("hidden");
    }
    setStatus("DEPOSIT ERROR", errorMessage(cause));
  } finally {
    setBusy(false);
    if (!plan) executeButton.disabled = true;
  }
});

refreshButton.addEventListener("click", async () => {
  if (busy || !burnHash) return;
  setBusy(true);
  try {
    await refreshCircleStatus();
  } catch (cause) {
    setStatus("STATUS UNAVAILABLE", errorMessage(cause));
  } finally {
    setBusy(false);
  }
});

element<HTMLButtonElement>("#reset").addEventListener("click", () => {
  if (busy) return;
  plan = null;
  review.classList.add("hidden");
  setStatus("READY", "Update the deposit details and request a new quote.");
});
