/**
 * BOFF-33909: the backup commands reach the agent they are pointed at, with
 * that agent's key, and say what to do when they cannot.
 */
import { describe, expect, it, mock } from "bun:test";

import {
  backupRequest,
  backupUrl,
  isLocalAgentUrl,
  resolveAgentBaseUrl,
  resolveAgentTarget,
  resolveApiKey,
  resolveProfile,
  type AgentTarget,
} from "../agent-client.js";

const target: AgentTarget = {
  baseUrl: "http://localhost:3205",
  profile: "default",
  headers: { "x-agent-api-key": "k" },
};

function answer(status: number, body: string): typeof fetch {
  return mock(() =>
    Promise.resolve(new Response(body, { status })),
  ) as unknown as typeof fetch;
}

describe("resolveAgentBaseUrl", () => {
  it("prefers the flag, then the environment, then the host", () => {
    const host = { getAgentBaseUrl: () => "http://localhost:3105/" };
    expect(
      resolveAgentBaseUrl({ agentUrl: "http://localhost:1/" }, host, {}),
    ).toBe("http://localhost:1");
    expect(
      resolveAgentBaseUrl({}, host, { AGENT_URL: "http://localhost:2" }),
    ).toBe("http://localhost:2");
    expect(resolveAgentBaseUrl({}, host, {})).toBe("http://localhost:3105");
    expect(resolveAgentBaseUrl({}, undefined, {})).toBe(
      "http://localhost:3005",
    );
  });
});

describe("resolveProfile", () => {
  it("uses VIBECONTROLS_PROFILE and refuses an invalid name", () => {
    expect(resolveProfile({})).toBe("default");
    expect(resolveProfile({ VIBECONTROLS_PROFILE: "acw" })).toBe("acw");
    expect(() => resolveProfile({ VIBECONTROLS_PROFILE: "../x" })).toThrow(
      "not a valid profile name",
    );
  });
});

describe("resolveApiKey", () => {
  it("asks the host for the key of the agent at that URL first", async () => {
    const getConfig = mock((key: string) =>
      Promise.resolve(
        key === "static-api-key:http://localhost:3305" ? "second" : "first",
      ),
    );
    expect(
      await resolveApiKey({ getConfig }, "http://localhost:3305", {}),
    ).toBe("second");
  });

  it("falls back to the key of the agent the CLI targets (older agents)", async () => {
    const getConfig = mock((key: string) =>
      Promise.resolve(key === "static-api-key" ? "first" : undefined),
    );
    expect(
      await resolveApiKey({ getConfig }, "http://localhost:3305", {}),
    ).toBe("first");
  });

  it("uses AGENT_API_KEY for a local agent and never sends it elsewhere unasked", async () => {
    expect(
      await resolveApiKey(undefined, "http://127.0.0.1:3005", {
        AGENT_API_KEY: "env",
      }),
    ).toBe("env");
    await expect(
      resolveApiKey(undefined, "https://agent.example.com", {
        AGENT_API_KEY: "env",
      }),
    ).rejects.toThrow("Refusing to send AGENT_API_KEY");
    expect(
      await resolveApiKey(undefined, "https://agent.example.com", {
        AGENT_API_KEY: "env",
        VIBECONTROLS_SEND_API_KEY_TO_REMOTE: "1",
      }),
    ).toBe("env");
  });

  it("gives a remote agent no local key", async () => {
    const getConfig = mock(() => Promise.resolve("local"));
    expect(
      await resolveApiKey({ getConfig }, "https://agent.example.com", {}),
    ).toBeUndefined();
    expect(getConfig).not.toHaveBeenCalled();
  });

  it("treats a failing host as no key", async () => {
    const getConfig = mock(() => Promise.reject(new Error("locked")));
    expect(
      await resolveApiKey({ getConfig }, "http://localhost:3005", {}),
    ).toBeUndefined();
  });
});

describe("isLocalAgentUrl and backupUrl", () => {
  it("knows this machine", () => {
    expect(isLocalAgentUrl("http://[::1]:3005")).toBe(true);
    expect(isLocalAgentUrl("http://10.0.0.2:3005")).toBe(false);
    expect(isLocalAgentUrl("not a url")).toBe(false);
  });

  it("builds the profile-scoped path", () => {
    expect(backupUrl({ ...target, profile: "a b" }, "/status")).toBe(
      "http://localhost:3205/api/profiles/a%20b/backup/status",
    );
  });

  it("puts the key in the headers of the target", async () => {
    const t = await resolveAgentTarget(
      { agentUrl: "http://localhost:3205" },
      { getConfig: () => Promise.resolve("k") },
      {},
    );
    expect(t.headers).toEqual({ "x-agent-api-key": "k" });
  });
});

describe("backupRequest", () => {
  it("returns the agent's JSON", async () => {
    const data = await backupRequest<{ ok: boolean }>(
      target,
      "GET",
      "/status",
      undefined,
      answer(200, '{"ok":true}'),
    );
    expect(data.ok).toBe(true);
  });

  it("says how to sign in on 401", async () => {
    await expect(
      backupRequest(target, "GET", "/status", undefined, answer(401, "{}")),
    ).rejects.toThrow("vibe key show --show-secret");
  });

  it("says how to install the plugin on 404", async () => {
    await expect(
      backupRequest(target, "GET", "/status", undefined, answer(404, "")),
    ).rejects.toThrow(
      "vibe plugin install @vibecontrols/vibe-plugin-agent-backup",
    );
  });

  it("shows the agent's own error", async () => {
    await expect(
      backupRequest(
        target,
        "POST",
        "/run",
        undefined,
        answer(500, '{"error":"disk full"}'),
      ),
    ).rejects.toThrow("POST /run failed (500): disk full");
  });

  it("says when the answer is not JSON", async () => {
    await expect(
      backupRequest(target, "GET", "/status", undefined, answer(200, "<html>")),
    ).rejects.toThrow("did not answer with JSON");
  });

  it("names the next step when no agent answers", async () => {
    const refused = mock(() =>
      Promise.reject(
        Object.assign(new Error("Unable to connect"), { code: "ECONNREFUSED" }),
      ),
    ) as unknown as typeof fetch;
    await expect(
      backupRequest(target, "GET", "/status", undefined, refused),
    ).rejects.toThrow("vibe list");
  });

  it("sends a JSON body", async () => {
    const seen: RequestInit[] = [];
    const f = mock((_url: string, init: RequestInit) => {
      seen.push(init);
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    }) as unknown as typeof fetch;
    await backupRequest(target, "PUT", "/config", { a: 1 }, f);
    expect(seen[0]?.body).toBe('{"a":1}');
    expect((seen[0]?.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
  });
});
