import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import crossSpawn from "cross-spawn";
import { opperHome } from "../auth/paths.js";
import { OpperError } from "../errors.js";
import { run } from "../util/run.js";
import { which } from "../util/which.js";
import type { AgentAdapter, DetectResult, OpperRouting } from "./types.js";

/**
 * CopilotKit's OpenBot, self-hosted in Docker, with every model call routed
 * through Opper: its Anthropic provider points at the launch's session
 * address and carries the launch's key. The key lives only in the
 * container's environment. What a launch keeps is the database volume and,
 * beside it, the two random values OpenBot needs to open that database again
 * (`~/.opper/openbot/<volume>.json`, mode 600).
 */

/** The image, pinned: v1.2.3, the release this adapter was checked on. OPPER_OPENBOT_IMAGE runs another. */
export const OPENBOT_IMAGE =
  "ghcr.io/copilotkit/openbot@sha256:dc918677149efd478bd0761dd2ddee2db9b3ba2bbf521c0e9e5af91a045541f0";
export const DEFAULT_PORT = 3001;
export const DEFAULT_VOLUME = "opper-openbot-data";
/** How long OpenBot may take to answer on its port after it starts, its database included. */
const READY_WITHIN_MS = 180_000;

/** Passed to Docker by name only, so their values never show in the process list. */
const SECRETS = ["ANTHROPIC_API_KEY", "KEY_ENCRYPTION_KEY", "OPENBOT_INSTALL_TOKEN", "CPK_INTELLIGENCE_API_KEY"] as const;

const INTELLIGENCE_HELP = [
  "OpenBot needs CopilotKit Intelligence. Either:",
  "  local: run `npx copilotkit@latest local setup`, then `npx copilotkit@latest local connect` in this folder (it writes .env here), and launch again from it;",
  "  managed: set INTELLIGENCE_API_URL=https://api.intelligence.copilotkit.ai, INTELLIGENCE_GATEWAY_WS_URL=wss://realtime.intelligence.copilotkit.ai and CPK_INTELLIGENCE_API_KEY (from `npx copilotkit@latest project select`).",
].join("\n");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** An address on this machine as the container reaches it; any other as it is. */
export function fromContainer(address: string): string {
  const url = new URL(address);
  if (!LOOPBACK.has(url.hostname)) return address;
  url.hostname = "host.docker.internal";
  // URL adds a path of "/" the caller did not write; give back what they wrote.
  const out = url.toString();
  return address.endsWith("/") || url.pathname !== "/" ? out : out.replace(/\/$/, "");
}

export interface IntelligenceSettings {
  mode: "local" | "managed";
  values: Record<string, string>;
  key: string;
}

/**
 * CopilotKit Intelligence, from the environment or the `.env` that `local
 * connect` writes in the current folder; the environment wins. Local
 * Intelligence runs on this machine, so the container reaches it at
 * host.docker.internal, through OpenBot's gateway proxy.
 */
export async function intelligenceSettings(
  env: Record<string, string | undefined>,
  cwd: string,
): Promise<IntelligenceSettings> {
  const file = join(cwd, ".env");
  const fromFile: Record<string, string | undefined> = existsSync(file) ? parseEnv(await readFile(file, "utf8")) : {};
  const read = (name: string): string => env[name]?.trim() || fromFile[name]?.trim() || "";
  const apiUrl = read("INTELLIGENCE_API_URL");
  const wsUrl = read("INTELLIGENCE_GATEWAY_WS_URL");
  const key = read("CPK_INTELLIGENCE_API_KEY") || read("INTELLIGENCE_API_KEY");
  const missing = [
    !apiUrl && "INTELLIGENCE_API_URL",
    !wsUrl && "INTELLIGENCE_GATEWAY_WS_URL",
    !key && "CPK_INTELLIGENCE_API_KEY",
  ].filter(Boolean);
  if (missing.length) {
    throw new OpperError("INVALID_ARGUMENT", `${missing.join(", ")} not set.`, INTELLIGENCE_HELP);
  }
  for (const [name, value] of [["INTELLIGENCE_API_URL", apiUrl], ["INTELLIGENCE_GATEWAY_WS_URL", wsUrl]] as const) {
    if (!URL.canParse(value)) throw new OpperError("INVALID_ARGUMENT", `${name} is not an address: ${value}`);
  }
  const local = LOOPBACK.has(new URL(apiUrl).hostname);
  return {
    mode: local ? "local" : "managed",
    values: {
      INTELLIGENCE_API_URL: fromContainer(apiUrl),
      INTELLIGENCE_GATEWAY_WS_URL: fromContainer(wsUrl),
      ...(local ? { INTELLIGENCE_GATEWAY_PROXY: "on" } : {}),
    },
    key,
  };
}

