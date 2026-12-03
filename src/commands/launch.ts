import { getAdapter } from "../agents/registry.js";
import { adapterSupportsModel, isLaunchable } from "../agents/types.js";
import { getSlot, isSlotExpired } from "../auth/config.js";
import { loginCommand } from "./login.js";
import { OpperError } from "../errors.js";
import { brand } from "../ui/colors.js";
import { DEFAULT_MODELS } from "../config/models.js";
import { OpperApi } from "../api/client.js";
import { resolveApiContext, validateProjectUuid, type ApiContext } from "../api/resolve.js";
import type { OpperRouting, SpawnOptions } from "../agents/types.js";
import { formatSessionSummary, type ModelUsage } from "./launch-summary.js";
import { newSessionId, buildSessionBaseUrl } from "../util/session-url.js";
import { prepareDesktopProxy, desktopOpenCommand, validateDesktopRoutingOptions } from "./desktop.js";
import { OPPER_HOST } from "../config/endpoints.js";
import {
  DEFAULT_MERCHANT,
  forgetKey,
  formatSolvapaySummary,
  resolveAgentKey,
  settledSpend,
  spendSince,
  solvapayHome,
  type SavedAgentKey,
  type Wallet,
} from "../pay/solvapay.js";
import { payingLine, tone } from "../pay/ui.js";

const TRACES_URL = "https://platform.opper.ai/traces";

export interface LaunchOptions {
  agent: string;
  key: string;
  projectUuid?: string | undefined;
  model?: string;
  modelKinds?: string;
  install?: boolean;
  passthrough?: string[];
  configScope?: SpawnOptions["configScope"];
  codexHome?: string;
  tags?: Record<string, string>;
  proxy?: boolean;
  stateDir?: string;
  open?: boolean;
  /**
   * Pay for the launch from a wallet that holds an agent key for Opper
   * instead of an Opper key: no Opper login, no Opper billing. The key is
   * sent as the bearer token, so the API host must accept it.
   */
  payWith?: string;
  /** With `payWith`: the merchant in the wallet's catalog that serves Opper's API. */
  merchant?: string;
}

export const WALLETS = ["solvapay"] as const;

/**
 * The wallet a launch pays from when no `--pay-with` is given: `OPPER_PAY_WITH`,
 * for a build or a shell where every launch pays that way. It yields to the
 * options a wallet cannot be combined with, which are an Opper account's.
 */
function defaultWallet(opts: LaunchOptions): string | undefined {
  const wallet = process.env.OPPER_PAY_WITH?.trim();
  if (!wallet || opts.proxy || opts.projectUuid !== undefined) return undefined;
  return wallet;
}

