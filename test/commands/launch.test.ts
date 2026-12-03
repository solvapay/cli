import { describe, it, expect, vi, beforeEach } from "vitest";
import { useTempOpperHome } from "../helpers/temp-home.js";
import { setSlot } from "../../src/auth/config.js";

const adapter = {
  name: "hermes",
  displayName: "Hermes Agent",
  docsUrl: "https://example",
  detect: vi.fn(),
  isConfigured: vi.fn(),
  configure: vi.fn(),
  unconfigure: vi.fn(),
  install: vi.fn(),
  spawn: vi.fn(),
};

const getAdapterMock = vi.fn((name: string) =>
  name === "hermes" ? adapter : null,
);
vi.mock("../../src/agents/registry.js", () => ({
  getAdapter: getAdapterMock,
  listAdapters: () => [adapter],
}));

const loginMock = vi.fn();
vi.mock("../../src/commands/login.js", () => ({ loginCommand: loginMock }));

const apiGetMock = vi.fn().mockResolvedValue([]);
const desktopPrepareMock = vi.fn();
const desktopOpenMock = vi.fn();
vi.mock("../../src/commands/desktop.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/commands/desktop.js")>(),
  prepareDesktopProxy: desktopPrepareMock, desktopOpenCommand: desktopOpenMock,
}));
vi.mock("../../src/api/client.js", () => ({
  OpperApi: class {
    get = apiGetMock;
  },
}));

const resolveAgentKeyMock = vi.fn();
const spendSinceMock = vi.fn();
const settledSpendMock = vi.fn();
const forgetKeyMock = vi.fn();
vi.mock("../../src/pay/solvapay.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/pay/solvapay.js")>(),
  resolveAgentKey: resolveAgentKeyMock,
  forgetKey: forgetKeyMock,
  spendSince: spendSinceMock,
  settledSpend: settledSpendMock,
}));


const { launchCommand } = await import("../../src/commands/launch.js");

useTempOpperHome();

