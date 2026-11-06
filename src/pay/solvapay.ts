/**
 * `opper launch <agent> --pay-with solvapay`: the launch pays for its model
 * calls with a SolvaPay agent key instead of an Opper key, so the user needs
 * no Opper login and no Opper billing. The key is minted by SolvaPay once the
 * agent's owner approves a connect request (a device-code style flow: a link
 * to open on any device, a passkey, a monthly budget), then kept on this
 * machine at `~/.solvapay/agents/<providerRef>.json` (mode 600), one per
 * merchant, where `npx solvapay launch` keeps it too.
 *
 * The merchant is Opper as listed in SolvaPay's catalog: by its launch name
 * (`opper`) or its `prov_…` reference. Opper's API has to accept agent keys as
 * bearer tokens on `/v3/compat` and `/v3/session`, decided and settled per
 * call by SolvaPay; a host that does not answers 401.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OpperError } from "../errors.js";
import { brand } from "../ui/colors.js";

export const SOLVAPAY_API = "https://api.solvapay.com/v1";
export const DEFAULT_MERCHANT = "opper";
/** How long the exit summary waits for the session's last calls to settle. */
const SETTLE_MS = 15_000;
const PROVIDER_REF = /^prov_[A-Za-z0-9]+$/;

export interface SavedAgentKey {
  providerRef: string;
  merchantName: string;
  agentRef: string;
  /** The SolvaPay API the key was issued by. */
  api: string;
  agentKey: string;
  savedAt: string;
}

export interface SolvapayDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Status lines for the person at the keyboard; stderr, so the agent's stdout stays clean. */
  say?: (text: string) => void;
  env?: Record<string, string | undefined>;
}

/** `SOLVAPAY_HOME`, or `~/.solvapay`: shared with `npx solvapay launch`, so a key connects once. */
export function solvapayHome(env: Record<string, string | undefined> = process.env): string {
  return env.SOLVAPAY_HOME || join(homedir(), ".solvapay");
}

export function keyPath(home: string, providerRef: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(providerRef)) {
    throw new OpperError("INVALID_ARGUMENT", `Not a merchant reference: ${providerRef}`);
  }
  return join(home, "agents", `${providerRef}.json`);
}

export async function readKey(home: string, providerRef: string): Promise<SavedAgentKey | null> {
  const path = keyPath(home, providerRef);
  if (!existsSync(path)) return null;
  const saved = JSON.parse(await readFile(path, "utf8")) as Partial<SavedAgentKey>;
  if (typeof saved.agentKey !== "string" || !saved.agentKey) {
    throw new OpperError("INVALID_ARGUMENT", `${path} has no agent key`, "Remove the file and launch again to connect anew.");
  }
  return saved as SavedAgentKey;
}

async function saveKey(home: string, saved: SavedAgentKey): Promise<string> {
  const path = keyPath(home, saved.providerRef);
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created.
  await chmod(path, 0o600);
  return path;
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
  const handle = merchant.trim().toLowerCase();
  try {
    const found = await call<{ providerRef: string }>(fetchImpl, api, `/catalog/merchants/${encodeURIComponent(handle)}`);
    return found.providerRef;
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

interface ConnectRequest {
  userCode: string;
  pollSecret: string;
  verificationUrl: string;
  expiresAt: string;
}

interface Claim {
  status: "pending" | "approved" | "denied" | "expired";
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
}

/**
 * The agent key for this merchant: the one saved on this machine, or a new
 * one once the owner approves the connect request this opens. Waits for the
 * approval, which can take as long as the owner takes (the request expires
 * after about ten minutes).
 */
export async function resolveAgentKey(opts: ResolveKeyOptions): Promise<SavedAgentKey> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const say = opts.say ?? ((text: string) => process.stderr.write(`${text}\n`));
  const env = opts.env ?? process.env;
  const api = opts.api ?? env.SOLVAPAY_API ?? SOLVAPAY_API;
  const home = solvapayHome(env);

  const providerRef = await resolveMerchant(fetchImpl, api, opts.merchant);
  const saved = await readKey(home, providerRef);
  if (saved) return saved;

  const opened = await call<ConnectRequest>(fetchImpl, api, "/agent/connect-requests", {
    method: "POST",
    body: JSON.stringify({ providerRef, name: opts.agentName, client: opts.client }),
  });
  say(
    [
      brand.accent("Pay with SolvaPay"),
      `  No agent key for ${providerRef} on this machine yet. Approve this connection on your phone or in a browser:`,
      `  ${opened.verificationUrl}`,
      brand.dim(`  (code ${opened.userCode}, valid until ${opened.expiresAt})`),
      brand.dim("  You sign in to SolvaPay, set a monthly budget and approve with a passkey. Nothing is charged before you approve."),
      "  Waiting for your approval…",
    ].join("\n"),
  );

  const expires = Date.parse(opened.expiresAt);
  const deadline = Number.isFinite(expires) ? expires : Date.now() + 600_000;
  let answer: Claim;
  for (;;) {
    answer = await call<Claim>(fetchImpl, api, "/agent/connect-requests/claims", {
      method: "POST",
      body: JSON.stringify({ pollSecret: opened.pollSecret }),
    });
    if (answer.status !== "pending" || Date.now() >= deadline) break;
    await sleep((answer.retryAfterSeconds ?? 2) * 1000);
  }
  if (answer.status !== "approved" || !answer.agentKey || !answer.agentRef) {
    const why: Record<string, string> = {
      pending: "The connection was not approved in time.",
      denied: "You turned this connection down, so nothing was started.",
      expired: "The connection expired before it was approved.",
    };
    throw new OpperError(
      "USER_CANCELLED",
      why[answer.status] ?? `SolvaPay answered ${answer.status}.`,
      "Launch again for a new link.",
    );
  }
  const key: SavedAgentKey = {
    providerRef,
    merchantName: answer.merchantName ?? providerRef,
    agentRef: answer.agentRef,
    api,
    agentKey: answer.agentKey,
    savedAt: new Date().toISOString(),
  };
  const path = await saveKey(home, key);
  say(`Connected to ${key.merchantName} as agent ${key.agentRef}. The key is saved in ${path}.`);
  return key;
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
      `Its owner may have revoked it in their SolvaPay account. To connect a new one, remove ${keyPath(home, saved.providerRef)} and launch again.`,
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

export function formatSolvapaySummary(opts: { durationMs: number; spend: Spend; merchantName: string }): string {
  const { spend } = opts;
  const totalSec = Math.round(opts.durationMs / 1000);
  const duration = totalSec < 60 ? `${totalSec}s` : `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  const label = (text: string) => brand.dim(text.padEnd(10));
  const lines = ["", brand.accent("Session summary")];
  lines.push(`  ${label("Duration")}${duration}`);
  lines.push(`  ${label("Paid via")}SolvaPay, agent ${spend.agentRef} at ${opts.merchantName}`);
  lines.push(`  ${label("Calls")}${spend.calls.toLocaleString()}`);
  lines.push(`  ${label("Cost")}${spend.spent.amount} ${spend.spent.currency}`);
  if (spend.inFlight > 0) {
    lines.push(brand.dim(`  ${spend.inFlight} more not settled yet, so not in this total.`));
  }
  lines.push("");
  return lines.join("\n") + "\n";
}
