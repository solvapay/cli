/**
 * `opper launch <agent> --pay-with solvapay`: the launch pays for its model
 * calls with a SolvaPay agent key instead of an Opper key, so the user needs
 * no Opper login and no Opper billing. The key is minted by SolvaPay once the
 * agent's owner approves a connect request (a device-code style flow: a link
 * to open on any device, a passkey, a monthly budget), then kept on this
 * machine at `~/.solvapay/agents/<providerRef>.<agent>.json` (mode 600): one
 * per merchant and agent, because the owner approves a named agent with its
 * own budget. A key approved for Claude Code is not Hermes's to spend, so
 * launching Hermes asks for its own approval and shows as its own agent in the
 * owner's account. (`npx solvapay launch` keeps one key per merchant, in
 * `<providerRef>.json`; that file is left alone and not read here.)
 *
 * The merchant is Opper as listed in SolvaPay's catalog: by its launch name
 * (`opper`) or its `prov_…` reference. Opper's API has to accept agent keys as
 * bearer tokens on `/v3/compat` and `/v3/session`, decided and settled per
 * call by SolvaPay; a host that does not answers 401.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OpperError } from "../errors.js";
import { brand } from "../ui/colors.js";
import { plainConnectUi, terminalConnectUi, tone, type ConnectUi } from "./ui.js";

export const SOLVAPAY_API = "https://api.solvapay.com/v1";
export const DEFAULT_MERCHANT = "opper";
/** How long the exit summary waits for the session's last calls to settle. */
const SETTLE_MS = 15_000;
const PROVIDER_REF = /^prov_[A-Za-z0-9]+$/;

export interface SavedAgentKey {
  providerRef: string;
  merchantName: string;
  agentRef: string;
  /** The agent the owner approved the key for, as SolvaPay names clients (`hermes`, `claude`). */
  client: string;
  /** The SolvaPay API the key was issued by. */
  api: string;
  agentKey: string;
  savedAt: string;
}

/** The merchant as SolvaPay's catalog lists it: what a launcher needs to reach its model API. */
export interface Merchant {
  providerRef: string;
  merchantName?: string;
  /** The merchant's Anthropic-compatible model API, e.g. `https://api.example/v3/compat`. */
  anthropicBaseUrl?: string;
  defaultModel?: string;
}

/** The key a launch pays with, and where the catalog says to spend it. */
export interface Wallet extends SavedAgentKey {
  /** The owner approved it during this launch, rather than on an earlier one. */
  fresh: boolean;
  /** The origin of the merchant's model API, from its catalog listing. */
  apiBaseUrl?: string;
  /** The model the merchant lists as its default. */
  defaultModel?: string;
}

export interface SolvapayDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Status lines for the person at the keyboard; stderr, so the agent's stdout stays clean. */
  say?: (text: string) => void;
  env?: Record<string, string | undefined>;
}

/** `SOLVAPAY_HOME`, or `~/.solvapay`: the directory `npx solvapay launch` keeps its keys in too. */
export function solvapayHome(env: Record<string, string | undefined> = process.env): string {
  return env.SOLVAPAY_HOME || join(homedir(), ".solvapay");
}

/** Where the key one agent holds for one merchant is kept. */
export function keyPath(home: string, providerRef: string, client: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(providerRef)) {
    throw new OpperError("INVALID_ARGUMENT", `Not a merchant reference: ${providerRef}`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(client)) {
    throw new OpperError("INVALID_ARGUMENT", `Not an agent name: ${client}`);
  }
  return join(home, "agents", `${providerRef}.${client}.json`);
}

export async function readKey(home: string, providerRef: string, client: string): Promise<SavedAgentKey | null> {
  const path = keyPath(home, providerRef, client);
  if (!existsSync(path)) return null;
  const saved = JSON.parse(await readFile(path, "utf8")) as Partial<SavedAgentKey>;
  if (typeof saved.agentKey !== "string" || !saved.agentKey) {
    throw new OpperError("INVALID_ARGUMENT", `${path} has no agent key`, "Remove the file and launch again to connect anew.");
  }
  return saved as SavedAgentKey;
}

async function saveKey(home: string, saved: SavedAgentKey): Promise<string> {
  const path = keyPath(home, saved.providerRef, saved.client);
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created.
  await chmod(path, 0o600);
  return path;
}

/** Drops the key this machine holds for one agent at a merchant, e.g. once its owner has revoked it. */
export async function forgetKey(home: string, providerRef: string, client: string): Promise<void> {
  await rm(keyPath(home, providerRef, client), { force: true });
}

interface ApiError extends Error {
  status?: number;
}

