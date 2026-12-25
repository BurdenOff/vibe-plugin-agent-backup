/**
 * BOFF-33915: the backup folder name keeps agent identities apart, and a
 * refusal on someone else's folder says what to do.
 */
import { describe, expect, it } from "bun:test";

import { backupFolderName } from "../storage/folder-name.js";
import {
  WorkspaceFilesError,
  classifyWorkspaceFilesFailure,
} from "../storage/workspace-errors.js";

describe("backupFolderName", () => {
  it("adds the first 8 characters of the record id", () => {
    expect(
      backupFolderName(
        "ip-172-31-42-225",
        "a9edaeab-9c11-43f5-878b-1c553e69b2a2",
      ),
    ).toBe("ip-172-31-42-225-a9edaeab");
  });

  it("gives two links of the same machine different folders", () => {
    const first = backupFolderName("laptop", "5b064943-aaaa");
    const second = backupFolderName("laptop", "d39806aa-bbbb");
    expect(first).not.toBe(second);
  });

  it("keeps the plain name without a record id", () => {
    expect(backupFolderName("laptop", null)).toBe("laptop");
    expect(backupFolderName("laptop", undefined)).toBe("laptop");
    expect(backupFolderName("laptop", "")).toBe("laptop");
  });

  it("drops characters that would split the path and bounds the length", () => {
    expect(backupFolderName("a/b\\c:d", "XY-12")).toBe("a-b-c-d-xy12");
    expect(backupFolderName("   ", null)).toBe("agent");
    expect(backupFolderName("/myhost/", "a9")).toBe("myhost-a9");
    expect(backupFolderName("//", null)).toBe("agent");
    expect(backupFolderName("..", null)).toBe("agent");
    expect(backupFolderName(".", "a9")).toBe("agent-a9");
    expect(backupFolderName("../host", null)).toBe("host");
    expect(backupFolderName("n".repeat(100), "id").length).toBe(64 + 3);
  });
});

describe("a refusal on another identity's backup folder", () => {
  const RAW =
    "Gateway request failed at https://graphqlworkspaces.burdenoff.com/workspaces/graphql: You do not have EDIT permission on this folder (403)";

  it("is classified as a folder refusal, not a credentials refusal", () => {
    expect(classifyWorkspaceFilesFailure(RAW)).toBe("folder");
  });

  it("names the folder and the next step instead of 'relink'", () => {
    const error = new WorkspaceFilesError("start the backup upload", RAW);
    expect(error.failure).toBe("folder");
    expect(error.message).toBe(
      "Could not start the backup upload: another agent owns this backup folder (403). Remove it under backups/vibecontrols/agents in Files, or use Custom S3 storage.",
    );
    expect(error.message).not.toContain("vibe setup");
    expect(error.detail).toBe(RAW);
  });
});
