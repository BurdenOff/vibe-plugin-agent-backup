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
    expect(classifyWorkspaceFilesFailure("Bad gateway (502)")).toBe(
      "unavailable",
    );
    expect(classifyWorkspaceFilesFailure("fetch failed: ECONNREFUSED")).toBe(
      "unavailable",
    );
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
    expect(error.message).toStartWith(
      "Could not start the backup upload in workspace files: Gateway request failed",
    );
    expect(error.message).toContain("this agent's own credentials");
    expect(error.message).toContain("vibe setup");
    expect(error.message).toContain("Custom S3");
  });

  it("tells an unauthenticated agent to link again", () => {
    const error = new WorkspaceFilesError("list the backup files", "(401)");
    expect(error.message).toContain("Run 'vibe setup' to link the agent again");
  });

  it("names an unknown error instead of printing an empty cause", () => {
    const error = new WorkspaceFilesError("list the backup files", "  ");
    expect(error.message).toContain("workspace files: unknown error.");
    expect(error.message).toContain("vibe logs");
  });
});

describe("WspaceStorageTarget errors (BOFF-33915)", () => {
  it("Test Connection explains a 403 instead of passing the bare gateway text through", async () => {
    const { host } = stubHost({ getStorageUsage: new Error(FORBIDDEN) });
    const result = await new WspaceStorageTarget(host).testConnection("laptop");
    expect(result.ok).toBe(false);
    expect(result.message).toContain(
      "Could not read the workspace storage usage in workspace files",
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
      "Could not create the backup folder 'backups' in workspace files",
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
        "Could not look up the backup folder 'backups' in workspace files",
      );
      // A refused lookup stops there instead of trying to create folders anyway.
      expect(calls).toEqual(["getFoldersInFolder"]);
    } finally {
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
    ).rejects.toThrow(
      "Could not delete the remote backup file in workspace files",
    );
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