async function call<T>(
  fetchImpl: typeof fetch,
  api: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${api.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
  } catch (err) {
    throw new OpperError(
      "NETWORK_ERROR",
      `SolvaPay could not be reached at ${api}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new OpperError("API_ERROR", `${init?.method ?? "GET"} ${path} answered ${response.status} with no JSON: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    const record = body as { message?: unknown; error?: { message?: unknown } };
    const message = record.message ?? record.error?.message ?? text;
    const error: ApiError = new OpperError(
      "API_ERROR",
      `${init?.method ?? "GET"} ${path} failed (${response.status}): ${typeof message === "string" ? message : JSON.stringify(message)}`,
    );
    error.status = response.status;
    throw error;
  }
  return body as T;
}

/** The merchant's `prov_…` reference: given, or looked up by its launch name in SolvaPay's catalog. */
export async function resolveMerchant(fetchImpl: typeof fetch, api: string, merchant: string): Promise<string> {
  if (PROVIDER_REF.test(merchant)) return merchant;
  return (await lookupMerchant(fetchImpl, api, merchant)).providerRef;
}

/**
 * The merchant's catalog listing, by launch name or `prov_…` reference. A
 * reference is taken as given even when its listing cannot be read: the
 * listing only adds where its model API is.
 */
export async function lookupMerchant(fetchImpl: typeof fetch, api: string, merchant: string): Promise<Merchant> {
  if (PROVIDER_REF.test(merchant)) {
    try {
      const listing = await call<Partial<Merchant>>(fetchImpl, api, `/catalog/listings/${merchant}`);
      return { ...pickListing(listing), providerRef: merchant };
    } catch {
      return { providerRef: merchant };
    }
  }
  const handle = merchant.trim().toLowerCase();
  try {
    const found = await call<Merchant>(fetchImpl, api, `/catalog/merchants/${encodeURIComponent(handle)}`);
    return { ...pickListing(found), providerRef: found.providerRef };
  } catch (err) {
    if ((err as ApiError).status === 404) {
      throw new OpperError(
        "INVALID_ARGUMENT",
        `No merchant in SolvaPay's catalog is called "${handle}".`,
        "Pass --merchant with its launch name or its prov_… reference.",
      );
    }
    throw err;
  }
}

function pickListing(listing: Partial<Merchant>): Omit<Merchant, "providerRef"> {
  const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  const merchantName = text(listing.merchantName);
  const anthropicBaseUrl = text(listing.anthropicBaseUrl);
  const defaultModel = text(listing.defaultModel);
  return {
    ...(merchantName ? { merchantName } : {}),
    ...(anthropicBaseUrl ? { anthropicBaseUrl } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** `https://host` of the merchant's model API: Opper's routes (`/v3/session/…`, `/v3/compat`) hang off it. */
function apiOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

interface ConnectRequest {
  userCode: string;
  pollSecret: string;
  verificationUrl: string;
  expiresAt: string;
}

interface Claim {
  status: "pending" | "approved" | "denied" | "expired" | "claimed";
  retryAfterSeconds?: number;
  agentKey?: string;
  agentRef?: string;
  merchantName?: string;
}

export interface ResolveKeyOptions extends SolvapayDeps {
  /** The merchant's launch name in SolvaPay's catalog, or its `prov_…` reference. */
  merchant: string;
  api?: string;
  /** The agent host, as SolvaPay names clients (`hermes`, `claude`). */
  client: string;
  /** What the owner sees the agent called in the approval. */
  agentName: string;
  /** How the connect step is shown. Default: drawn on a terminal, plain lines through `say` anywhere else. */
  ui?: ConnectUi;
}

/**
 * The agent key for this merchant: the one saved on this machine, or a new
 * one once the owner approves the connect request this opens. Waits for the
 * approval, which can take as long as the owner takes (the request expires
 * after about ten minutes).
 */
export async function resolveAgentKey(opts: ResolveKeyOptions): Promise<Wallet> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const env = opts.env ?? process.env;
  const api = opts.api ?? env.SOLVAPAY_API ?? SOLVAPAY_API;
  const home = solvapayHome(env);

  const merchant = await lookupMerchant(fetchImpl, api, opts.merchant);
  const { providerRef } = merchant;
  const apiBaseUrl = apiOrigin(merchant.anthropicBaseUrl);
  const where = {
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(merchant.defaultModel ? { defaultModel: merchant.defaultModel } : {}),
  };
  const saved = await readKey(home, providerRef, opts.client);
  if (saved) return { ...saved, ...where, fresh: false };

  const opened = await call<ConnectRequest>(fetchImpl, api, "/agent/connect-requests", {
    method: "POST",
    body: JSON.stringify({ providerRef, name: opts.agentName, client: opts.client }),
  });
  // Drawn on a terminal; plain lines for a pipe, a log, or a caller that takes them itself.
  const ui =
    opts.ui ??
    (opts.say || !process.stderr.isTTY
      ? plainConnectUi(opts.say ?? ((text: string) => process.stderr.write(`${text}\n`)))
      : terminalConnectUi());
  const expires = Date.parse(opened.expiresAt);
  const deadline = Number.isFinite(expires) ? expires : Date.now() + 600_000;
  let answer: Claim;
  try {
    ui.prompt({
      agentName: opts.agentName,
      merchantName: merchant.merchantName ?? providerRef,
      verificationUrl: opened.verificationUrl,
      userCode: opened.userCode,
      expiresAt: opened.expiresAt,
    });
    for (;;) {
      answer = await call<Claim>(fetchImpl, api, "/agent/connect-requests/claims", {
        method: "POST",
        body: JSON.stringify({ pollSecret: opened.pollSecret }),
      });
      if (answer.status !== "pending" || Date.now() >= deadline) break;
      await Promise.race([sleep((answer.retryAfterSeconds ?? 2) * 1000), ui.cancelled]);
      if (ui.wasCancelled) {
        throw new OpperError("USER_CANCELLED", "Cancelled before the connection was approved, so nothing was started.");
      }
    }
  } finally {
    ui.close();
  }
  if (answer.status !== "approved" || !answer.agentKey || !answer.agentRef) {
    const why: Record<string, string> = {
      pending: "The connection was not approved in time.",
      denied: "You turned this connection down, so nothing was started.",
      expired: "The connection expired before it was approved.",
      claimed: "This connection's key was already handed out to another launch.",
    };
    throw new OpperError(
      "USER_CANCELLED",
      why[answer.status] ?? `SolvaPay answered ${answer.status}.`,
      "Launch again for a new link.",
    );
  }
  const key: SavedAgentKey = {
    providerRef,
    merchantName: answer.merchantName ?? merchant.merchantName ?? providerRef,
    agentRef: answer.agentRef,
    client: opts.client,
    api,
    agentKey: answer.agentKey,
    savedAt: new Date().toISOString(),
  };
  const path = await saveKey(home, key);
  ui.approved({ agentName: opts.agentName, merchantName: key.merchantName, agentRef: key.agentRef, keyPath: path });
  return { ...key, ...where, fresh: true };
}

export interface Spend {
  calls: number;
  spent: { amount: string; currency: string };
  agentRef: string;
  /** Calls SolvaPay has authorized but not yet completed. */
  inFlight: number;
}

/**
 * What the agent has spent since `since`, read with its key. A 401 means the
 * key is unknown or revoked: said before the agent starts, not inside it.
 */
export async function spendSince(
  fetchImpl: typeof fetch,
  saved: SavedAgentKey,
  since: string,
  home: string,
): Promise<Spend> {
  let response: Response;
  try {
    response = await fetchImpl(`${saved.api.replace(/\/+$/, "")}/agent/spend?since=${encodeURIComponent(since)}`, {
      headers: { authorization: `Bearer ${saved.agentKey}` },
    });
  } catch (err) {
    throw new OpperError("NETWORK_ERROR", `SolvaPay could not be reached at ${saved.api}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await response.text();
  if (response.status === 401) {
    throw new OpperError(
      "AUTH_REQUIRED",
      `SolvaPay refused this machine's agent key (401: ${text.slice(0, 300)}).`,
      `Its owner may have revoked it in their SolvaPay account. To connect a new one, remove ${keyPath(home, saved.providerRef, saved.client)} and launch again.`,
    );
  }
  if (!response.ok) throw new OpperError("API_ERROR", `GET /agent/spend answered ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Spend;
}

/** Waits (up to SETTLE_MS) for calls still in flight when the agent exited, then reads the total. */
export async function settledSpend(
  deps: SolvapayDeps,
  saved: SavedAgentKey,
  since: string,
): Promise<Spend> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const home = solvapayHome(deps.env ?? process.env);
  const deadline = Date.now() + SETTLE_MS;
  let spend = await spendSince(fetchImpl, saved, since, home);
  while (spend.inFlight > 0 && Date.now() < deadline) {
    await sleep(500);
    spend = await spendSince(fetchImpl, saved, since, home);
  }
  return spend;
}

/**
 * `$0.0617` for dollars, `0.0617 EUR` for anything else. SolvaPay settles to
 * eight decimals; four read as a price, and a spend too small for four keeps
 * the digits that show it was not nothing.
 */
export function money(amount: { amount: string; currency: string }): string {
  const value = Number(amount.amount);
  let figure = amount.amount;
  if (Number.isFinite(value)) {
    figure = value.toFixed(4);
    if (value > 0 && Number(figure) === 0) figure = value.toFixed(8).replace(/0+$/, "");
  }
  return amount.currency === "USD" ? `$${figure}` : `${figure} ${amount.currency}`;
}

export function formatSolvapaySummary(opts: {
  durationMs: number;
  spend: Spend;
  merchantName: string;
  model?: string | undefined;
}): string {
  const { spend } = opts;
  const totalSec = Math.round(opts.durationMs / 1000);
  const duration = totalSec < 60 ? `${totalSec}s` : `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  const label = (text: string) => brand.dim(text.padEnd(10));
  const lines = ["", brand.accent("Session summary")];
  lines.push(`  ${label("Duration")}${duration}`);
  if (opts.model) lines.push(`  ${label("Model")}${opts.model}`);
  lines.push(`  ${label("Calls")}${spend.calls.toLocaleString()}`);
  lines.push(`  ${label("Cost")}${brand.bold(money(spend.spent))}`);
  lines.push(`  ${label("Paid via")}${tone.mark("◆")} SolvaPay ${brand.dim(`· agent ${spend.agentRef} at ${opts.merchantName}`)}`);
  if (spend.inFlight > 0) {
    lines.push(brand.dim(`  ${spend.inFlight} more not settled yet, so not in this total.`));
  }
  lines.push("");
  return lines.join("\n") + "\n";
}
