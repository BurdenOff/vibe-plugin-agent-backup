/**
 * BOFF-33915: a refused workspace files call names the cause and the next step.
 *
 * On a freshly linked agent the gateway answered every backup call with
 * "Gateway request failed at <url>: You don't have permission to do that. (403)",
 * and Test Connection and Backup Now showed exactly that.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WorkspaceFilesError,
  classifyWorkspaceFilesFailure,
} from "../storage/workspace-errors.js";
import { WspaceStorageTarget } from "../storage/wspace-target.js";
import type { AgentHostServices } from "../types.js";

const FORBIDDEN =
  "Gateway request failed at https://graphqlworkspaces.burdenoff.com/workspaces/graphql: You don't have permission to do that. (403)";

/** What the production gateway answered on a workspace whose plan grants no folders (25 Dec). */
const NO_FOLDERS =
  "Gateway request failed at https://graphqlworkspaces.burdenoff.com/workspaces/graphql: Your workspace's plan does not include folders. A workspace admin can review the plan and upgrade, or contact support. (429)";

type Answer =
  | { data?: Record<string, unknown>; errors?: Array<{ message: string }> }
  | Error;

interface Stub {
  host: AgentHostServices;
  calls: string[];
  warnings: string[];
}

/** Host services with a scripted `workspaceQuery`: each answer is matched by the first operation name it names. */
function stubHost(
  answers: Record<string, Answer>,
  options: { linked?: boolean } = {},
): Stub {
  const calls: string[] = [];
  const warnings: string[] = [];
  const stub = {
    logger: {
      debug: () => {},
      info: () => {},
      warn: (_source: string, message: string) => warnings.push(message),
      error: () => {},
    },
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async () => true,
      list: async () => [],
    },
    isGatewayConfigured: () => options.linked ?? true,
    getAgentRecordId: async () => "agent-1",
    getWorkspaceId: async () => "ws-1",
    async workspaceQuery<T>(query: string) {
      const name = Object.keys(answers).find((key) => query.includes(key));
      calls.push(name ?? query);
      const answer = name ? answers[name] : { data: {} };
      if (answer instanceof Error) throw answer;
      return answer as { data?: T; errors?: Array<{ message: string }> };
    },
  };
  // The stub carries only the members WspaceStorageTarget uses; the rest of the
  // agent's host surface is irrelevant to these tests.
  return { host: stub as unknown as AgentHostServices, calls, warnings };
}

describe("classifyWorkspaceFilesFailure", () => {
  it("reads the gateway's 403 as a permission refusal", () => {
    expect(classifyWorkspaceFilesFailure(FORBIDDEN)).toBe("permission");
    expect(classifyWorkspaceFilesFailure("FORBIDDEN: default:deny")).toBe(
      "permission",
    );
  });

  it("reads 401 and expired credentials as unauthenticated", () => {
    expect(
      classifyWorkspaceFilesFailure(
        "Gateway request failed at https://x/graphql: Session expired (401)",
      ),
    ).toBe("unauthenticated");
  });

  it("reads 5xx and network failures as unavailable", () => {
    expect(classifyWorkspaceFilesFailure("Internal Server Error (500)")).toBe(
      "unavailable",
    );
    expect(classifyWorkspaceFilesFailure("Bad gateway (502)")).toBe(
      "unavailable",
    );
    expect(classifyWorkspaceFilesFailure("fetch failed: ECONNREFUSED")).toBe(
      "unavailable",
    );
  });

  it("reads a plan refusal as quota, before the 429 is taken for anything else", () => {
    expect(classifyWorkspaceFilesFailure(NO_FOLDERS)).toBe("quota");
    expect(classifyWorkspaceFilesFailure("Folder quota exhausted")).toBe(
      "quota",
    );
    expect(
      classifyWorkspaceFilesFailure(
        "You have reached your plan's limit for file storage. Free some up or upgrade your plan to add more. (429)",
      ),
    ).toBe("quota");
    expect(
      classifyWorkspaceFilesFailure("Free usage allowance reached (429)"),
    ).toBe("quota");
    expect(
      classifyWorkspaceFilesFailure("QUOTA_EXCEEDED: storage limit reached"),
    ).toBe("quota");
  });

  it("reads a rate limit as unavailable", () => {
    expect(
      classifyWorkspaceFilesFailure("Too many requests, slow down (429)"),
    ).toBe("unavailable");
    expect(
      classifyWorkspaceFilesFailure("Request rate limit reached (429)"),
    ).toBe("unavailable");
  });

  it("leaves anything else as other", () => {
    expect(classifyWorkspaceFilesFailure("Folder name too long")).toBe("other");
  });
});

