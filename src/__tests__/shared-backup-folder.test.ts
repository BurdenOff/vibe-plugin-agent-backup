/**
 * BOFF-36306: every agent saves its backups in one folder of the workspace's
 * files. A folder per agent counted towards the plan's folder limit, so the
 * backup of a new agent was refused in a workspace whose limit was full.
 * Backups in the old folders have to stay usable.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSchema,
  getOperationAST,
  getVariableValues,
  parse,
  validate,
} from "graphql";

import { WspaceStorageTarget } from "../storage/wspace-target.js";
import type { AgentHostServices } from "../types.js";

/** The schema wspace-files-svc really has, so a call the gateway would refuse fails here too. */
const schema = buildSchema(
  readFileSync(
    new URL("./fixtures/files-svc.graphql", import.meta.url),
    "utf8",
  ),
);

function assertAccepted(
  query: string,
  variables: Record<string, unknown>,
): void {
  const document = parse(query);
  const [invalid] = validate(schema, document);
  if (invalid) throw new Error(`Refused by the schema: ${invalid.message}`);
  const defined = getOperationAST(document)?.variableDefinitions ?? [];
  const [wrong] = getVariableValues(schema, defined, variables).errors ?? [];
  if (wrong) throw new Error(`Refused by the schema: ${wrong.message}`);
}

const SHARED = "/VibeControls/Agent Backups";
const TIME = "2026-12-28T03-00-00-000Z";
const LATER = "2026-12-28T04-00-00-000Z";

interface StoredFolder {
  id: string;
  name: string;
  parentId: string | null;
  maker: string;
  /** The shared folder is private to its maker; the old ones were visible to the workspace. */
  visible: boolean;
}
interface StoredFile {
  id: string;
  name: string;
  folderId: string;
  owner: string;
  bytes: string;
  createdAt: string;
}

/**
 * Workspace files as the agents see them. The folder limit is full: a folder
 * that counts is refused, only the shared one can still be made. Lists answer
 * at most 100 entries, and an agent sees and deletes only its own files.
 */
class FakeWorkspaceFiles {
  folders: StoredFolder[] = [];
  files: StoredFile[] = [];
  calls: string[] = [];
  private sessions = new Map<string, StoredFile>();
  private seq = 0;

  addFolder(name: string, parentId: string | null, maker: string): string {
    const id = `folder-${++this.seq}`;
    this.folders.push({ id, name, parentId, maker, visible: true });
    return id;
  }

  addFile(folderId: string, name: string, owner: string, at: string): string {
    const id = `file-${++this.seq}`;
    const bytes = `bytes of ${name}`;
    this.files.push({ id, name, folderId, owner, bytes, createdAt: at });
    return id;
  }

  /** The folders an earlier version of the plugin made for one agent. */
  addOldFolders(agentName: string, maker: string): string {
    let parentId: string | null = null;
    for (const name of ["backups", "vibecontrols", "agents", agentName]) {
      const known: StoredFolder | undefined = this.folders.find(
        (f) => f.name === name && f.parentId === parentId,
      );
      parentId = known?.id ?? this.addFolder(name, parentId, maker);
    }
    return parentId as string;
  }

  as(agent: string): AgentHostServices {
    const quiet = () => {};
    const stub = {
      logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      isGatewayConfigured: () => true,
      workspaceQuery: async (q: string, v: Record<string, unknown> = {}) => ({
        data: this.answer(agent, q, v),
      }),
    };
    return stub as unknown as AgentHostServices;
  }

