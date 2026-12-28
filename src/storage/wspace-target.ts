import { readFileSync, writeFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { BoundLogger } from "@vibecontrols/plugin-sdk";
import type { AgentHostServices, StorageTarget } from "../types.js";
import {
  StorageTargetNotReadyError,
  WorkspaceFilesError,
} from "./workspace-errors.js";

const LOG_SOURCE = "backup:wspace-target";
/**
 * The one folder in workspace files that every agent saves its backups in.
 * wspace-files-svc lets each agent save there, keeps a file private to the
 * agent that saved it, and does not count the folder towards the plan's folder
 * limit. A folder per agent did count, so a backup was refused in a workspace
 * whose folder limit was full (BOFF-36306). The file name starts with the
 * agent's own name instead.
 */
const BACKUP_FOLDER = "VibeControls/Agent Backups";
/**
 * Where backups went before: a folder per agent below this one. Backups that
 * are already there stay there and can still be restored, listed and deleted.
 */
const OLD_BACKUP_FOLDERS = ["backups", "vibecontrols", "agents"];
const OLD_BACKUP_FOLDER = OLD_BACKUP_FOLDERS.join("/");
const BACKUP_EXTENSION = ".vcbackup";
/** The largest page wspace-files-svc answers with. */
const PAGE_SIZE = 100;

interface FolderEntry {
  id: string;
  name: string;
}

interface FileEntry {
  id: string;
  name: string;
  size: string;
  createdAt: string;
}

interface Page<T> {
  items: T[];
  hasMore: boolean;
}

/**
 * Extracts the agent folder name from an old storage path of the form
 * `backups/vibecontrols/agents/<agent>/<file>`. Throws when the path has no
 * parent segment instead of silently resolving an "undefined" folder.
 */
function agentNameFromOldStoragePath(storagePath: string): string {
  const agentName = storagePath.split("/").slice(-2, -1)[0];
  if (!agentName)
    throw new Error(`Invalid backup storage path: '${storagePath}'`);
  return agentName;
}

/**
 * True for a file in the shared folder that this agent name saved. What follows
 * the name has to be the time of the backup, so the agent `box` never takes a
 * backup of the agent `box-1a2b3c4d` for its own.
 */
function isBackupOf(agentName: string, fileName: string): boolean {
  if (!fileName.startsWith(`${agentName}-`)) return false;
  const rest = fileName.slice(agentName.length + 1);
  return /^\d{4}-\d{2}-\d{2}T[\dZ-]+\.vcbackup$/.test(rest);
}

export class WspaceStorageTarget implements StorageTarget {
  private hostServices: AgentHostServices;
  private log: BoundLogger;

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

  /**
   * The shared backup folder; made on first use, by whichever agent comes first.
   * It is private to that agent, so the others cannot look it up in a list of
   * folders. This call gives every agent the same folder.
   */
  private async ensureBackupFolder(): Promise<string> {
    const result = await this.call<{ ensureFolderByPath: { id: string } }>(
      "prepare the backup folder",
      `mutation($path:String!){ensureFolderByPath(path:$path){id}}`,
      { path: `/${BACKUP_FOLDER}` },
    );
    return result.ensureFolderByPath.id;
  }

  /** Every entry of a paged list, or the entries up to the one `until` accepts. */
  private async collect<T>(
    load: (offset: number) => Promise<Page<T>>,
    until?: (item: T) => boolean,
  ): Promise<T[]> {
    const all: T[] = [];
    for (;;) {
      const { items, hasMore } = await load(all.length);
      all.push(...items);
      if (!hasMore || items.length === 0 || (until && items.some(until)))
        return all;
    }
  }

  /** A folder by its name, or null. Never makes a folder. */
  private async findFolder(
    name: string,
    parentId: string | null,
  ): Promise<string | null> {
    const isWanted = (folder: FolderEntry): boolean => folder.name === name;
    const folders = await this.collect<FolderEntry>(async (offset) => {
      const { getFoldersInFolder: page } = await this.call<{
        getFoldersInFolder: { folders: FolderEntry[]; hasMore: boolean };
      }>(
        `look up the backup folder '${name}'`,
        `query($folderId:ID,$pagination:PaginationInput){getFoldersInFolder(folderId:$folderId,pagination:$pagination){folders{id name}hasMore}}`,
        { folderId: parentId, pagination: { limit: PAGE_SIZE, offset } },
      );
      return { items: page.folders, hasMore: page.hasMore };
    }, isWanted);
    return folders.find(isWanted)?.id ?? null;
  }

  /** The folder an agent had for itself before, or null. */
  private async findOldFolder(agentName: string): Promise<string | null> {
    let folderId: string | null = null;
    for (const name of [...OLD_BACKUP_FOLDERS, agentName]) {
      folderId = await this.findFolder(name, folderId);
      if (!folderId) return null;
    }
    return folderId;
  }

  private filesIn(
    folderId: string,
    until?: (file: FileEntry) => boolean,
  ): Promise<FileEntry[]> {
    return this.collect<FileEntry>(async (offset) => {
      const { getFilesInFolder: page } = await this.call<{
        getFilesInFolder: { files: FileEntry[]; hasMore: boolean };
      }>(
        "list the backup files",
        `query($folderId:ID,$pagination:PaginationInput){getFilesInFolder(folderId:$folderId,pagination:$pagination){files{id name size createdAt}hasMore}}`,
        { folderId, pagination: { limit: PAGE_SIZE, offset } },
      );
      return { items: page.files, hasMore: page.hasMore };
    }, until);
  }

  /** The stored file of a backup, in the shared folder or in the agent's old one. */
  private async findFile(storagePath: string): Promise<FileEntry | undefined> {
    const folderId = storagePath.startsWith(`${BACKUP_FOLDER}/`)
      ? await this.ensureBackupFolder()
      : await this.findOldFolder(agentNameFromOldStoragePath(storagePath));
    if (!folderId) return undefined;
    const isWanted = (file: FileEntry): boolean =>
      file.name === basename(storagePath);
    return (await this.filesIn(folderId, isWanted)).find(isWanted);
  }

  async upload(
    filePath: string,
    agentName: string,
    timestamp: string,
  ): Promise<{ storagePath: string; fileId?: string }> {
    this.requireGateway();

    const folderId = await this.ensureBackupFolder();
    this.log.info(`Backup folder ready: ${folderId}`);

    const fileName = `${agentName}-${timestamp}${BACKUP_EXTENSION}`;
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
    return { storagePath: `${BACKUP_FOLDER}/${fileName}`, fileId };
  }

  async download(storagePath: string, targetPath: string): Promise<void> {
    this.requireGateway();
    const file = await this.findFile(storagePath);
    if (!file)
      throw new Error(
        `Backup file not found in workspace files: ${basename(storagePath)}. It may have been deleted; pick another backup from the list.`,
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
      const file = await this.findFile(storagePath);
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
      const backups = (await this.filesIn(await this.ensureBackupFolder()))
        .filter((file) => isBackupOf(agentName, file.name))
        .map((file) => ({ file, folder: BACKUP_FOLDER }));
      const oldFolderId = await this.findOldFolder(agentName);
      if (oldFolderId)
        for (const file of await this.filesIn(oldFolderId))
          if (file.name.endsWith(BACKUP_EXTENSION))
            backups.push({ file, folder: `${OLD_BACKUP_FOLDER}/${agentName}` });
      return backups
        .map(({ file, folder }) => ({
          path: `${folder}/${file.name}`,
          size: parseInt(file.size, 10) || 0,
          lastModified: file.createdAt,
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
      // Reading usage does not prove the agent may prepare the backup folder,
      // so the check does that too (it makes the folder the first time).
      await this.ensureBackupFolder();
      return {
        ok: true,
        message: `Connected to workspace files; backups go to '${BACKUP_FOLDER}' as ${agentName}-<time>${BACKUP_EXTENSION}`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