describe("WorkspaceFilesError", () => {
  it("keeps the cause and adds the next step for a permission refusal", () => {
    const error = new WorkspaceFilesError(
      "start the backup upload",
      new Error(FORBIDDEN),
    );
    expect(error.failure).toBe("permission");
    expect(error.detail).toBe(FORBIDDEN);
    expect(error.message).toBe(
      "Could not start the backup upload: the workspace refused this agent's credentials (403). Try again in 10 minutes, run 'vibe setup' to relink, or use Custom S3 storage.",
    );
  });

  it("tells an unauthenticated agent to link again", () => {
    const error = new WorkspaceFilesError("list the backup files", "(401)");
    expect(error.message).toContain("Run 'vibe setup' to link the agent again");
  });

  it("names an unknown error instead of printing an empty cause", () => {
    const error = new WorkspaceFilesError("list the backup files", "  ");
    expect(error.message).toBe(
      "Could not list the backup files: unknown error. Retry; if it keeps failing, see 'vibe logs'.",
    );
  });

  it("drops the gateway URL prefix and shortens a long cause", () => {
    const long = `Gateway request failed at https://graphqlworkspaces.burdenoff.com/workspaces/graphql: ${"x".repeat(300)}`;
    const error = new WorkspaceFilesError("list the backup files", long);
    expect(error.message).not.toContain("graphqlworkspaces");
    expect(error.message).toContain("…");
    expect(error.detail).toBe(long);
  });

  it("names the plan refusal and says who can lift it", () => {
    const error = new WorkspaceFilesError(
      "create the backup folder 'backups'",
      NO_FOLDERS,
    );
    expect(error.failure).toBe("quota");
    expect(error.message).toBe(
      "Could not create the backup folder 'backups': Your workspace's plan does not include folders (429). Ask a workspace admin to raise the plan's limit, or use Custom S3 storage.",
    );
    expect(error.message.length).toBeLessThanOrEqual(200);
    expect(error.detail).toBe(NO_FOLDERS);
  });

  it("names an outage with its cause", () => {
    const error = new WorkspaceFilesError(
      "list the backup files",
      new Error("fetch failed: ECONNREFUSED"),
    );
    expect(error.message).toBe(
      "Could not list the backup files: workspace files is unavailable (fetch failed: ECONNREFUSED). Check the network, then retry.",
    );
  });

  it("quotes the status only when the gateway gave one", () => {
    const error = new WorkspaceFilesError(
      "list the backup files",
      "FORBIDDEN: default:deny",
    );
    expect(error.failure).toBe("permission");
    expect(error.message).toStartWith(
      "Could not list the backup files: the workspace refused this agent's credentials. Try again",
    );
  });

  it("keeps every message within the 200 characters the web app shows", () => {
    const actions = [
      `look up the backup folder '${"very-long-agent-name-".repeat(10)}'`,
      "look up the backup folder 'vibecontrols'",
      "list the backup files before deleting one",
      "get a download link for the backup",
    ];
    const causes = [
      FORBIDDEN,
      NO_FOLDERS,
      `${"quota ".repeat(60)}(429)`,
      "Session expired (401)",
      `fetch failed ${"y".repeat(200)}`,
      "z".repeat(400),
    ];
    for (const action of actions)
      for (const cause of causes)
        expect(
          new WorkspaceFilesError(action, cause).message.length,
        ).toBeLessThanOrEqual(200);
  });
});

