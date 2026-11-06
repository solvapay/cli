import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatSolvapaySummary,
  keyPath,
  readKey,
  resolveAgentKey,
  resolveMerchant,
  settledSpend,
  spendSince,
} from "../../src/pay/solvapay.js";

const API = "https://solvapay.test/v1";

interface Seen {
  url: string;
  method: string;
  body: unknown;
  authorization: string | null;
}

/** A SolvaPay that answers from a script, recording every request. */
function fakeSolvapay(routes: Record<string, (seen: Seen) => { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const entry: Seen = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      authorization: headers.get("authorization"),
    };
    seen.push(entry);
    const path = url.slice(API.length).split("?")[0]!;
    const route = routes[`${entry.method} ${path}`];
    if (!route) return new Response(JSON.stringify({ message: `no route for ${entry.method} ${path}` }), { status: 404 });
    const answer = route(entry);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "solvapay-home-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const opened = {
  userCode: "KQ7M-RX4D",
  pollSecret: "poll-secret",
  verificationUrl: "https://account.solvapay.test/c/KQ7M-RX4D",
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
};

describe("resolveMerchant", () => {
  it("takes a prov_ reference as it is, without asking the catalog", async () => {
    const { fetchImpl, seen } = fakeSolvapay({});
    expect(await resolveMerchant(fetchImpl, API, "prov_E4YWS8H8")).toBe("prov_E4YWS8H8");
    expect(seen).toHaveLength(0);
  });

  it("looks a launch name up in the catalog, lower-cased", async () => {
    const { fetchImpl, seen } = fakeSolvapay({
      "GET /catalog/merchants/opper": () => ({ body: { providerRef: "prov_E4YWS8H8" } }),
    });
    expect(await resolveMerchant(fetchImpl, API, "Opper")).toBe("prov_E4YWS8H8");
    expect(seen[0]!.url).toBe(`${API}/catalog/merchants/opper`);
  });

  it("names an unknown merchant", async () => {
    const { fetchImpl } = fakeSolvapay({});
    await expect(resolveMerchant(fetchImpl, API, "nobody")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: 'No merchant in SolvaPay\'s catalog is called "nobody".',
    });
  });
});