describe("launchCommand", () => {
  beforeEach(() => {
    adapter.detect.mockReset();
    adapter.isConfigured.mockReset();
    adapter.configure.mockReset();
    adapter.unconfigure.mockReset();
    adapter.install.mockReset();
    adapter.spawn.mockReset();
    loginMock.mockReset();
    apiGetMock.mockClear();
    apiGetMock.mockResolvedValue([]);
    desktopPrepareMock.mockReset();
    desktopOpenMock.mockReset().mockResolvedValue({ url: "http://127.0.0.1:12345/open/fresh-ticket" });
  });

  it.each(["codex","codex-desktop","claude-desktop","opencode","pi"])("passes full catalog intent to %s",async (agent)=>{
    await setSlot("default",{apiKey:"synthetic"}); adapter.detect.mockResolvedValue({installed:true}); adapter.spawn.mockResolvedValue(0);
    getAdapterMock.mockReturnValueOnce({...adapter,name:agent});
    await launchCommand({agent,key:"default",modelKinds:"all"});
    expect(adapter.spawn.mock.calls[0]![1]).toMatchObject({modelKinds:"all",apiKey:"synthetic"});
  });

  it.each(["claude-haiku-4-5", "provider/claude-haiku-4-5"])("passes exact supported Desktop model %s without requiring the curated defaults", async model => {
    const {claudeDesktop} = await import("../../src/agents/claude-desktop.js");
    await setSlot("default",{apiKey:"synthetic"}); adapter.detect.mockResolvedValue({installed:true}); adapter.spawn.mockResolvedValue(0);
    getAdapterMock.mockReturnValueOnce({...adapter,name:"claude-desktop",supportsModel:claudeDesktop.supportsModel} as typeof adapter);
    await launchCommand({agent:"claude-desktop",key:"default",model,modelKinds:"all"});
    expect(adapter.spawn.mock.calls[0]![1]).toMatchObject({model,modelOverride:model,modelKinds:"all"});
  });

  it.each([["hermes","all"],["pi","models"]])("rejects unsupported catalog policy for %s before login",async(agent,modelKinds)=>{
    getAdapterMock.mockReturnValueOnce({...adapter,name:agent});
    await expect(launchCommand({agent,key:"missing",modelKinds})).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(loginMock).not.toHaveBeenCalled(); expect(adapter.spawn).not.toHaveBeenCalled();
  });

  it("keeps desktop launches direct unless --proxy is explicit", async () => {
    await setSlot("default", { apiKey: "real-key" });
    adapter.detect.mockResolvedValue({ installed: true }); adapter.spawn.mockResolvedValue(0);
    getAdapterMock.mockReturnValueOnce({ ...adapter, name: "codex-desktop", launchesInBackground: true });
    await launchCommand({ agent: "codex-desktop", key: "default" });
    expect(desktopPrepareMock).not.toHaveBeenCalled(); expect(desktopOpenMock).not.toHaveBeenCalled();
    expect(adapter.spawn.mock.calls[0]![1]).not.toHaveProperty("desktopProxy");
  });

  it.each([false, true])("skips process-lifetime usage summaries for actual Claude desktop background metadata (proxy=%s)", async (proxy) => {
    const { claudeDesktop } = await import("../../src/agents/claude-desktop.js");
    await setSlot("default", { apiKey: "real-key" });
    adapter.detect.mockResolvedValue({ installed: true });
    desktopPrepareMock.mockResolvedValue({ proxy: { baseUrl: "http://127.0.0.1:12345", token: "local", stateDir: "/tmp/proxy" } });
    getAdapterMock.mockReturnValueOnce({ ...adapter, name: "claude-desktop", launchesInBackground: claudeDesktop.launchesInBackground } as typeof adapter);
    vi.useFakeTimers();
    try {
      adapter.spawn.mockImplementation(async () => { vi.advanceTimersByTime(2000); return 0; });
      await launchCommand({ agent: "claude-desktop", key: "default", proxy });
      expect(apiGetMock).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("ensures the scoped desktop proxy and opens the picker after successful app setup", async () => {
    const projectUuid = "11111111-1111-4111-8111-111111111111";
    const proxy = { baseUrl: "http://127.0.0.1:12345", token: "local-token", stateDir: "/tmp/proxy" };
    desktopPrepareMock.mockResolvedValue({ proxy });
    await setSlot("default", { apiKey: "real-key", baseUrl: "https://api.opper.ai" });
    adapter.detect.mockResolvedValue({ installed: true }); adapter.spawn.mockResolvedValue(0);
    getAdapterMock.mockReturnValueOnce({ ...adapter, name: "codex-desktop", launchesInBackground: true });
    expect(await launchCommand({ agent: "codex-desktop", key: "default", proxy: true, stateDir: "/tmp/proxy", codexHome: "/tmp/home", projectUuid })).toBe(0);
    expect(desktopPrepareMock).toHaveBeenCalledExactlyOnceWith({ key: "default", stateDir: "/tmp/proxy", projectUuid });
    expect(adapter.spawn).toHaveBeenCalledWith([], expect.objectContaining({ desktopProxy: proxy, apiBaseUrl: "https://api.opper.ai", apiKey: "real-key", projectUuid }), { codexHome: "/tmp/home" });
    expect(desktopOpenMock).toHaveBeenCalledExactlyOnceWith({ key: "default", stateDir: proxy.stateDir, projectUuid });
    expect(adapter.spawn.mock.invocationCallOrder[0]).toBeLessThan(desktopOpenMock.mock.invocationCallOrder[0]!);
    expect(apiGetMock).not.toHaveBeenCalled();
  });

  it("does not launch an app when its bound proxy cannot start", async () => {
    await setSlot("default", { apiKey: "real-key" });
    adapter.detect.mockResolvedValue({ installed: true });
    getAdapterMock.mockReturnValueOnce({ ...adapter, name: "claude-desktop", launchesInBackground: true });
    desktopPrepareMock.mockRejectedValue(new Error("owner changed"));
    await expect(launchCommand({ agent: "claude-desktop", key: "default", proxy: true })).rejects.toThrow("owner changed");
    expect(adapter.spawn).not.toHaveBeenCalled(); expect(desktopOpenMock).not.toHaveBeenCalled();
  });

  it.each([
    { agent: "hermes", proxy: true },
    { agent: "hermes", stateDir: "/tmp/proxy" },
    { agent: "codex-desktop", proxy: true, tags: { project: "acme" } },
  ])("rejects ambiguous or unsupported proxy options before login (%j)", async (options) => {
    getAdapterMock.mockReturnValueOnce({ ...adapter, name: options.agent });
    await expect(launchCommand({ key: "missing", ...options })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(loginMock).not.toHaveBeenCalled(); expect(desktopPrepareMock).not.toHaveBeenCalled(); expect(adapter.spawn).not.toHaveBeenCalled();
  });

  it("throws AGENT_NOT_FOUND when the adapter name is unknown", async () => {
    await expect(
      launchCommand({ agent: "nonexistent", key: "default" }),
    ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });
  });

  it("calls loginCommand when no slot is stored, then continues with the new slot", async () => {
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);
    loginMock.mockImplementation(async () => {
      await setSlot("default", { apiKey: "op_live_fresh" });
    });

    const code = await launchCommand({ agent: "hermes", key: "default" });
    expect(loginMock).toHaveBeenCalledWith({ key: "default" });
    expect(code).toBe(0);
    expect(adapter.spawn).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ apiKey: "op_live_fresh" }),
      expect.any(Object),
    );
  });

  it("still throws AUTH_REQUIRED if login completes without storing a slot", async () => {
    loginMock.mockResolvedValue(undefined);
    adapter.detect.mockResolvedValue({ installed: true });
    await expect(
      launchCommand({ agent: "hermes", key: "default" }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("re-authenticates an expired slot before launching", async () => {
    await setSlot("default", { apiKey: "op_live_old", expiresAt: "2020-01-01T00:00:00Z" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);
    loginMock.mockImplementation(async () => {
      await setSlot("default", { apiKey: "op_live_new", expiresAt: "2030-01-01T00:00:00Z" });
    });

    await launchCommand({ agent: "hermes", key: "default" });
    expect(loginMock).toHaveBeenCalledWith({ key: "default" });
    expect(adapter.spawn).toHaveBeenCalledWith(
      [], expect.objectContaining({ apiKey: "op_live_new" }), expect.any(Object),
    );
  });

  it("throws AGENT_NOT_FOUND when the agent isn't installed and --install wasn't passed", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: false });
    await expect(
      launchCommand({ agent: "hermes", key: "default" }),
    ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });
  });

  it("calls adapter.spawn with the routing on a happy path", async () => {
    await setSlot("default", { apiKey: "op_live_happy" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    const code = await launchCommand({
      agent: "hermes",
      key: "default",
      model: "claude-opus-4-7",
      passthrough: ["chat", "hi"],
    });

    expect(code).toBe(0);
    expect(adapter.spawn).toHaveBeenCalledWith(
      ["chat", "hi"],
      expect.objectContaining({
        apiKey: "op_live_happy",
        model: "claude-opus-4-7",
        compatShape: "openai",
      }),
      expect.any(Object),
    );
  });

  it("uses Claude Opus 5 as the default launch model", async () => {
    await setSlot("default", { apiKey: "op_live_happy" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({ agent: "hermes", key: "default" });

    expect(adapter.spawn).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ model: "claude-opus-5" }),
      expect.any(Object),
    );
  });

  it("rejects a model outside an adapter's declared supported list", async () => {
    const restrictedAdapter = {
      ...adapter,
      name: "claude-desktop",
      displayName: "Claude Desktop",
      supportsModel: (modelId: string) => /^(?!dynamic\/)(?:[^/]+\/)*claude-/.test(modelId),
      modelSupportHint: "Use a claude-* pool or provider/claude-* route (not dynamic/*).",
    };
    getAdapterMock.mockImplementationOnce((name: string) =>
      name === "claude-desktop" ? restrictedAdapter : null,
    );
    await setSlot("default", { apiKey: "op_live_happy" });
    restrictedAdapter.detect.mockResolvedValue({ installed: true });

    await expect(launchCommand({
      agent: "claude-desktop",
      key: "default",
      model: "gpt-5.5",
    })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("gpt-5.5"),
      hint: expect.stringContaining("provider/claude-*"),
    });
    expect(restrictedAdapter.spawn).not.toHaveBeenCalled();
  });

  it("forwards configScope=project to spawn", async () => {
    await setSlot("default", { apiKey: "op_live_p" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({
      agent: "hermes",
      key: "default",
      configScope: "project",
    });

    expect(adapter.spawn).toHaveBeenCalledWith(
      [],
      expect.any(Object),
      expect.objectContaining({ configScope: "project" }),
    );
  });

  it("forwards an explicit desktop home through spawn options without changing CODEX_HOME", async () => {
    const desktop = { ...adapter, name: "codex-desktop", launchesInBackground: true };
    getAdapterMock.mockReturnValueOnce(desktop);
    await setSlot("prod", { apiKey: "fixture-prod" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);
    const homeBefore = process.env.CODEX_HOME;

    await launchCommand({ agent: "codex-desktop", key: "prod", codexHome: "/tmp/selected Codex home" });

    expect(adapter.spawn).toHaveBeenCalledExactlyOnceWith([], expect.objectContaining({ keyName: "prod" }), {
      codexHome: "/tmp/selected Codex home",
    });
    expect(process.env.CODEX_HOME).toBe(homeBefore);
    expect(apiGetMock).not.toHaveBeenCalled();
  });

  it("rejects --codex-home for other adapters before login, detection or installation", async () => {
    await expect(launchCommand({ agent: "hermes", key: "missing", install: true, codexHome: "/tmp/custom" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("--codex-home") });
    expect(loginMock).not.toHaveBeenCalled();
    expect(adapter.detect).not.toHaveBeenCalled();
    expect(adapter.install).not.toHaveBeenCalled();
    expect(adapter.spawn).not.toHaveBeenCalled();
  });

  it("does not set configScope=project when --project wasn't passed", async () => {
    await setSlot("default", { apiKey: "op_live_n" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({ agent: "hermes", key: "default" });

    const lastCall = adapter.spawn.mock.calls.at(-1)!;
    expect(lastCall[2]).not.toMatchObject({ configScope: "project" });
  });

  it("propagates spawn errors", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockRejectedValue(new Error("spawn died"));
    await expect(
      launchCommand({ agent: "hermes", key: "default" }),
    ).rejects.toThrow("spawn died");
  });

  it("propagates non-zero exit codes from spawn", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(-1);
    const code = await launchCommand({ agent: "hermes", key: "default" });
    expect(code).toBe(-1);
  });

  it("includes a session prefix in routing.baseUrl with no tags", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({ agent: "hermes", key: "default" });

    const arg = adapter.spawn.mock.calls[0][1] as { baseUrl: string };
    expect(arg.baseUrl).toMatch(
      /^https:\/\/api\.opper\.ai\/v3\/session\/sess_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("appends --tag pairs to routing.baseUrl in alphabetical order", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({
      agent: "hermes",
      key: "default",
      tags: { team: "eu", customer: "acme" }, // intentionally unsorted
    });

    const arg = adapter.spawn.mock.calls[0][1] as { baseUrl: string };
    expect(arg.baseUrl).toMatch(
      /\/v3\/session\/sess_[0-9a-f-]{36}\/customer:acme\/team:eu$/,
    );
  });

  it("rejects invalid --tag keys before spawning", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });

    await expect(
      launchCommand({
        agent: "hermes",
        key: "default",
        tags: { "1bad": "v" },
      }),
    ).rejects.toThrow(/invalid tag key/);
    expect(adapter.spawn).not.toHaveBeenCalled();
  });

  it("respects slot.baseUrl when set", async () => {
    await setSlot("default", { apiKey: "op_live_x", baseUrl: "https://staging.opper.ai" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0);

    await launchCommand({ agent: "hermes", key: "default" });

    const arg = adapter.spawn.mock.calls[0][1] as { baseUrl: string };
    expect(arg.baseUrl.startsWith("https://staging.opper.ai/v3/session/sess_")).toBe(true);
  });

  it("queries /v2/analytics/usage with session_id and no date window", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    // Make sure the session is long enough to pass the durationMs >= 1500 guard.
    adapter.spawn.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 1600));
      return 0;
    });

    await launchCommand({ agent: "hermes", key: "default" });

    // The first /v2/analytics/usage call is the summary.
    const usageCall = apiGetMock.mock.calls.find(
      ([path]) => path === "/v2/analytics/usage",
    );
    expect(usageCall).toBeDefined();
    const [, query] = usageCall!;
    expect(query.session_id).toMatch(/^sess_[0-9a-f-]{36}$/);
    expect(query.granularity).toBe("minute");
    expect(query.group_by).toBe("model");
    expect(query).not.toHaveProperty("from_date");
    expect(query).not.toHaveProperty("to_date");
  });

  it("skips the summary for very short sessions", async () => {
    await setSlot("default", { apiKey: "op_live_x" });
    adapter.detect.mockResolvedValue({ installed: true });
    adapter.spawn.mockResolvedValue(0); // exits immediately, < 1500ms

    await launchCommand({ agent: "hermes", key: "default" });

    expect(apiGetMock).not.toHaveBeenCalled();
  });

  it("rejects launching a configure-only adapter", async () => {
    const editorAdapter = {
      name: "editor-only",
      displayName: "Editor Only",
      docsUrl: "https://example.com",
      detect: vi.fn().mockResolvedValue({ installed: true }),
      isConfigured: vi.fn(),
      configure: vi.fn(),
      unconfigure: vi.fn(),
      // no spawn → not launchable
    };
    getAdapterMock.mockImplementationOnce((name: string) =>
      name === "editor-only" ? (editorAdapter as unknown as typeof adapter) : null,
    );
    await expect(
      launchCommand({ agent: "editor-only", key: "default" }),
    ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });
  });
});

