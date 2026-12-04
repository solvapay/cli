import { describe, it, expect } from "vitest";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTempOpperHome } from "../helpers/temp-home.js";
import {
  DEFAULT_PORT,
  DEFAULT_VOLUME,
  dockerRunArgs,
  fromContainer,
  intelligenceSettings,
  openbot,
  openbotOptions,
  openbotSecrets,
  secretsPath,
} from "../../src/agents/openbot.js";
import { getAdapter } from "../../src/agents/registry.js";

const home = useTempOpperHome();

const LOCAL_INTELLIGENCE = {
  INTELLIGENCE_API_URL: "http://localhost:62806",
  INTELLIGENCE_GATEWAY_WS_URL: "ws://localhost:62804",
  CPK_INTELLIGENCE_API_KEY: "cpk-local",
};

describe("openbot adapter", () => {
  it("is registered and launchable", () => {
    expect(getAdapter("openbot")).toBe(openbot);
    expect(typeof openbot.spawn).toBe("function");
  });

  it("rewrites a loopback address for the container and leaves others alone", () => {
    expect(fromContainer("http://localhost:3040/v3/session/sess_1")).toBe("http://host.docker.internal:3040/v3/session/sess_1");
    expect(fromContainer("http://127.0.0.1:62806")).toBe("http://host.docker.internal:62806");
    expect(fromContainer("https://api.opper.ai/v3/session/sess_1")).toBe("https://api.opper.ai/v3/session/sess_1");
  });

  it("reads its own options and refuses anything else", () => {
    expect(openbotOptions([])).toEqual({ port: DEFAULT_PORT, volume: DEFAULT_VOLUME, browser: true });
    expect(openbotOptions(["--port", "3105", "--data=demo", "--no-browser"])).toEqual({ port: 3105, volume: "demo", browser: false });
    expect(() => openbotOptions(["--port", "99999"])).toThrow(/--port must be a port number/);
    expect(() => openbotOptions(["--data"])).toThrow(/--data needs a value/);
    expect(() => openbotOptions(["--data", "../escape"])).toThrow(/Not a Docker volume name/);
    expect(() => openbotOptions(["--resume"])).toThrow(/does not take --resume/);
  });

  it("runs OpenBot on the session address and model, its secrets passed by name only", async () => {
    const intelligence = await intelligenceSettings(LOCAL_INTELLIGENCE, home.get());
    const args = dockerRunArgs({
      routing: { baseUrl: "http://localhost:3040/v3/session/sess_abc", model: "vertexai/claude-sonnet-5-5-eu" },
      options: { port: 3105, volume: "demo", browser: true },
      intelligence,
      image: "openbot:test",
    });
    const env = Object.fromEntries(
      args.flatMap((arg, at) => (args[at - 1] === "-e" ? [arg.includes("=") ? arg.split(/=(.*)/s).slice(0, 2) : [arg, null]] : [])),
    );
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--name", "opper-openbot-3105"]);
    expect(args).toContain("127.0.0.1:3105:3001");
    expect(args).toContain("demo:/var/lib/postgresql");
    expect(args.at(-1)).toBe("openbot:test");
    expect(env).toMatchObject({
      BOT_PROVIDER: "anthropic",
      ANTHROPIC_BASE_URL: "http://host.docker.internal:3040/v3/session/sess_abc",
      BOT_MODEL: "vertexai/claude-sonnet-5-5-eu",
      ROUTER_MODEL: "vertexai/claude-sonnet-5-5-eu",
      OPENBOT_SINGLE_USER: "true",
      OPENBOT_LEARNING_AUTO_ASSIGN: "false",
      INTELLIGENCE_API_URL: "http://host.docker.internal:62806",
      INTELLIGENCE_GATEWAY_PROXY: "on",
      ANTHROPIC_API_KEY: null,
      KEY_ENCRYPTION_KEY: null,
      OPENBOT_INSTALL_TOKEN: null,
      CPK_INTELLIGENCE_API_KEY: null,
    });
    expect(args.join(" ")).not.toContain("cpk-local");
  });

  it("reads Intelligence from .env when the environment has none, and says what is missing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "openbot-cwd-"));
    await expect(intelligenceSettings({}, cwd)).rejects.toThrow(
      "INTELLIGENCE_API_URL, INTELLIGENCE_GATEWAY_WS_URL, CPK_INTELLIGENCE_API_KEY not set.",
    );
    writeFileSync(
      join(cwd, ".env"),
      "INTELLIGENCE_API_URL=https://api.intelligence.copilotkit.ai\nINTELLIGENCE_GATEWAY_WS_URL=wss://realtime.intelligence.copilotkit.ai\nINTELLIGENCE_API_KEY=from-file\n",
    );
    const managed = await intelligenceSettings({}, cwd);
    expect(managed).toEqual({
      mode: "managed",
      values: {
        INTELLIGENCE_API_URL: "https://api.intelligence.copilotkit.ai",
        INTELLIGENCE_GATEWAY_WS_URL: "wss://realtime.intelligence.copilotkit.ai",
      },
      key: "from-file",
    });
    expect((await intelligenceSettings({ CPK_INTELLIGENCE_API_KEY: "from-env" }, cwd)).key).toBe("from-env");
  });

  it("makes OpenBot's database keys once per volume, mode 600, and reuses them", async () => {
    const made = await openbotSecrets("demo");
    expect(made.path).toBe(join(home.get(), "openbot", "demo.json"));
    expect(statSync(made.path).mode & 0o777).toBe(0o600);
    const again = await openbotSecrets("demo");
    expect(again).toEqual(made);
    expect((await openbotSecrets("other")).keyEncryptionKey).not.toBe(made.keyEncryptionKey);
    writeFileSync(secretsPath("broken"), "{}");
    await expect(openbotSecrets("broken")).rejects.toThrow(/missing OpenBot's keys/);
    expect(JSON.parse(await readFile(made.path, "utf8")).volume).toBe("demo");
  });
});