  private answer(
    agent: string,
    query: string,
    variables: Record<string, unknown>,
  ): Record<string, unknown> {
    assertAccepted(query, variables);
    const operation = /\{(\w+)/.exec(query)?.[1] ?? "";
    this.calls.push(operation);
    const input = (variables["input"] ?? {}) as Record<string, string>;
    const page = <T>(all: T[]): { rows: T[]; hasMore: boolean } => {
      const { limit = 20, offset = 0 } = (variables["pagination"] ?? {}) as {
        limit?: number;
        offset?: number;
      };
      const end = offset + Math.min(limit, 100);
      return { rows: all.slice(offset, end), hasMore: end < all.length };
    };
    switch (operation) {
      case "getStorageUsage":
        return { getStorageUsage: { totalSize: "0" } };
      case "ensureFolderByPath": {
        if (variables["path"] !== SHARED)
          throw new Error("Folder allowance reached (429)");
        const known = this.folders.find((f) => f.name === "Agent Backups");
        if (known) return { ensureFolderByPath: { id: known.id } };
        const id = this.addFolder("Agent Backups", "root", agent);
        this.folders.at(-1)!.visible = false;
        return { ensureFolderByPath: { id } };
      }
      case "createFolder":
        throw new Error("Folder allowance reached (429)");
      case "getFoldersInFolder": {
        const { rows, hasMore } = page(
          this.folders.filter(
            (f) =>
              f.parentId === (variables["folderId"] ?? null) &&
              (f.visible || f.maker === agent),
          ),
        );
        return { getFoldersInFolder: { folders: rows, hasMore } };
      }
      case "getFilesInFolder": {
        const { rows, hasMore } = page(
          this.files
            .filter(
              (f) => f.folderId === variables["folderId"] && f.owner === agent,
            )
            .map((f) => ({ ...f, size: String(f.bytes.length) })),
        );
        return { getFilesInFolder: { files: rows, hasMore } };
      }
      case "initiateUpload": {
        const id = `file-${++this.seq}`;
        this.sessions.set(id, {
          id,
          name: input["fileName"]!,
          folderId: input["folderId"]!,
          owner: agent,
          bytes: "",
          createdAt: "2026-12-28T03:00:00.000Z",
        });
        return {
          initiateUpload: {
            session: { id },
            uploadUrl: `https://storage.invalid/${id}`,
          },
        };
      }
      case "completeUpload": {
        const file = this.sessions.get(input["sessionId"]!)!;
        if (input["fileSize"] !== String(file.bytes.length))
          throw new Error("The size differs");
        this.files.push(file);
        return { completeUpload: { fileId: file.id, file } };
      }
      case "getFileDownloadUrl":
        return {
          getFileDownloadUrl: `https://storage.invalid/${String(variables["id"])}`,
        };
      case "deleteFile": {
        const file = this.files.find((f) => f.id === variables["id"]);
        if (file?.owner !== agent) return { deleteFile: false };
        this.files = this.files.filter((f) => f !== file);
        return { deleteFile: true };
      }
      default:
        throw new Error(`Unexpected call ${operation}`);
    }
  }

  /** Object storage behind the presigned links. */
  storage = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const id = String(url).split("/").at(-1)!;
    if (init?.method === "PUT") {
      this.sessions.get(id)!.bytes = String(init.body);
      return new Response(null, { status: 200 });
    }
    return new Response(this.files.find((f) => f.id === id)?.bytes);
  };
}

