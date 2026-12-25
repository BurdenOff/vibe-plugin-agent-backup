/**
 * BOFF-33909: the backup commands reach the agent they are pointed at, with
 * that agent's key, and say what to do when they cannot. The client itself
 * is the plugin SDK's (tested there); these cover how backup uses it.
 */
import { describe, expect, it, mock } from "bun:test";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  backupRequest,
  resolveAgentTarget,
  type AgentTarget,
} from "../agent-client.js";

const target: AgentTarget = {
  baseUrl: "http://localhost:3205",
  profile: "default",
  headers: { "x-agent-api-key": "k" },
};

interface Seen {
  url: string;
  init: RequestInit;
}

function answer(
  status: number,
  body: string,
): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = mock((url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Promise.resolve(new Response(body, { status }));
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

// The agent client reads only these two host services.
const host = {
  getAgentBaseUrl: () => "http://localhost:3205",
  getConfig: async (key: string) =>
    key === "static-api-key:http://localhost:3205" ? "key-3205" : undefined,
} as unknown as HostServices;

describe("resolveAgentTarget", () => {
  it("uses the host's agent and the key for that agent", async () => {
    const t = await resolveAgentTarget({}, host, {});
    expect(t).toEqual({
      baseUrl: "http://localhost:3205",
      profile: "default",
      headers: { "x-agent-api-key": "key-3205" },
    });
  });

  it("still honours VIBE_AGENT_API_KEY, which these commands documented before", async () => {
    const t = await resolveAgentTarget(
      { agentUrl: "http://localhost:3305" },
      host,
      { VIBE_AGENT_API_KEY: "legacy", VIBECONTROLS_PROFILE: "work" },
    );
    expect(t.baseUrl).toBe("http://localhost:3305");
    expect(t.profile).toBe("work");
    expect(t.headers).toEqual({ "x-agent-api-key": "legacy" });
  });
});

describe("backupRequest", () => {
  it("calls the profile-scoped backup path with the key", async () => {
    const { fetchImpl, seen } = answer(200, '{"enabled":true}');
    const data = await backupRequest<{ enabled: boolean }>(
      target,
      "GET",
      "/status",
      undefined,
      fetchImpl,
    );
    expect(data.enabled).toBe(true);
    expect(seen[0]?.url).toBe(
      "http://localhost:3205/api/profiles/default/backup/status",
    );
    expect(seen[0]?.init.headers).toEqual({ "x-agent-api-key": "k" });
  });

  it("sends a JSON body", async () => {
    const { fetchImpl, seen } = answer(200, '{"ok":true}');
    await backupRequest(target, "PUT", "/config", { enabled: true }, fetchImpl);
    expect(seen[0]?.init.method).toBe("PUT");
    expect(seen[0]?.init.body).toBe('{"enabled":true}');
  });

  it("says how to sign in on 401", async () => {
    const { fetchImpl } = answer(401, "{}");
    await expect(
      backupRequest(target, "GET", "/status", undefined, fetchImpl),
    ).rejects.toThrow("vibe key show --show-secret");
  });

  it("says how to install the plugin when the agent has no backup route", async () => {
    const { fetchImpl } = answer(404, "");
    await expect(
      backupRequest(target, "GET", "/status", undefined, fetchImpl),
    ).rejects.toThrow(
      "vibe plugin install @vibecontrols/vibe-plugin-agent-backup",
    );
  });

  it("shows the plugin's own 404, such as an unknown backup", async () => {
    const { fetchImpl } = answer(404, '{"error":"Backup b1 not found"}');
    await expect(
      backupRequest(target, "GET", "/b1", undefined, fetchImpl),
    ).rejects.toThrow("GET /backup/b1 failed (404): Backup b1 not found");
  });

  it("shows the agent's own error", async () => {
    const { fetchImpl } = answer(500, '{"error":"disk full"}');
    await expect(
      backupRequest(target, "POST", "/run", undefined, fetchImpl),
    ).rejects.toThrow("POST /backup/run failed (500): disk full");
  });

  it("says when the answer is not JSON", async () => {
    const { fetchImpl } = answer(200, "<html>");
    await expect(
      backupRequest(target, "GET", "/status", undefined, fetchImpl),
    ).rejects.toThrow("did not answer with JSON");
  });
});
