/**
 * BOFF-33915: `vibe backup delete` removes a backup through the agent and
 * says what to do when it cannot.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { deleteBackup } from "../commands.js";

const host = {
  getAgentBaseUrl: () => "http://localhost:3205",
  getConfig: async (key: string) =>
    key === "static-api-key:http://localhost:3205" ? "key-3205" : undefined,
} as unknown as HostServices;

const seen: Array<{ url: string; method: string | undefined }> = [];
let restore: (() => void) | undefined;

function agentAnswers(status: number, body: unknown): void {
  const answer = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), method: init?.method });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect }),
  );
  restore = () => spy.mockRestore();
}

afterEach(() => {
  restore?.();
  restore = undefined;
  seen.length = 0;
});

describe("deleteBackup", () => {
  it("sends DELETE for the backup to the targeted agent", async () => {
    agentAnswers(200, { ok: true, message: "Deleted" });
    const result = await deleteBackup(host, {}, "b 1");
    expect(result).toEqual({ ok: true, message: "Deleted" });
    expect(seen).toEqual([
      {
        url: "http://localhost:3205/api/profiles/default/backup/backups/b%201",
        method: "DELETE",
      },
    ]);
  });

  it("explains an unknown id and points at the list", async () => {
    agentAnswers(404, { ok: false, message: "Not found" });
    const result = await deleteBackup(host, {}, "missing");
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      "No backup missing on this agent. See the ids with 'vibe backup list'.",
    );
  });

  it("says the backup stays listed when the stored file could not be removed", async () => {
    agentAnswers(502, {
      ok: false,
      error:
        "Could not delete the remote backup file: workspace files is unavailable",
      message: "Remote backup deletion failed; local record retained for retry",
    });
    const result = await deleteBackup(host, {}, "b1");
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      "The stored file could not be deleted: Could not delete the remote backup file: workspace files is unavailable. The backup stays listed; run the command again.",
    );
  });

  it("leaves other refusals to the agent client's own message", async () => {
    agentAnswers(401, {});
    await expect(deleteBackup(host, {}, "b1")).rejects.toThrow(
      /refused the request \(401\)/,
    );
  });
});