export async function launchCommand(opts: LaunchOptions): Promise<number> {
  if (opts.projectUuid !== undefined) validateProjectUuid(opts.projectUuid);
  const adapter = getAdapter(opts.agent);
  if (!adapter) {
    throw new OpperError(
      "AGENT_NOT_FOUND",
      `Unknown agent "${opts.agent}"`,
      "Run `opper agents list` to see supported agents.",
    );
  }
  if (opts.codexHome !== undefined && adapter.name !== "codex-desktop") {
    throw new OpperError("INVALID_ARGUMENT", "--codex-home is only supported for codex-desktop.");
  }
  if (opts.modelKinds !== undefined && (!["codex", "codex-desktop", "claude-desktop", "opencode", "pi"].includes(adapter.name) || !["pools,routes", "all"].includes(opts.modelKinds))) {
    throw new OpperError("INVALID_ARGUMENT", "--model-kinds accepts pools,routes or all and is supported for codex, codex-desktop, claude-desktop, opencode and pi.");
  }
  validateDesktopRoutingOptions(adapter.name, opts);
  const payWith = opts.payWith ?? defaultWallet(opts);
  if (payWith !== undefined && !(WALLETS as readonly string[]).includes(payWith)) {
    throw new OpperError("INVALID_ARGUMENT", `--pay-with accepts ${WALLETS.join(", ")} (got "${payWith}").`);
  }
  if (opts.merchant !== undefined && payWith === undefined) {
    throw new OpperError("INVALID_ARGUMENT", "--merchant goes with --pay-with solvapay.");
  }
  if (payWith !== undefined && (opts.proxy || opts.projectUuid !== undefined)) {
    throw new OpperError("INVALID_ARGUMENT", "--pay-with cannot be combined with --proxy or --project-uuid: the wallet's key is the credential.");
  }
  if (!isLaunchable(adapter)) {
    throw new OpperError(
      "AGENT_NOT_FOUND",
      `${adapter.displayName} is a configure-only integration and cannot be launched`,
      `Configure it via the agents menu (\`opper\` → Agents → ${adapter.displayName}).`,
    );
  }
  if (opts.model && !adapterSupportsModel(adapter, opts.model)) {
    throw new OpperError(
      "INVALID_ARGUMENT",
      `${adapter.displayName} does not support model "${opts.model}"`,
      adapter.modelSupportHint,
    );
  }

  // A wallet's agent key replaces the stored Opper credential and its login.
  const paysFromWallet = payWith === "solvapay";
  let slot = paysFromWallet || process.env.OPPER_API_KEY ? null : await getSlot(opts.key);
  if (!paysFromWallet && !process.env.OPPER_API_KEY && (!slot || isSlotExpired(slot))) {
    await loginCommand({ key: opts.key });
    slot = await getSlot(opts.key);
    if (!slot) {
      throw new OpperError(
        "AUTH_REQUIRED",
        `No API key stored for slot "${opts.key}"`,
        "Run `opper login` first.",
      );
    }
  }
  if (!process.env.OPPER_API_KEY && slot && isSlotExpired(slot)) {
    throw new OpperError(
      "AUTH_EXPIRED",
      `Stored API key for slot "${opts.key}" has expired.`,
      "Run `opper login` to obtain a new credential.",
    );
  }

  const detection = await adapter.detect();
  if (!detection.installed) {
    if (!opts.install) {
      throw new OpperError(
        "AGENT_NOT_FOUND",
        `${adapter.displayName} is not installed`,
        `Run \`opper launch ${adapter.name} --install\` to install it, or visit ${adapter.docsUrl}.`,
      );
    }
    if (!adapter.install) {
      throw new OpperError(
        "AGENT_NOT_FOUND",
        `${adapter.displayName} has no scripted installer`,
        `Install manually from ${adapter.docsUrl}.`,
      );
    }
    console.log(brand.dim(`Installing ${adapter.displayName}…`));
    await adapter.install();
  }

  // Only once the agent is known to be there: nobody should approve a budget for a launch that cannot start.
  let wallet: Wallet | undefined;
  const startedAt = new Date();
  if (paysFromWallet) {
    const connect = () =>
      resolveAgentKey({
        merchant: opts.merchant ?? process.env.OPPER_PAY_MERCHANT ?? DEFAULT_MERCHANT,
        client: adapter.name,
        agentName: adapter.displayName,
      });
    wallet = await connect();
    // Said here, not inside the agent, when the owner revoked the key.
    try {
      await spendSince(fetch, wallet, startedAt.toISOString(), solvapayHome());
    } catch (err) {
      // A key saved by an earlier launch and revoked since: at a terminal, ask for a new one straight away.
      const revoked = err instanceof OpperError && err.code === "AUTH_REQUIRED";
      if (!revoked || wallet.fresh || !process.stderr.isTTY) throw err;
      process.stderr.write(
        `\n  ${tone.mark("◆")} ${tone.bold("SolvaPay")}  ${tone.dim(`this machine's key for ${wallet.merchantName} was revoked, so it needs approving again`)}\n`,
      );
      await forgetKey(solvapayHome(), wallet.providerRef, wallet.client);
      wallet = await connect();
      await spendSince(fetch, wallet, startedAt.toISOString(), solvapayHome());
    }
  }
  // The merchant's default model stands in for --model when the agent can run it.
  const walletModel =
    !opts.model && wallet?.defaultModel && adapterSupportsModel(adapter, wallet.defaultModel)
      ? wallet.defaultModel
      : undefined;
  const model = opts.model ?? walletModel;

  // A wallet's key goes to OPPER_BASE_URL as given, else to the merchant's API as the wallet's
  // catalog lists it, else to the production host; it has no project.
  const apiContext: ApiContext = wallet
    ? { apiKey: wallet.agentKey, baseUrl: process.env.OPPER_BASE_URL ?? wallet.apiBaseUrl ?? OPPER_HOST }
    : await resolveApiContext(opts.key, { projectUuid: opts.projectUuid });
  const desktop = opts.proxy ? await prepareDesktopProxy({ key: opts.key,
    ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
    ...(opts.projectUuid !== undefined ? { projectUuid: opts.projectUuid } : {}),
  }) : undefined;
  const host = apiContext.baseUrl;
  // Keep the summary on the same credential and host even if settings change during the session.
  const sessionId = newSessionId();
  const baseUrl = buildSessionBaseUrl(host, sessionId, opts.tags ?? {});

  const routing: OpperRouting = {
    ...(desktop ? { desktopProxy: desktop.proxy } : {}),
    keyName: opts.key,
    apiBaseUrl: apiContext.baseUrl,
    baseUrl,
    apiKey: apiContext.apiKey,
    ...(apiContext.projectUuid ? { projectUuid: apiContext.projectUuid } : {}),
    model: model ?? DEFAULT_MODELS.opus,
    ...(model ? { modelOverride: model } : {}),
    ...(opts.modelKinds === "all" || opts.modelKinds === "pools,routes" ? { modelKinds: opts.modelKinds } : {}),
    compatShape: "openai",
  };

  // The child agent shares our controlling terminal — Ctrl+C / hangup
  // signals get delivered to the whole foreground process group, us
  // included. Without these no-op handlers the parent dies before
  // reaching the session-summary code below.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
  const noopHandlers = signals.map((sig) => {
    const h = (): void => {
      /* swallow */
    };
    process.on(sig, h);
    return [sig, h] as const;
  });

  if (wallet && process.stderr.isTTY) {
    process.stderr.write(payingLine({ merchantName: wallet.merchantName, model, agentRef: wallet.agentRef }));
  }
  let code: number;
  const spawnOpts: SpawnOptions = {
    ...(opts.configScope ? { configScope: opts.configScope } : {}),
    ...(opts.codexHome !== undefined ? { codexHome: opts.codexHome } : {}),
  };
  try {
    code = await adapter.spawn(opts.passthrough ?? [], routing, spawnOpts);
    if (desktop && code === 0) {
      // Create the one-use ticket after model discovery/app setup, so it cannot expire during setup.
      await desktopOpenCommand({ key: opts.key, stateDir: desktop.proxy.stateDir,
        ...(opts.open === false ? { open: false } : {}),
        ...(opts.projectUuid !== undefined ? { projectUuid: opts.projectUuid } : {}),
      });
      console.log("Desktop inference uses the local proxy. Select a session in the browser before sending a message.");
      console.log(`To use Opper directly again, run \`opper launch ${adapter.name}\` with the same key and app configuration directory; quit and reopen the app when prompted.`);
    }
  } finally {
    for (const [sig, h] of noopHandlers) process.off(sig, h);
  }
  const endedAt = new Date();

  // Best-effort session summary. Failures are silent — we never block or
  // change the agent's exit code on a summary error.
  try {
    if (adapter.launchesInBackground) return code;
    if (wallet) {
      await printSolvapaySummary({ wallet, startedAt, endedAt, model });
    } else {
      await printSessionSummary({
        apiContext,
        sessionId,
        startedAt,
        endedAt,
      });
    }
  } catch {
    /* swallow */
  }

  return code;
}