export interface OpenbotSecrets {
  path: string;
  volume: string;
  keyEncryptionKey: string;
  installToken: string;
}

/** Where the values that open a volume's database are kept: made with the volume, kept beside it. */
export function secretsPath(volume: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(volume)) {
    throw new OpperError("INVALID_ARGUMENT", `Not a Docker volume name: ${volume}`);
  }
  return join(opperHome(), "openbot", `${volume}.json`);
}

export async function openbotSecrets(volume: string): Promise<OpenbotSecrets> {
  const path = secretsPath(volume);
  if (existsSync(path)) {
    const kept = JSON.parse(await readFile(path, "utf8")) as Partial<OpenbotSecrets>;
    if (typeof kept.keyEncryptionKey !== "string" || typeof kept.installToken !== "string") {
      throw new OpperError(
        "AGENT_CONFIG_CONFLICT",
        `${path} is missing OpenBot's keys.`,
        `It goes with the Docker volume ${volume}: remove both to start afresh.`,
      );
    }
    return { path, volume, keyEncryptionKey: kept.keyEncryptionKey, installToken: kept.installToken };
  }
  const made = {
    volume,
    keyEncryptionKey: randomBytes(32).toString("base64"),
    installToken: randomBytes(24).toString("base64url"),
    createdAt: new Date().toISOString(),
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return { path, volume, keyEncryptionKey: made.keyEncryptionKey, installToken: made.installToken };
}

export interface OpenbotOptions {
  port: number;
  volume: string;
  browser: boolean;
}

/**
 * The launcher's own options, from what follows the agent name:
 * `--port <n>`, `--data <volume>`, `--no-browser`. Anything else is refused,
 * since OpenBot runs in a container and takes no arguments of its own.
 */
export function openbotOptions(args: readonly string[]): OpenbotOptions {
  const options: OpenbotOptions = { port: DEFAULT_PORT, volume: DEFAULT_VOLUME, browser: true };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = (): string => {
      const next = inline ?? args[++at];
      if (next === undefined || next === "") throw new OpperError("INVALID_ARGUMENT", `${name} needs a value.`);
      return next;
    };
    if (name === "--port") {
      const raw = value();
      const port = Number(raw);
      if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
        throw new OpperError("INVALID_ARGUMENT", `--port must be a port number, got ${raw}`);
      }
      options.port = port;
    } else if (name === "--data") {
      options.volume = value();
      secretsPath(options.volume);
    } else if (name === "--no-browser" && inline === undefined) {
      options.browser = false;
    } else {
      throw new OpperError(
        "INVALID_ARGUMENT",
        `opper launch openbot does not take ${arg}.`,
        "OpenBot's own options: --port <n> (default 3001), --data <volume> (default opper-openbot-data), --no-browser.",
      );
    }
  }
  return options;
}

/** The `docker run` arguments: OpenBot's settings by value, its secrets by name only. */
export function dockerRunArgs(opts: {
  routing: Pick<OpperRouting, "baseUrl" | "model">;
  options: OpenbotOptions;
  intelligence: IntelligenceSettings;
  image: string;
}): string[] {
  const local = `http://localhost:${opts.options.port}`;
  const settings: Record<string, string> = {
    BOT_PROVIDER: "anthropic",
    // OpenBot's Anthropic provider appends /v1/messages, as Claude Code does.
    ANTHROPIC_BASE_URL: fromContainer(opts.routing.baseUrl),
    BOT_MODEL: opts.routing.model,
    ROUTER_MODEL: opts.routing.model,
    OPENBOT_SINGLE_USER: "true",
    EMBEDDED_POSTGRES: "on",
    OPENBOT_LEARNING_AUTO_ASSIGN: "false",
    OPENBOT_PUBLIC_URL: local,
    ...opts.intelligence.values,
  };
  return [
    "run",
    "--rm",
    "--name",
    `opper-openbot-${opts.options.port}`,
    // A single-user OpenBot has no sign-in: reachable from this machine only.
    "-p",
    `127.0.0.1:${opts.options.port}:3001`,
    // Linux has no host.docker.internal unless asked for.
    "--add-host",
    "host.docker.internal:host-gateway",
    "-v",
    `${opts.options.volume}:/var/lib/postgresql`,
    ...Object.entries(settings).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    ...SECRETS.flatMap((name) => ["-e", name]),
    opts.image,
  ];
}

