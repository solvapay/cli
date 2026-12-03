import { describe, it, expect } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { qrMatrix, renderQr } from "../../src/pay/qr.js";
import {
  approvedLines,
  connectScreen,
  payingLine,
  plainConnectUi,
  tildePath,
  visibleWidth,
  waitingLine,
} from "../../src/pay/ui.js";

const strip = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

const prompt = {
  agentName: "Hermes Agent",
  merchantName: "Opper",
  verificationUrl: "https://account.solvapay.test/c/1234-ABCD?environment=sandbox",
  userCode: "1234-ABCD",
  expiresAt: "2026-11-14T10:10:00.000Z",
};

describe("qrMatrix", () => {
  it("picks the smallest version that holds the text", () => {
    expect(qrMatrix("hi")).toHaveLength(21);
    expect(qrMatrix("https://account-dev.solvapay.com/c/KQ7M-RX4D")).toHaveLength(29);
    expect(qrMatrix(prompt.verificationUrl)).toHaveLength(33);
    expect(qrMatrix("x".repeat(106))).toHaveLength(37);
  });

  it("gives no code for a text too long for it, rather than one that cannot be read", () => {
    expect(qrMatrix("x".repeat(107))).toBeNull();
  });

  it("draws the three finder patterns and the timing lines", () => {
    const matrix = qrMatrix(prompt.verificationUrl)!;
    const size = matrix.length;
    const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
    for (const [left, top] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
      const drawn = matrix.slice(top, top + 7).map((row) => row.slice(left, left + 7).map((dark) => (dark ? 1 : 0)).join(""));
      expect(drawn).toEqual(finder);
    }
    for (let i = 8; i < size - 8; i++) {
      expect(matrix[6]![i]).toBe(i % 2 === 0);
      expect(matrix[i]![6]).toBe(i % 2 === 0);
    }
  });

  // Decoded once with macOS CoreImage; pinned here so a change to the encoder shows.
  it("encodes a known link the same way every time", () => {
    const rows = renderQr(qrMatrix("https://account-dev.solvapay.com/c/KQ7M-RX4D")!);
    expect(rows.slice(1, 4)).toEqual([
      "  █▀▀▀▀▀█ ▄ █ ▀ ▀██▀▀▀█ █▀▀▀▀▀█  ",
      "  █ ███ █ ▄▄▄ █▄▀  ▄▀█▀ █ ███ █  ",
      "  █ ▀▀▀ █ ▄█ ▄▄▄███▄ ▀█ █ ▀▀▀ █  ",
    ]);
  });

  it("renders two modules per row with a quiet zone, black on white when coloured", () => {
    const matrix = qrMatrix("hi")!;
    const rows = renderQr(matrix);
    expect(rows).toHaveLength(Math.ceil((21 + 4) / 2));
    expect(rows.every((row) => [...row].length === 25)).toBe(true);
    expect(renderQr(matrix, { color: true })[0]).toMatch(/^\x1b\[38;2;0;0;0;48;2;255;255;255m/);
  });
});

describe("connectScreen", () => {
  it("puts the code beside the instructions on a wide terminal", () => {
    const screen = strip(connectScreen(prompt, { columns: 120, color: false }));
    expect(screen).toContain("SolvaPay");
    expect(screen).toContain("Hermes Agent wants to pay Opper for its model calls.");
    expect(screen).toContain(prompt.verificationUrl);
    expect(screen).toContain("1234-ABCD");
    expect(screen).toContain("Nothing is charged before you approve.");
    // A row that holds both a piece of the code and a piece of the text.
    expect(screen.split("\n").some((line) => line.includes("█") && line.includes("Scan the code"))).toBe(true);
    expect(Math.max(...screen.split("\n").map(visibleWidth))).toBeLessThanOrEqual(120);
  });

  it("stacks them on a narrow one, and drops the code when even that will not fit", () => {
    const stacked = strip(connectScreen(prompt, { columns: 70, color: false })).split("\n");
    expect(stacked.some((line) => line.includes("█"))).toBe(true);
    expect(stacked.some((line) => line.includes("█") && line.includes("Scan"))).toBe(false);

    const bare = strip(connectScreen(prompt, { columns: 30, color: false }));
    expect(bare).not.toContain("█");
    expect(bare).toContain("Open this link on your phone or in a browser");
    expect(bare).toContain(prompt.verificationUrl);
  });
});

describe("the lines around the agent", () => {
  it("counts the request down while it waits", () => {
    expect(strip(waitingLine(0, 582_000, "Enter opens it in your browser"))).toBe(
      "  ⠋ Waiting for your approval · 9:42 left · Enter opens it in your browser",
    );
    expect(strip(waitingLine(3, -5, "x"))).toContain("0:00 left");
  });

  it("keeps the waiting line on one row, however narrow the terminal", () => {
    // A row wider than the terminal wraps, and a wrapped row cannot be redrawn
    // in place: every frame would leave a copy of itself behind.
    const hint = "Enter opens it in your browser";
    for (const columns of [200, 80, 74, 60, 40, 24, 12]) {
      for (const remaining of [600_000, 582_000, 0]) {
        expect(visibleWidth(waitingLine(0, remaining, hint, columns))).toBeLessThan(columns);
      }
    }
    // It gives up the least useful part first: the key hint, then the long wording.
    expect(strip(waitingLine(0, 582_000, hint, 200))).toBe(
      "  ⠋ Waiting for your approval · 9:42 left · Enter opens it in your browser",
    );
    expect(strip(waitingLine(0, 582_000, hint, 60))).toBe("  ⠋ Waiting for your approval · 9:42 left");
    expect(strip(waitingLine(0, 582_000, hint, 30))).toBe("  ⠋ Waiting · 9:42 left");
  });

  it("confirms the approval without printing the key, and shortens the home directory", () => {
    const path = join(homedir(), ".solvapay", "agents", "prov_E4YWS8H8.json");
    const text = strip(approvedLines({ agentName: "Hermes Agent", merchantName: "Opper", agentRef: "agt_1", keyPath: path }));
    expect(text).toContain("✓ Approved  Hermes Agent can pay Opper, within the budget you set.");
    expect(text).toContain("agent agt_1 · key saved to ~/.solvapay/agents/prov_E4YWS8H8.json");
    expect(tildePath("/etc/elsewhere.json")).toBe("/etc/elsewhere.json");
  });

  it("says who is paying whom before the agent starts", () => {
    expect(strip(payingLine({ merchantName: "Opper", model: "claude-haiku-4-5", agentRef: "agt_1" }))).toBe(
      "  ◆ SolvaPay  paying Opper per call · claude-haiku-4-5 · agent agt_1\n\n",
    );
    expect(strip(payingLine({ merchantName: "Opper", agentRef: "agt_1" }))).toContain("paying Opper per call · agent agt_1");
  });

  it("says the same in plain lines where nothing can be drawn", () => {
    const said: string[] = [];
    const ui = plainConnectUi((text) => said.push(text));
    ui.prompt(prompt);
    ui.approved({ agentName: "Hermes Agent", merchantName: "Opper", agentRef: "agt_1", keyPath: "/k.json" });
    ui.close();
    expect(said[0]).toContain(prompt.verificationUrl);
    expect(said[0]).toContain("code 1234-ABCD");
    expect(said[1]).toBe("Connected to Opper as agent agt_1. The key is saved in /k.json.");
    expect(ui.wasCancelled).toBe(false);
  });
});