/** The session's spend as SolvaPay settled it: Opper's usage analytics belong to an Opper account, not to the agent. */
async function printSolvapaySummary(opts: {
  wallet: SavedAgentKey;
  startedAt: Date;
  endedAt: Date;
  model?: string | undefined;
}): Promise<void> {
  const durationMs = Math.max(0, opts.endedAt.getTime() - opts.startedAt.getTime());
  if (durationMs < 1500) return;
  const spend = await settledSpend({}, opts.wallet, opts.startedAt.toISOString());
  process.stderr.write(
    formatSolvapaySummary({ durationMs, spend, merchantName: opts.wallet.merchantName, model: opts.model }),
  );
}

interface SummaryOptions {
  apiContext: ApiContext;
  sessionId: string;
  startedAt: Date;
  endedAt: Date;
}

// Numeric fields come back from /v2/analytics/usage as strings (or null
// for empty buckets). Coerce defensively at the edge.
interface UsageRow {
  model?: string | null;
  cost?: string | number | null;
  count?: number | null;
  total_tokens?: string | number | null;
}

function toNum(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

async function printSessionSummary(opts: SummaryOptions): Promise<void> {
  const durationMs = Math.max(0, opts.endedAt.getTime() - opts.startedAt.getTime());
  // Skip the summary entirely for very short sessions — likely an
  // immediate exit / install error / user ctrl-c before any traffic.
  if (durationMs < 1500) return;

  const api = new OpperApi(opts.apiContext);
  let rows: UsageRow[] = [];
  let usageUnavailable = false;
  try {
    rows = await api.get<UsageRow[]>("/v2/analytics/usage", {
      session_id: opts.sessionId,
      // session_id alone scopes to this launch, but we still pass granularity
      // so the response shape stays consistent and tokens aggregate per minute
      // bucket. group_by=model lets us render a per-model breakdown.
      granularity: "minute",
      fields: "total_tokens",
      group_by: "model",
    });
  } catch {
    usageUnavailable = true;
  }

  // Same minute bucket can show up multiple times when other group_by keys
  // exist server-side; merge by model just in case.
  const byModel = new Map<string, ModelUsage>();
  for (const r of rows) {
    const name = (r.model ?? "").trim();
    if (!name) continue;
    const existing = byModel.get(name) ?? { model: name, cost: 0, count: 0, tokens: 0 };
    existing.cost += toNum(r.cost);
    existing.count += toNum(r.count);
    existing.tokens += toNum(r.total_tokens);
    byModel.set(name, existing);
  }

  process.stderr.write(
    formatSessionSummary({
      durationMs,
      usageUnavailable,
      models: Array.from(byModel.values()),
      // Custom API hosts have no implied platform origin. A production link
      // would point at a different environment, including for local launches.
      tracesUrl: new URL(opts.apiContext.baseUrl).href.replace(/\/+$/, "") === "https://api.opper.ai"
        ? TRACES_URL
        : undefined,
    }),
  );
}
