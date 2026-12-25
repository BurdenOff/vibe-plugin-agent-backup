import { readFileSync, writeFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { BoundLogger } from "@vibecontrols/plugin-sdk";
import type { AgentHostServices, StorageTarget } from "../types.js";
import {
  StorageTargetNotReadyError,
  WorkspaceFilesError,
} from "./workspace-errors.js";

const LOG_SOURCE = "backup:wspace-target";
const BACKUP_FOLDER_HIERARCHY = ["backups", "vibecontrols", "agents"];

/**
 * Extracts the agent folder name from a storage path of the form
 * `backups/vibecontrols/agents/<agent>/<file>`. Throws when the path has no
 * parent segment instead of silently resolving an "undefined" folder.
 */
function agentNameFromStoragePath(storagePath: string): string {
  const agentName = storagePath.split("/").slice(-2, -1)[0];
  if (!agentName)
    throw new Error(`Invalid backup storage path: '${storagePath}'`);
  return agentName;
}

interface FolderResult {
  id: string;
  name: string;
  path: string;
}

export class WspaceStorageTarget implements StorageTarget {
  private hostServices: AgentHostServices;
  private log: BoundLogger;
  private folderCache = new Map<string, string>();

  constructor(hostServices: AgentHostServices) {
    this.hostServices = hostServices;
    this.log = new BoundLogger(hostServices.logger, LOG_SOURCE);
  }

  /**
   * One workspace files call. A thrown gateway refusal and a GraphQL error
   * both become a {@link WorkspaceFilesError} that names the cause and the
   * next step, so no caller has to inspect `errors` itself.
   */
  private async call<T>(
    action: string,
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<T> {
    let result: { data?: T; errors?: Array<{ message: string }> };
    try {
      result = await this.hostServices.workspaceQuery<T>(query, variables);
    } catch (err) {
      throw this.failed(action, err);
    }
    if (result.errors?.length)
      throw this.failed(action, result.errors[0]?.message ?? "unknown error");
    if (!result.data) throw this.failed(action, "the response had no data");
    return result.data;
  }

  /** The short error for the caller; the full original text goes to the agent log. */
  private failed(action: string, cause: unknown): WorkspaceFilesError {
    const error = new WorkspaceFilesError(action, cause);
    this.log.warn(`Workspace files call failed (${action}): ${error.detail}`);
    return error;
  }

  private requireGateway(): void {
    if (!this.hostServices.isGatewayConfigured())
      throw new StorageTargetNotReadyError(
        "This agent is not linked to a workspace, so it cannot store backups in workspace files. Run 'vibe setup' to link it, or switch the backup storage target to Custom S3.",
      );
  }

  private async ensureFolderHierarchy(agentName: string): Promise<string> {
    const folders = [...BACKUP_FOLDER_HIERARCHY, agentName];
    let parentFolderId: string | undefined;

    for (const folderName of folders) {
      const cacheKey = parentFolderId
        ? `${parentFolderId}/${folderName}`
        : folderName;
      if (this.folderCache.has(cacheKey)) {
        parentFolderId = this.folderCache.get(cacheKey)!;
        continue;
      }

      const findResult = await this.call<{
        getFoldersInFolder: {
          folders: Array<{ id: string; name: string; path: string }>;
        };
      }>(
        `look up the backup folder '${folderName}'`,
        `query($folderId:ID,$pagination:PaginationInput){getFoldersInFolder(folderId:$folderId,pagination:$pagination){folders{id name path}}}`,
        { folderId: parentFolderId ?? null, pagination: { limit: 100 } },
      );

      const existing = findResult.getFoldersInFolder?.folders?.find(
        (f) => f.name === folderName,
      );
      if (existing) {
        this.folderCache.set(cacheKey, existing.id);
        parentFolderId = existing.id;
        continue;
      }

      const createResult = await this.call<{
        createFolder: FolderResult;
      }>(
        `create the backup folder '${folderName}'`,
        `mutation($input:CreateFolderInput!){createFolder(input:$input){id name path}}`,
        {
          input: {
            name: folderName,
            parentFolderId: parentFolderId ?? null,
            visibility: "WORKSPACE",
          },
        },
      );

      const created = createResult.createFolder;
      this.folderCache.set(cacheKey, created.id);
      parentFolderId = created.id;
    }
    return parentFolderId!;
  }

  async upload(
    filePath: string,
    agentName: string,
    timestamp: string,
  ): Promise<{ storagePath: string; fileId?: string }> {
    this.requireGateway();

    const folderId = await this.ensureFolderHierarchy(agentName);
    this.log.info(`Backup folder ready: ${folderId}`);

    const fileName = `agent-${timestamp}.vcbackup`;
    const fileBuffer = readFileSync(filePath);
    const fileSize = statSync(filePath).size;

    const initiateResult = await this.call<{
      initiateUpload: { session: { id: string }; uploadUrl: string };
    }>(
      "start the backup upload",
      `mutation($input:InitiateUploadInput!){initiateUpload(input:$input){session{id}uploadUrl}}`,
      {
        input: {
          folderId,
          fileName,
          fileSize: fileSize.toString(),
          mimeType: "application/octet-stream",
          extension: "vcbackup",
        },
      },
    );

    const { session, uploadUrl } = initiateResult.initiateUpload;

    const putResponse = await fetch(uploadUrl, {
      method: "PUT",
      body: fileBuffer,
      headers: { "Content-Type": "application/octet-stream" },
    });
    if (!putResponse.ok)
      throw this.failed(
        "upload the backup file",
        `storage answered ${putResponse.status} ${putResponse.statusText}`.trim(),
      );

    const completeResult = await this.call<{
      completeUpload: {
        fileId: string;
        file: { id: string; name: string; size: string };
      };
    }>(
      "finish the backup upload",
      `mutation($input:CompleteUploadInput!){completeUpload(input:$input){fileId file{id name size}}}`,
      // fileSize is required: wspace-files-svc records the stored bytes
      // against the workspace's file storage quota when the upload completes,
      // and it must match the size given to initiateUpload.
      {
        input: {
          sessionId: session.id,
          folderId,
          fileSize: fileSize.toString(),
        },
      },
    );

    const fileId = completeResult.completeUpload.fileId;
    this.log.info(`Backup uploaded: fileId=${fileId}`);
    return {
      storagePath: `backups/vibecontrols/agents/${agentName}/${fileName}`,
      fileId,
    };
  }

  async download(storagePath: string, targetPath: string): Promise<void> {
    this.requireGateway();
    const fileName = basename(storagePath);
    const agentName = agentNameFromStoragePath(storagePath);
    const folderId = await this.ensureFolderHierarchy(agentName);

    const filesResult = await this.call<{
      getFilesInFolder: { files: Array<{ id: string; name: string }> };
    }>(
      "list the backup files",
      `query($folderId:ID,$pagination:PaginationInput){getFilesInFolder(folderId:$folderId,pagination:$pagination){files{id name}}}`,
      { folderId, pagination: { limit: 200 } },
    );

    const file = filesResult.getFilesInFolder?.files?.find(
      (f) => f.name === fileName,
    );
    if (!file)
      throw new Error(
        `Backup file not found in workspace files: ${fileName}. It may have been deleted; pick another backup from the list.`,
      );

    const urlResult = await this.call<{ getFileDownloadUrl: string }>(
      "get a download link for the backup",
      `query($id:ID!,$expiresIn:Int){getFileDownloadUrl(id:$id,expiresIn:$expiresIn)}`,
      { id: file.id, expiresIn: 3600 },
    );

    const response = await fetch(urlResult.getFileDownloadUrl);
    if (!response.ok)
      throw this.failed(
        "download the backup file",
        `storage answered ${response.status}`,
      );
    writeFileSync(targetPath, Buffer.from(await response.arrayBuffer()));
  }

  async delete(storagePath: string, fileId?: string): Promise<void> {
    this.requireGateway();
    if (!fileId) {
      const fileName = basename(storagePath);
      const agentName = agentNameFromStoragePath(storagePath);
      const folderId = await this.ensureFolderHierarchy(agentName);
      const filesResult = await this.call<{
        getFilesInFolder: { files: Array<{ id: string; name: string }> };
      }>(
        "list the backup files before deleting one",
        `query($folderId:ID,$pagination:PaginationInput){getFilesInFolder(folderId:$folderId,pagination:$pagination){files{id name}}}`,
        { folderId, pagination: { limit: 200 } },
      );
      const file = filesResult.getFilesInFolder?.files?.find(
        (f) => f.name === fileName,
      );
      if (!file) return;
      fileId = file.id;
    }
    const deleteResult = await this.call<{ deleteFile?: boolean }>(
      "delete the remote backup file",
      `mutation($id:ID!){deleteFile(id:$id)}`,
      { id: fileId },
    );
    if (deleteResult.deleteFile === false) {
      throw new Error(
        `Remote backup file deletion returned false for fileId=${fileId}`,
      );
    }
  }

  async list(
    agentName: string,
  ): Promise<Array<{ path: string; size: number; lastModified: string }>> {
    if (!this.hostServices.isGatewayConfigured()) return [];
    try {
      const folderId = await this.ensureFolderHierarchy(agentName);
      const filesResult = await this.call<{
        getFilesInFolder: {
          files: Array<{
            id: string;
            name: string;
            size: string;
            createdAt: string;
          }>;
        };
      }>(
        "list the backup files",
        `query($folderId:ID,$pagination:PaginationInput){getFilesInFolder(folderId:$folderId,pagination:$pagination){files{id name size createdAt}}}`,
        { folderId, pagination: { limit: 200 } },
      );
      return (filesResult.getFilesInFolder?.files ?? [])
        .filter((f) => f.name.endsWith(".vcbackup"))
        .map((f) => ({
          path: `backups/vibecontrols/agents/${agentName}/${f.name}`,
          size: parseInt(f.size, 10) || 0,
          lastModified: f.createdAt,
        }))
        .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    } catch (err) {
      // The inventory the app shows is the agent's own record list; this
      // remote listing is a cross-check, so it stays best effort, but it is
      // logged instead of silently looking like "no backups".
      this.log.warn(
        `Listing remote backups failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  async testConnection(
    agentName?: string,
  ): Promise<{ ok: boolean; message: string }> {
    if (!this.hostServices.isGatewayConfigured())
      return {
        ok: false,
        message:
          "This agent is not linked to a workspace. Run 'vibe setup' to link it, or switch the backup storage target to Custom S3.",
      };
    try {
      // wspace-files-svc StorageUsage exposes `filesCount` (and `foldersCount`),
      // not `fileCount`. Querying the wrong name fails composition at the
      // gateway with "Cannot query field 'fileCount' on type 'StorageUsage'".
      await this.call<{
        getStorageUsage: { totalSize: string; filesCount: number };
      }>(
        "read the workspace storage usage",
        `query{getStorageUsage{totalSize filesCount}}`,
      );
      if (!agentName)
        return { ok: true, message: "Connected to workspace files" };
      // Reading usage does not prove the agent may create its folder, so the
      // check also walks (and creates, the first time) the folders backups
      // go to: backups/vibecontrols/agents/<agent>.
      await this.ensureFolderHierarchy(agentName);
      return {
        ok: true,
        message: `Connected to workspace files; backups go to backups/vibecontrols/agents/${agentName}`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
