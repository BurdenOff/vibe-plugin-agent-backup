/**
 * BOFF-33909: a `vibe backup` command whose action failed ends with exit
 * code 1, so a script or a scheduler sees the failure; one that worked
 * leaves the exit code alone.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Command } from "commander";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { registerBackupCommands } from "../commands.js";

type Answer = { status: number; body: unknown };

let server: ReturnType<typeof Bun.serve>;
let answers: Record<string, Answer>;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  answers = {};
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      const a = answers[`${req.method} ${path}`];
      if (!a) return Response.json({ error: "unexpected" }, { status: 500 });
      return Response.json(a.body, { status: a.status });
    },
  });
  savedExitCode = process.exitCode;
  process.exitCode = 0;
});

afterEach(() => {
  server.stop(true);
  // Assigning undefined does not clear an exit code that was set, and a
  // leftover 1 would fail the whole test run: put back 0 instead.
  process.exitCode = savedExitCode ?? 0;
});

function hostFor(baseUrl: string): HostServices {
  // The agent client reads only these two host services.
  return {
    getAgentBaseUrl: () => baseUrl,
    getConfig: async (key: string) =>
      key === `static-api-key:${baseUrl}` ? "test-key" : undefined,
  } as unknown as HostServices;
}

async function run(args: string[]): Promise<{ out: string; err: string }> {
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const program = new Command();
  program.exitOverride();
  registerBackupCommands(program, hostFor(baseUrl));
  let out = "";
  let err = "";
  const log = spyOn(console, "log").mockImplementation((...a) => {
    out += `${a.join(" ")}\n`;
  });
  const error = spyOn(console, "error").mockImplementation((...a) => {
    err += `${a.join(" ")}\n`;
  });
  const write = spyOn(process.stdout, "write").mockImplementation(
    (chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    },
  );
  try {
    await program.parseAsync(["node", "vibe", "backup", ...args, "--plain"]);
  } finally {
    log.mockRestore();
    error.mockRestore();
    write.mockRestore();
  }
  return { out, err };
}

const RUN = "POST /api/profiles/default/backup/run";
const RESTORE = "POST /api/profiles/default/backup/restore";
const TEST = "POST /api/profiles/default/backup/test-connection";
const CONFIG = "PUT /api/profiles/default/backup/config";

describe("vibe backup exit codes", () => {
  it("run: a failed backup exits 1 and says why", async () => {
    answers[RUN] = {
      status: 200,
      body: { ok: false, error: "the workspace refused this agent (403)" },
    };
    const { err } = await run(["run"]);
    expect(err).toContain("Backup failed:");
    expect(process.exitCode).toBe(1);
  });

  it("run: a completed backup keeps exit code 0", async () => {
    answers[RUN] = {
      status: 200,
      body: {
        ok: true,
        backup: {
          id: "b1",
          dbSizeBytes: 2048,
          storagePath: "p",
          durationMs: 5,
        },
      },
    };
    const { out } = await run(["run"]);
    expect(out).toContain("Backup completed: b1");
    expect(process.exitCode).toBe(0);
  });

  it("run --json: a failed backup still exits 1", async () => {
    answers[RUN] = { status: 200, body: { ok: false, error: "boom" } };
    const result = await run(["run", "--json"]);
    expect(JSON.parse(result.out).ok).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("restore: a refused restore exits 1", async () => {
    answers[RESTORE] = {
      status: 200,
      body: { success: false, message: "backup not found" },
    };
    const { out } = await run(["restore", "missing"]);
    expect(out).toContain("Restore failed: backup not found");
    expect(process.exitCode).toBe(1);
  });

  it("test: a failed connection test exits 1", async () => {
    answers[TEST] = { status: 200, body: { ok: false, message: "403" } };
    const { out } = await run(["test"]);
    expect(out).toContain("Connection failed: 403");
    expect(process.exitCode).toBe(1);
  });

  it("test: a working connection keeps exit code 0", async () => {
    answers[TEST] = { status: 200, body: { ok: true, message: "wspace" } };
    const { out } = await run(["test"]);
    expect(out).toContain("Connection OK: wspace");
    expect(process.exitCode).toBe(0);
  });

  it("config set: a refused update exits 1 and says so", async () => {
    answers[CONFIG] = { status: 200, body: { ok: false } };
    const { err } = await run(["config", "set", "enabled", "true"]);
    expect(err).toContain("Could not update enabled.");
    expect(process.exitCode).toBe(1);
  });

  it("config with a missing value prints the usage and exits 1", async () => {
    const { err } = await run(["config", "set", "enabled"]);
    expect(err).toContain("Usage: vibe backup config");
    expect(process.exitCode).toBe(1);
  });
});
