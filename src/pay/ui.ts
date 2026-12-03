/**
 * What the person at the keyboard sees while a launch pays with SolvaPay: the
 * approval screen (a QR code for a phone, the link and its code), a line that
 * counts the request down while the owner decides, the confirmation, and the
 * one-line reminder of who is paying before the agent takes the terminal.
 *
 * Everything goes to stderr so the agent's stdout stays clean. On a terminal
 * it is drawn; anywhere else (a pipe, CI, a test) it is the same facts as
 * plain lines.
 */
import { homedir } from "node:os";
import { brand } from "../ui/colors.js";
import { openBrowser } from "../util/open-browser.js";
import { qrMatrix, renderQr } from "./qr.js";

function paint(r: number, g: number, b: number): (text: string) => string {
  return (text) => (process.env.NO_COLOR ? text : `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`);
}

/** SolvaPay's own colours, so its part of the launch reads as its own. */
export const tone = {
  /** Brand orange. */
  mark: paint(255, 90, 31),
  /** Money in, success, ticks. */
  ok: paint(86, 219, 77),
  dim: brand.dim,
  bold: brand.bold,
};

const ANSI = /\x1b\[[0-9;]*m/g;
const INDENT = "  ";
const GUTTER = "   ";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Columns `text` takes on screen, colour codes not counted. */
export function visibleWidth(text: string): number {
  return [...text.replace(ANSI, "")].length;
}

/** `~/…` for a path under the home directory: shorter, and no user name on a shared screen. */
export function tildePath(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export const brandLine = (rest: string): string => `${INDENT}${tone.mark("◆")} ${tone.bold("SolvaPay")}  ${rest}`;

export interface ConnectPrompt {
  agentName: string;
  merchantName: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
}

/** The approval screen: what is being asked, and the two ways to answer it. */
export function connectScreen(prompt: ConnectPrompt, opts: { columns: number; color: boolean }): string {
  const matrix = qrMatrix(prompt.verificationUrl);
  const qr = matrix ? renderQr(matrix, { color: opts.color }) : [];
  const qrWidth = qr.length > 0 ? visibleWidth(qr[0]!) : 0;

  const text = [
    `${tone.bold(prompt.agentName)} wants to pay ${tone.bold(prompt.merchantName)} for its model calls.`,
    "",
    "Scan the code with your phone, or open",
    tone.mark(prompt.verificationUrl),
    "",
    `${tone.dim("Code")}  ${tone.bold(prompt.userCode)}`,
    "",
    tone.dim("You set a monthly budget and approve with a passkey."),
    tone.dim("Nothing is charged before you approve."),
  ];
  const textWidth = Math.max(...text.map(visibleWidth));
  const header = brandLine(tone.dim("pay per call · no account or API key to set up"));

  const lines: string[] = ["", header, ""];
  if (qr.length > 0 && INDENT.length + qrWidth + GUTTER.length + textWidth <= opts.columns) {
    // Side by side, the text centred against the code.
    const offset = Math.max(0, Math.floor((qr.length - text.length) / 2));
    for (let row = 0; row < Math.max(qr.length, text.length + offset); row++) {
      const left = qr[row] ?? " ".repeat(qrWidth);
      const right = text[row - offset] ?? "";
      lines.push(`${INDENT}${left}${GUTTER}${right}`.trimEnd());
    }
  } else {
    if (qr.length > 0 && INDENT.length + qrWidth <= opts.columns) {
      for (const row of qr) lines.push(`${INDENT}${row}`);
      lines.push("");
    } else {
      // No room for the code: the link has to carry it.
      text[2] = "Open this link on your phone or in a browser";
    }
    for (const row of text) lines.push(`${INDENT}${row}`.trimEnd());
  }
  lines.push("");
  return lines.join("\n") + "\n";
}

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The line under the approval screen while the owner decides. It is redrawn in
 * place, which only works on one row: a line wider than the terminal wraps, and
 * every frame then leaves a copy behind. So it stays under `columns`, giving up
 * the key hint first, then the long wording, then the countdown.
 */
export function waitingLine(frame: number, remainingMs: number, hint: string, columns = Infinity): string {
  const lead = `${INDENT}${tone.mark(SPINNER[frame % SPINNER.length]!)} `;
  const left = `· ${countdown(remainingMs)} left`;
  const wordings = [
    `Waiting for your approval ${tone.dim(`${left} · ${hint}`)}`,
    `Waiting for your approval ${tone.dim(left)}`,
    `Waiting ${tone.dim(left)}`,
    "Waiting",
  ];
  // One column spare: a row filled to the edge wraps on some terminals.
  const room = columns - 1 - visibleWidth(lead);
  return lead + (wordings.find((wording) => visibleWidth(wording) <= room) ?? "");
}

export interface Connected {
  agentName: string;
  merchantName: string;
  agentRef: string;
  keyPath: string;
}

export function approvedLines(done: Connected): string {
  return [
    `${INDENT}${tone.ok("✓")} ${tone.bold("Approved")}  ${done.agentName} can pay ${done.merchantName}, within the budget you set.`,
    `${INDENT}  ${tone.dim(`agent ${done.agentRef} · key saved to ${tildePath(done.keyPath)}`)}`,
    "",
  ].join("\n") + "\n";
}

/** One line before the agent takes the terminal: who pays whom, for which model. */
export function payingLine(opts: { merchantName: string; model?: string | undefined; agentRef: string }): string {
  const parts = [`paying ${opts.merchantName} per call`, opts.model, `agent ${opts.agentRef}`].filter(Boolean);
  return `${brandLine(tone.dim(parts.join(" · ")))}\n\n`;
}

/** The connect step as its owner follows it. */
export interface ConnectUi {
  /** The request is open: show where to approve it. */
  prompt(prompt: ConnectPrompt): void;
  /** The owner approved and the key is saved. */
  approved(done: Connected): void;
  /** Resolves if the person at the keyboard gives up (Ctrl+C); never otherwise. */
  readonly cancelled: Promise<void>;
  readonly wasCancelled: boolean;
  /** Stop drawing and hand the terminal back. Safe to call more than once. */
  close(): void;
}

/** The same facts as lines of text, for a pipe, a log or a test. */
export function plainConnectUi(say: (text: string) => void): ConnectUi {
  return {
    prompt(prompt) {
      say(
        [
          "Pay with SolvaPay",
          `  ${prompt.agentName} has no agent key for ${prompt.merchantName} on this machine yet. Approve this connection on your phone or in a browser:`,
          `  ${prompt.verificationUrl}`,
          `  (code ${prompt.userCode}, valid until ${prompt.expiresAt})`,
          "  You sign in to SolvaPay, set a monthly budget and approve with a passkey. Nothing is charged before you approve.",
          "  Waiting for your approval…",
        ].join("\n"),
      );
    },
    approved(done) {
      say(`Connected to ${done.merchantName} as agent ${done.agentRef}. The key is saved in ${done.keyPath}.`);
    },
    cancelled: new Promise<void>(() => {}),
    wasCancelled: false,
    close() {},
  };
}

/**
 * The drawn version, for a terminal: the screen once, then one line redrawn
 * in place. While it waits it owns the keyboard: Enter opens the link in the
 * browser, Ctrl+C gives up.
 */
export function terminalConnectUi(
  out: NodeJS.WriteStream = process.stderr,
  input: NodeJS.ReadStream = process.stdin,
): ConnectUi {
  let timer: NodeJS.Timeout | undefined;
  let onKey: ((chunk: Buffer) => void) | undefined;
  let closed = false;
  let wasCancelled = false;
  let cancel: () => void = () => {};
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const restoreCursor = (): void => {
    out.write("\x1b[?25h");
  };

  const ui: ConnectUi = {
    prompt(prompt) {
      // A terminal that does not say how wide it is reports 0 columns, not none.
      out.write(connectScreen(prompt, { columns: out.columns || 80, color: !process.env.NO_COLOR }));

      const expires = Date.parse(prompt.expiresAt);
      const keys = input.isTTY === true;
      let hint = keys ? "Enter opens it in your browser" : "open the link to continue";
      let frame = 0;
      const draw = (): void => {
        const remaining = Number.isFinite(expires) ? expires - Date.now() : 0;
        // Asked for each frame: the window can be resized, or zoomed for a demo, while it waits.
        out.write(`\r\x1b[2K${waitingLine(frame++, remaining, hint, out.columns || 80)}`);
      };
      out.write("\x1b[?25l");
      process.once("exit", restoreCursor);
      draw();
      timer = setInterval(draw, 90);

      if (keys) {
        onKey = (chunk) => {
          for (const byte of chunk) {
            if (byte === 0x03 || byte === 0x04) {
              wasCancelled = true;
              cancel();
            } else if (byte === 0x0d || byte === 0x0a) {
              openBrowser(prompt.verificationUrl);
              hint = "opened in your browser";
            }
          }
        };
        input.setRawMode(true);
        input.resume();
        input.on("data", onKey);
      }
    },
    approved(done) {
      ui.close();
      out.write(approvedLines(done));
    },
    cancelled,
    get wasCancelled() {
      return wasCancelled;
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      if (onKey) {
        input.off("data", onKey);
        input.setRawMode(false);
        input.pause();
      }
      if (timer) out.write("\r\x1b[2K");
      restoreCursor();
      process.off("exit", restoreCursor);
    },
  };
  return ui;
}