/** Resolves when nothing on this machine listens on the port; rejects naming --port otherwise. */
function portFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "EADDRINUSE"
          ? new OpperError("INVALID_ARGUMENT", `Port ${port} is taken.`, "Launch with `opper launch openbot --port <another>`.")
          : error,
      ),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
  });
}

/** The command that opens the default browser at `url` on this system. */
function browserCommand(url: string): [string, string[]] {
  if (process.platform === "darwin") return ["open", [url]];
  // Not `cmd /c start`: cmd would split the address at its `&`.
  if (process.platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

async function detect(): Promise<DetectResult> {
  const path = await which("docker");
  if (!path) return { installed: false };
  const result = run("docker", ["--version"]);
  const version = result.code === 0 ? result.stdout.match(/(\d+\.\d+\.\d+)/)?.[1] : undefined;
  return { installed: true, ...(version ? { version } : {}) };
}

async function configure(): Promise<void> {
  if (!(await detect()).installed) {
    throw new OpperError("AGENT_NOT_FOUND", "Docker is not installed", "OpenBot runs in Docker: install Docker Desktop, then launch again.");
  }
}

/** Polls OpenBot's health until it answers, then opens the browser signed in with the install token. */
async function whenStarted(opts: {
  options: OpenbotOptions;
  secrets: OpenbotSecrets;
  stopped: AbortSignal;
}): Promise<void> {
  const local = `http://localhost:${opts.options.port}`;
  const until = Date.now() + READY_WITHIN_MS;
  for (;;) {
    if (opts.stopped.aborted) return;
    const ok = await fetch(`http://127.0.0.1:${opts.options.port}/health`, { signal: opts.stopped }).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() >= until) {
      process.stderr.write(`OpenBot did not answer on port ${opts.options.port} within ${READY_WITHIN_MS / 1000} s; its log is above.\n`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!opts.options.browser) {
    process.stderr.write(`OpenBot is ready at ${local}. Its sign-in link holds the install token in ${opts.secrets.path}.\n`);
    return;
  }
  process.stderr.write(`OpenBot is ready at ${local}. Opening it in your browser…\n`);
  // OpenBot v1.2.3 admits its single user with the install token.
  const enter = `${local}/api/install/enter?token=${encodeURIComponent(opts.secrets.installToken)}&to=/`;
  const [command, args] = browserCommand(enter);
  const opened = run(command, args);
  if (opened.code !== 0) {
    process.stderr.write(`Could not open a browser. Open ${local}/api/install/enter?token=<installToken>&to=/ with the install token in ${opts.secrets.path}.\n`);
  }
}

/**
 * `docker run` with OpenBot's settings. Checks first what it cannot supply
 * (Docker running, Intelligence, a free port), then runs OpenBot attached to
 * this terminal: Ctrl-C stops the container, and the launch prints its summary.
 */
async function spawn(args: string[], routing: OpperRouting): Promise<number> {
  const options = openbotOptions(args);
  const docker = run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  if (docker.code !== 0) {
    throw new OpperError(
      "AGENT_NOT_FOUND",
      `Docker is not running (${(docker.stderr || docker.stdout).trim().split("\n")[0]}).`,
      "Start Docker Desktop, then run the command again.",
    );
  }
  const intelligence = await intelligenceSettings(process.env, process.cwd());
  await portFree(options.port);
  const secrets = await openbotSecrets(options.volume);
  const dockerArgs = dockerRunArgs({
    routing,
    options,
    intelligence,
    image: process.env.OPPER_OPENBOT_IMAGE || OPENBOT_IMAGE,
  });
  process.stderr.write(
    `OpenBot on ${routing.model}, with ${intelligence.mode} CopilotKit Intelligence; its database is the Docker volume ${options.volume}. Ctrl-C stops it.\n`,
  );

  const child = crossSpawn("docker", dockerArgs, {
    stdio: "inherit",
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: routing.apiKey,
      KEY_ENCRYPTION_KEY: secrets.keyEncryptionKey,
      OPENBOT_INSTALL_TOKEN: secrets.installToken,
      CPK_INTELLIGENCE_API_KEY: intelligence.key,
    },
  });
  const stopped = new AbortController();
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      stopped.abort();
      resolve(code ?? (signal ? 130 : 1));
    });
  });
  void whenStarted({ options, secrets, stopped: stopped.signal });
  return exited;
}

export const openbot: AgentAdapter = {
  name: "openbot",
  displayName: "OpenBot",
  docsUrl: "https://github.com/CopilotKit/OpenBot",
  detect,
  isConfigured: async () => (await detect()).installed,
  configure,
  // Nothing of OpenBot's own is changed: the routing lives in the container's environment.
  unconfigure: async () => {},
  spawn,
};