describe("WspaceStorageTarget errors (BOFF-33915)", () => {
  it("Test Connection explains a 403 instead of passing the bare gateway text through", async () => {
    const { host } = stubHost({ getStorageUsage: new Error(FORBIDDEN) });
    const result = await new WspaceStorageTarget(host).testConnection("laptop");
    expect(result.ok).toBe(false);
    expect(result.message).toContain(
      "Could not read the workspace storage usage:",
    );
    expect(result.message).toContain("(403)");
    expect(result.message).toContain("vibe setup");
  });

  it("Test Connection also proves the backup folder can be prepared", async () => {
    const { host, calls } = stubHost({
      getStorageUsage: { data: { getStorageUsage: { totalSize: "0" } } },
      getFoldersInFolder: { data: { getFoldersInFolder: { folders: [] } } },
      createFolder: {
        errors: [{ message: "You don't have permission to do that." }],
      },
    });
    const result = await new WspaceStorageTarget(host).testConnection("laptop");
    expect(result.ok).toBe(false);
    expect(result.message).toContain(
      "Could not create the backup folder 'backups':",
    );
    expect(calls).toEqual([
      "getStorageUsage",
      "getFoldersInFolder",
      "createFolder",
    ]);
  });

  it("Test Connection names the backup location when everything works", async () => {
    let folderSeq = 0;
    const { host } = stubHost({
      getStorageUsage: { data: { getStorageUsage: { totalSize: "0" } } },
      getFoldersInFolder: { data: { getFoldersInFolder: { folders: [] } } },
    });
    const query = host.workspaceQuery.bind(host);
    host.workspaceQuery = async <T>(
      q: string,
      variables?: Record<string, unknown>,
    ) => {
      if (q.includes("createFolder")) {
        folderSeq += 1;
        const input = variables?.["input"] as { name: string };
        return {
          data: {
            createFolder: { id: `f${folderSeq}`, name: input.name, path: "" },
          } as T,
        };
      }
      return query<T>(q, variables);
    };
    const result = await new WspaceStorageTarget(host).testConnection("laptop");
    expect(result).toEqual({
      ok: true,
      message:
        "Connected to workspace files; backups go to backups/vibecontrols/agents/laptop",
    });
    expect(folderSeq).toBe(4);
  });

  it("Test Connection on an unlinked agent says how to link it", async () => {
    const { host, calls } = stubHost({}, { linked: false });
    const result = await new WspaceStorageTarget(host).testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Run 'vibe setup' to link it");
    expect(calls).toEqual([]);
  });

  it("Backup Now fails with the explained error when the folder lookup is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bk-err-"));
    try {
      const file = join(dir, "snap.db");
      writeFileSync(file, "x");
      const { host, calls } = stubHost({
        getFoldersInFolder: new Error(FORBIDDEN),
      });
      const error = await new WspaceStorageTarget(host)
        .upload(file, "laptop", "2026-12-25T00-00-00-000Z")
        .then(
          () => null,
          (err: unknown) => err,
        );
      expect(error).toBeInstanceOf(WorkspaceFilesError);
      expect((error as WorkspaceFilesError).message).toContain(
        "Could not look up the backup folder 'backups':",
      );
      // A refused lookup stops there instead of trying to create folders anyway.
      expect(calls).toEqual(["getFoldersInFolder"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Backup Now completes the upload with the size it started it with", async () => {
    // wspace-files-svc requires CompleteUploadInput.fileSize (it records the
    // bytes against the storage quota); without it the gateway refused every
    // completeUpload after the file was already in storage (25 Dec, Linux).
    const dir = mkdtempSync(join(tmpdir(), "bk-up-"));
    const realFetch = globalThis.fetch;
    try {
      const file = join(dir, "snap.db");
      writeFileSync(file, "12345");
      const inputs: Record<string, Record<string, unknown>> = {};
      const { host } = stubHost({});
      host.workspaceQuery = async <T>(
        q: string,
        variables?: Record<string, unknown>,
      ) => {
        const input = (variables?.["input"] ?? {}) as Record<string, unknown>;
        if (q.includes("getFoldersInFolder"))
          return { data: { getFoldersInFolder: { folders: [] } } as T };
        if (q.includes("createFolder"))
          return {
            data: {
              createFolder: {
                id: `f-${String(input["name"])}`,
                name: "",
                path: "",
              },
            } as T,
          };
        if (q.includes("initiateUpload")) {
          inputs["initiate"] = input;
          return {
            data: {
              initiateUpload: {
                session: { id: "sess-1" },
                uploadUrl: "http://upload.invalid/put",
              },
            } as T,
          };
        }
        if (q.includes("completeUpload")) {
          inputs["complete"] = input;
          return {
            data: {
              completeUpload: {
                fileId: "file-1",
                file: { id: "file-1", name: "x", size: "5" },
              },
            } as T,
          };
        }
        return { data: {} as T };
      };
      // Only the storage PUT goes through fetch here; a bare 200 is all upload() reads.
      globalThis.fetch = (async () =>
        new Response(null, { status: 200 })) as unknown as typeof fetch;

      const result = await new WspaceStorageTarget(host).upload(
        file,
        "laptop",
        "2026-12-25T00-00-00-000Z",
      );

      expect(result.fileId).toBe("file-1");
      expect(inputs["initiate"]?.["fileSize"]).toBe("5");
      expect(inputs["complete"]).toEqual({
        sessionId: "sess-1",
        folderId: "f-laptop",
        fileSize: "5",
      });
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an unlinked agent cannot upload and is told how to link", async () => {
    const { host } = stubHost({}, { linked: false });
    await expect(
      new WspaceStorageTarget(host).upload("/nonexistent", "laptop", "t"),
    ).rejects.toThrow("Run 'vibe setup' to link it");
  });

  it("a failed remote listing is logged, not silently empty", async () => {
    const { host, warnings } = stubHost({
      getFoldersInFolder: new Error(FORBIDDEN),
    });
    expect(await new WspaceStorageTarget(host).list("laptop")).toEqual([]);
    expect(warnings.some((w) => w.includes("(403)"))).toBe(true);
  });

  it("delete explains a refused deletion", async () => {
    const { host } = stubHost({ deleteFile: new Error(FORBIDDEN) });
    await expect(
      new WspaceStorageTarget(host).delete(
        "backups/vibecontrols/agents/laptop/agent-1.vcbackup",
        "file-1",
      ),
    ).rejects.toThrow("Could not delete the remote backup file:");
  });

  it("download reports a missing backup with what to do", async () => {
    const { host } = stubHost({
      getFoldersInFolder: {
        data: {
          getFoldersInFolder: {
            folders: [
              { id: "f", name: "backups", path: "" },
              { id: "f", name: "vibecontrols", path: "" },
              { id: "f", name: "agents", path: "" },
              { id: "f", name: "laptop", path: "" },
            ],
          },
        },
      },
      getFilesInFolder: { data: { getFilesInFolder: { files: [] } } },
    });
    await expect(
      new WspaceStorageTarget(host).download(
        "backups/vibecontrols/agents/laptop/agent-1.vcbackup",
        "/nonexistent/out",
      ),
    ).rejects.toThrow("pick another backup from the list");
  });
});

describe("POST /run (BOFF-33915)", () => {
  it("answers a failed backup with ok:false and the reason instead of a bare 500", async () => {
    const { createBackupRoutes } = await import("../routes.js");
    const { host } = stubHost({ getFoldersInFolder: new Error(FORBIDDEN) });
    const dir = mkdtempSync(join(tmpdir(), "bk-run-"));
    try {
      const app = createBackupRoutes({
        db: {
          backup: async (target: string) => writeFileSync(target, "snapshot"),
          getDbPath: () => dir,
          getConfig: () => undefined,
          setConfig: () => {},
        },
        broadcast: () => {},
        hostServices: host,
      });
      const res = await app.handle(
        new Request("http://localhost/run?force=true", { method: "POST" }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        backup: unknown;
        error?: string;
      };
      expect(body.ok).toBe(false);
      expect(body.backup).toBeNull();
      expect(body.error).toContain(
        "Could not look up the backup folder 'backups': the workspace refused this agent's credentials (403)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /run for an unexpected failure (BOFF-33915 review)", () => {
  it("keeps a 500 so monitoring sees it, with the reason as JSON", async () => {
    const { createBackupRoutes } = await import("../routes.js");
    const { host } = stubHost({});
    const app = createBackupRoutes({
      db: {
        backup: async () => {
          throw new Error("disk full");
        },
        getDbPath: () => "/nonexistent",
        getConfig: () => undefined,
        setConfig: () => {},
      },
      broadcast: () => {},
      hostServices: host,
    });
    const res = await app.handle(
      new Request("http://localhost/run?force=true", { method: "POST" }),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("disk full");
  });

  it("answers 200 with the reason when the agent is not linked", async () => {
    const { createBackupRoutes } = await import("../routes.js");
    const { host } = stubHost({}, { linked: false });
    const dir = mkdtempSync(join(tmpdir(), "bk-unlinked-"));
    try {
      const app = createBackupRoutes({
        db: {
          backup: async (target: string) => writeFileSync(target, "snapshot"),
          getDbPath: () => dir,
          getConfig: () => undefined,
          setConfig: () => {},
        },
        broadcast: () => {},
        hostServices: host,
      });
      const res = await app.handle(
        new Request("http://localhost/run?force=true", { method: "POST" }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.error).toContain("Run 'vibe setup' to link it");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