describe("resolveAgentKey", () => {
  const env = () => ({ SOLVAPAY_HOME: home });

  it("opens a connect request, waits for the owner, saves the key at mode 600 and never prints it", async () => {
    let polls = 0;
    const { fetchImpl, seen } = fakeSolvapay({
      "POST /agent/connect-requests": () => ({ body: opened }),
      "POST /agent/connect-requests/claims": () =>
        ++polls < 3
          ? { body: { status: "pending", retryAfterSeconds: 2 } }
          : { body: { status: "approved", agentKey: "agk_secret", agentRef: "agt_1", merchantName: "Opper" } },
    });
    const said: string[] = [];
    const slept: number[] = [];
    const key = await resolveAgentKey({
      merchant: "prov_E4YWS8H8",
      api: API,
      client: "hermes",
      agentName: "Hermes Agent",
      fetchImpl,
      say: (text) => said.push(text),
      sleep: async (ms) => {
        slept.push(ms);
      },
      env: env(),
    });

    expect(key).toMatchObject({ providerRef: "prov_E4YWS8H8", agentRef: "agt_1", merchantName: "Opper", api: API, agentKey: "agk_secret" });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: `${API}/agent/connect-requests`,
      body: { providerRef: "prov_E4YWS8H8", name: "Hermes Agent", client: "hermes" },
    });
    expect(seen.filter((s) => s.url.endsWith("/claims"))).toHaveLength(3);
    expect(seen[1]!.body).toEqual({ pollSecret: "poll-secret" });
    expect(slept).toEqual([2000, 2000]);
    expect(said.join("\n")).toContain(opened.verificationUrl);
    expect(said.join("\n")).toContain("KQ7M-RX4D");
    expect(said.join("\n")).not.toContain("agk_secret");

    const path = keyPath(home, "prov_E4YWS8H8");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ agentKey: "agk_secret", agentRef: "agt_1" });
  });

  it("reuses the saved key without asking SolvaPay again", async () => {
    const approved = fakeSolvapay({
      "POST /agent/connect-requests": () => ({ body: opened }),
      "POST /agent/connect-requests/claims": () => ({
        body: { status: "approved", agentKey: "agk_secret", agentRef: "agt_1", merchantName: "Opper" },
      }),
    });
    const opts = { merchant: "prov_E4YWS8H8", api: API, client: "hermes", agentName: "Hermes Agent", say: () => {}, env: env() };
    await resolveAgentKey({ ...opts, fetchImpl: approved.fetchImpl });

    const again = fakeSolvapay({});
    const key = await resolveAgentKey({ ...opts, fetchImpl: again.fetchImpl });
    expect(key.agentKey).toBe("agk_secret");
    expect(again.seen).toHaveLength(0);
    expect(await readKey(home, "prov_E4YWS8H8")).toMatchObject({ agentRef: "agt_1" });
  });

  it.each([
    ["denied", "You turned this connection down, so nothing was started."],
    ["expired", "The connection expired before it was approved."],
  ])("stops when the owner's answer is %s, saving nothing", async (status, message) => {
    const { fetchImpl } = fakeSolvapay({
      "POST /agent/connect-requests": () => ({ body: opened }),
      "POST /agent/connect-requests/claims": () => ({ body: { status } }),
    });
    await expect(
      resolveAgentKey({ merchant: "prov_E4YWS8H8", api: API, client: "hermes", agentName: "Hermes Agent", fetchImpl, say: () => {}, env: env() }),
    ).rejects.toMatchObject({ code: "USER_CANCELLED", message });
    expect(await readKey(home, "prov_E4YWS8H8")).toBeNull();
  });

  it("reads the API from SOLVAPAY_API when none is given", async () => {
    const { fetchImpl, seen } = fakeSolvapay({});
    await expect(
      resolveAgentKey({ merchant: "nobody", client: "hermes", agentName: "Hermes Agent", fetchImpl, say: () => {}, env: { SOLVAPAY_HOME: home, SOLVAPAY_API: API } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(seen[0]!.url.startsWith(API)).toBe(true);
  });
});

describe("spend", () => {
  const saved = { providerRef: "prov_E4YWS8H8", merchantName: "Opper", agentRef: "agt_1", api: API, agentKey: "agk_secret", savedAt: "" };

  it("reads the agent's spend with its key, since the launch started", async () => {
    const { fetchImpl, seen } = fakeSolvapay({
      "GET /agent/spend": () => ({ body: { calls: 2, spent: { amount: "0.0118", currency: "USD" }, agentRef: "agt_1", inFlight: 0 } }),
    });
    const spend = await spendSince(fetchImpl, saved, "2026-11-06T17:00:00.000Z", home);
    expect(spend.calls).toBe(2);
    expect(seen[0]).toMatchObject({ url: `${API}/agent/spend?since=2026-11-06T17%3A00%3A00.000Z`, authorization: "Bearer agk_secret" });
  });

  it("says a revoked key was refused, and where the file is, before any agent starts", async () => {
    const { fetchImpl } = fakeSolvapay({ "GET /agent/spend": () => ({ status: 401, body: { message: "agent revoked" } }) });
    await expect(spendSince(fetchImpl, saved, "now", home)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      hint: expect.stringContaining(keyPath(home, "prov_E4YWS8H8")),
    });
  });

  it("waits for calls still in flight when the agent exits", async () => {
    let reads = 0;
    const { fetchImpl } = fakeSolvapay({
      "GET /agent/spend": () => ({
        body: ++reads < 3
          ? { calls: 1, spent: { amount: "0.0005", currency: "USD" }, agentRef: "agt_1", inFlight: 1 }
          : { calls: 2, spent: { amount: "0.0118", currency: "USD" }, agentRef: "agt_1", inFlight: 0 },
      }),
    });
    const sleep = vi.fn(async () => {});
    const spend = await settledSpend({ fetchImpl, sleep, env: { SOLVAPAY_HOME: home } }, saved, "now");
    expect(spend.calls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("formats the summary from SolvaPay's figures", () => {
    const text = formatSolvapaySummary({
      durationMs: 75_000,
      merchantName: "Opper",
      spend: { calls: 2, spent: { amount: "0.0118", currency: "USD" }, agentRef: "agt_1", inFlight: 1 },
    });
    expect(text).toContain("1m 15s");
    expect(text).toContain("SolvaPay, agent agt_1 at Opper");
    expect(text).toContain("0.0118 USD");
    expect(text).toContain("1 more not settled yet");
  });
});