describe("launchCommand --pay-with solvapay", () => {
  const wallet = { providerRef: "prov_E4YWS8H8", merchantName: "Opper", agentRef: "agt_1", client: "hermes", api: "https://solvapay.test/v1", agentKey: "agk_secret", savedAt: "" };
  const spend = { calls: 2, spent: { amount: "0.0118", currency: "USD" }, agentRef: "agt_1", inFlight: 0 };

  beforeEach(() => {
    resolveAgentKeyMock.mockReset().mockResolvedValue(wallet);
    spendSinceMock.mockReset().mockResolvedValue({ ...spend, calls: 0 });
    settledSpendMock.mockReset().mockResolvedValue(spend);
    forgetKeyMock.mockReset().mockResolvedValue(undefined);
    delete process.env.OPPER_BASE_URL;
    delete process.env.OPPER_PAY_WITH;
    delete process.env.OPPER_PAY_MERCHANT;
    adapter.detect.mockReset().mockResolvedValue({ installed: true });
    adapter.spawn.mockReset().mockResolvedValue(0);
    loginMock.mockReset();
    apiGetMock.mockClear();
  });

  it("launches on the wallet's agent key with no stored slot and no login, on the production host", async () => {
    expect(await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" })).toBe(0);
    expect(loginMock).not.toHaveBeenCalled();
    expect(resolveAgentKeyMock).toHaveBeenCalledExactlyOnceWith({ merchant: "opper", client: "hermes", agentName: "Hermes Agent" });
    const routing = adapter.spawn.mock.calls[0]![1];
    expect(routing).toMatchObject({ apiKey: "agk_secret", apiBaseUrl: "https://api.opper.ai" });
    expect(routing.baseUrl).toMatch(/^https:\/\/api\.opper\.ai\/v3\/session\/sess_/);
    expect(routing).not.toHaveProperty("projectUuid");
  });

  it("takes the merchant and OPPER_BASE_URL as given, and checks the key before the agent starts", async () => {
    process.env.OPPER_BASE_URL = "http://127.0.0.1:3040";
    await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay", merchant: "prov_E4YWS8H8" });
    expect(resolveAgentKeyMock.mock.calls[0]![0]).toMatchObject({ merchant: "prov_E4YWS8H8" });
    expect(adapter.spawn.mock.calls[0]![1].baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:3040\/v3\/session\//);
    expect(spendSinceMock).toHaveBeenCalledOnce();
    expect(spendSinceMock.mock.invocationCallOrder[0]).toBeLessThan(adapter.spawn.mock.invocationCallOrder[0]!);
  });

  it("does not start the agent when SolvaPay refuses the key", async () => {
    spendSinceMock.mockRejectedValue(new Error("SolvaPay refused this machine's agent key"));
    await expect(launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" })).rejects.toThrow("refused");
    expect(adapter.spawn).not.toHaveBeenCalled();
  });

  it("prints the session's spend from SolvaPay instead of Opper's usage analytics", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      adapter.spawn.mockImplementation(async () => { vi.advanceTimersByTime(2000); return 0; });
      await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" });
    } finally { vi.useRealTimers(); }
    expect(apiGetMock).not.toHaveBeenCalled();
    expect(settledSpendMock).toHaveBeenCalledOnce();
    const written = stderr.mock.calls.map((c) => String(c[0])).join("");
    stderr.mockRestore();
    const plain = written.replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("SolvaPay · agent agt_1 at Opper");
    expect(plain).toContain("$0.0118");
  });

  it("pays with SolvaPay with no flag at all when OPPER_PAY_WITH says so", async () => {
    process.env.OPPER_PAY_WITH = "solvapay";
    process.env.OPPER_PAY_MERCHANT = "prov_E4YWS8H8";
    expect(await launchCommand({ agent: "hermes", key: "default" })).toBe(0);
    expect(loginMock).not.toHaveBeenCalled();
    expect(resolveAgentKeyMock.mock.calls[0]![0]).toMatchObject({ merchant: "prov_E4YWS8H8", client: "hermes" });
    expect(adapter.spawn.mock.calls[0]![1]).toMatchObject({ apiKey: "agk_secret" });
  });

  it("leaves a launch on an Opper project alone when OPPER_PAY_WITH is only the default", async () => {
    process.env.OPPER_PAY_WITH = "solvapay";
    // It takes the Opper account's road instead, which here ends at a login that stores nothing.
    await expect(
      launchCommand({ agent: "hermes", key: "default", projectUuid: "11111111-1111-4111-8111-111111111111" }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(loginMock).toHaveBeenCalledOnce();
    expect(resolveAgentKeyMock).not.toHaveBeenCalled();
  });

  it("sends the key to the merchant's API and runs its default model, as the catalog lists them", async () => {
    resolveAgentKeyMock.mockResolvedValue({ ...wallet, fresh: false, apiBaseUrl: "https://opper-api.test", defaultModel: "claude-haiku-4-5" });
    await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" });
    const routing = adapter.spawn.mock.calls[0]![1];
    expect(routing.baseUrl).toMatch(/^https:\/\/opper-api\.test\/v3\/session\/sess_/);
    expect(routing).toMatchObject({ model: "claude-haiku-4-5", modelOverride: "claude-haiku-4-5" });

    // --model and OPPER_BASE_URL still win over the catalog.
    process.env.OPPER_BASE_URL = "http://127.0.0.1:3040";
    await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay", model: "gpt-5.5" });
    const given = adapter.spawn.mock.calls[1]![1];
    expect(given.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:3040\/v3\/session\//);
    expect(given).toMatchObject({ model: "gpt-5.5", modelOverride: "gpt-5.5" });
  });

  it("does not ask for an approval when the agent is not installed", async () => {
    adapter.detect.mockResolvedValue({ installed: false });
    await expect(launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" })).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });
    expect(resolveAgentKeyMock).not.toHaveBeenCalled();
  });

  it("connects anew at a terminal when the saved key was revoked", async () => {
    const { OpperError } = await import("../../src/errors.js");
    resolveAgentKeyMock
      .mockResolvedValueOnce({ ...wallet, fresh: false })
      .mockResolvedValueOnce({ ...wallet, agentKey: "agk_new", fresh: true });
    spendSinceMock
      .mockRejectedValueOnce(new OpperError("AUTH_REQUIRED", "SolvaPay refused this machine's agent key (401)."))
      .mockResolvedValue({ ...spend, calls: 0 });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    try {
      await launchCommand({ agent: "hermes", key: "default", payWith: "solvapay" });
    } finally {
      if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
      stderr.mockRestore();
    }
    expect(forgetKeyMock).toHaveBeenCalledExactlyOnceWith(expect.any(String), "prov_E4YWS8H8", "hermes");
    expect(resolveAgentKeyMock).toHaveBeenCalledTimes(2);
    expect(adapter.spawn.mock.calls[0]![1]).toMatchObject({ apiKey: "agk_new" });
  });

  it.each([
    [{ payWith: "stripe" }, "--pay-with accepts solvapay"],
    [{ merchant: "opper" }, "--merchant goes with --pay-with solvapay"],
    [{ payWith: "solvapay", projectUuid: "11111111-1111-4111-8111-111111111111" }, "cannot be combined"],
  ])("rejects %j before anything is asked", async (options, message) => {
    await expect(launchCommand({ agent: "hermes", key: "default", ...options })).rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining(message) });
    expect(resolveAgentKeyMock).not.toHaveBeenCalled();
    expect(loginMock).not.toHaveBeenCalled();
    expect(adapter.spawn).not.toHaveBeenCalled();
  });
});