describe("one backup folder for every agent (BOFF-36306)", () => {
  const realFetch = globalThis.fetch;
  let workspace: FakeWorkspaceFiles;
  let dir: string;
  let snapshot: string;

  beforeEach(() => {
    workspace = new FakeWorkspaceFiles();
    dir = mkdtempSync(join(tmpdir(), "bk-shared-"));
    snapshot = join(dir, "snap.db");
    writeFileSync(snapshot, "snapshot");
    // Only the presigned links go through fetch here.
    globalThis.fetch = workspace.storage as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  const target = (agent: string) =>
    new WspaceStorageTarget(workspace.as(agent));
  const restored = async (agent: string, path: string): Promise<string> => {
    const out = join(dir, "restored.db");
    await target(agent).download(path, out);
    return readFileSync(out, "utf8");
  };

  it("saves a backup when the folder limit is full, and makes no folder that counts", async () => {
    const saved = await target("a1").upload(snapshot, "laptop-a1", TIME);

    expect(saved.storagePath).toBe(
      `VibeControls/Agent Backups/laptop-a1-${TIME}.vcbackup`,
    );
    expect(workspace.folders.map((f) => f.name)).toEqual(["Agent Backups"]);
    expect(workspace.calls).toEqual([
      "ensureFolderByPath",
      "initiateUpload",
      "completeUpload",
    ]);
    expect(await target("b2").testConnection("server-b2")).toEqual({
      ok: true,
      message:
        "Connected to workspace files; backups go to 'VibeControls/Agent Backups' as server-b2-<time>.vcbackup",
    });
  });

  it("keeps two agents apart in the one folder: each restores, lists and deletes its own", async () => {
    const first = await target("a1").upload(snapshot, "laptop-a1", TIME);
    writeFileSync(snapshot, "the other");
    const second = await target("b2").upload(snapshot, "server-b2", TIME);

    expect(workspace.folders).toHaveLength(1);
    expect(await restored("a1", first.storagePath)).toBe("snapshot");
    expect(await restored("b2", second.storagePath)).toBe("the other");
    await expect(restored("a1", second.storagePath)).rejects.toThrow(
      "Backup file not found",
    );
    const names = async (agent: string, name: string) =>
      (await target(agent).list(name)).map((b) => b.path);
    expect(await names("a1", "laptop-a1")).toEqual([first.storagePath]);
    expect(await names("b2", "server-b2")).toEqual([second.storagePath]);

    await target("a1").delete(first.storagePath);
    expect(workspace.files.map((f) => f.owner)).toEqual(["b2"]);
  });

  it("does not list the backup of an agent whose name only starts the same", async () => {
    await target("a1").upload(snapshot, "box-1a2b3c4d", TIME);
    await target("a1").upload(snapshot, "box", LATER);

    expect((await target("a1").list("box")).map((b) => b.path)).toEqual([
      `VibeControls/Agent Backups/box-${LATER}.vcbackup`,
    ]);
  });

  it("still restores, lists and deletes the backups in the agent's old folder", async () => {
    const oldFolder = workspace.addOldFolders("laptop-a1", "a1");
    workspace.addFile(oldFolder, "agent-old.vcbackup", "a1", "2026-12-01");
    workspace.addFile(oldFolder, "notes.txt", "a1", "2026-12-02");
    const oldPath = "backups/vibecontrols/agents/laptop-a1/agent-old.vcbackup";
    const saved = await target("a1").upload(snapshot, "laptop-a1", TIME);

    expect(await restored("a1", oldPath)).toBe("bytes of agent-old.vcbackup");
    expect(await target("a1").list("laptop-a1")).toEqual([
      {
        path: saved.storagePath,
        size: 8,
        lastModified: "2026-12-28T03:00:00.000Z",
      },
      { path: oldPath, size: 27, lastModified: "2026-12-01" },
    ]);

    // Without a stored file id, and with one.
    await target("a1").delete(oldPath);
    expect(workspace.files.map((f) => f.name)).toEqual([
      "notes.txt",
      `laptop-a1-${TIME}.vcbackup`,
    ]);
    await target("a1").delete(saved.storagePath, saved.fileId);
    expect(workspace.files.map((f) => f.name)).toEqual(["notes.txt"]);
  });

  it("makes no old folder when it looks for an old backup that is gone", async () => {
    const oldPath = "backups/vibecontrols/agents/laptop-a1/agent-old.vcbackup";

    await expect(restored("a1", oldPath)).rejects.toThrow(
      "Backup file not found in workspace files: agent-old.vcbackup",
    );
    await target("a1").delete(oldPath);
    expect(await target("a1").list("laptop-a1")).toEqual([]);
    expect(workspace.folders.map((f) => f.name)).toEqual(["Agent Backups"]);
    expect(workspace.calls).not.toContain("createFolder");
  });

  it("finds folders and backups behind the first page of a list", async () => {
    for (let i = 0; i < 130; i++) workspace.addFolder(`Team ${i}`, null, "p");
    const oldFolder = workspace.addOldFolders("laptop-a1", "a1");
    for (let i = 0; i < 130; i++)
      workspace.addFile(oldFolder, `agent-${i}.vcbackup`, "a1", `t${i}`);

    const oldFolderPath = "backups/vibecontrols/agents/laptop-a1";
    expect(await restored("a1", `${oldFolderPath}/agent-129.vcbackup`)).toBe(
      "bytes of agent-129.vcbackup",
    );
    expect(await target("a1").list("laptop-a1")).toHaveLength(130);
  });
});
