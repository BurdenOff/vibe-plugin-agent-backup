import type { Command } from "commander";
import { createInterface } from "node:readline/promises";
import {
  runMultimode,
  pickOutputMode,
  maybePrintJson,
  redact,
  type OutputFlags,
} from "@vibecontrols/plugin-sdk/cli";
import {
  interactiveTable,
  interactiveDetail,
  type TableRow,
} from "./utils/interactive.js";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";
import {
  AgentRequestError,
  backupRequest,
  resolveAgentTarget,
  type TargetFlags,
} from "./agent-client.js";

/** Flags of every backup command: its output mode and its agent. */
type BackupFlags = OutputFlags & TargetFlags;

/** Call the agent's backup API for one command (BOFF-33909). */
async function call<T>(
  host: HostServices | undefined,
  flags: TargetFlags,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const target = await resolveAgentTarget(flags, host);
  return backupRequest<T>(target, method, path, body);
}

const AGENT_URL_OPTION = [
  "--agent-url <url>",
  "Agent to talk to (default: the agent this CLI targets, else http://localhost:3005)",
] as const;

interface BackupRecord {
  id: string;
  timestamp: string | number;
  dbSizeBytes: number;
  storageTarget: string;
  [k: string]: unknown;
}

export function registerBackupCommands(
  program: Command,
  host?: HostServices,
): void {
  const backup = program
    .command("backup")
    .description("Agent storage backup & restore");

  backup
    .command("run")
    .description("Trigger a manual backup")
    .option("--force", "Skip change detection")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(async (opts: { force?: boolean } & BackupFlags) => {
      const data = await call<{
        ok?: boolean;
        backup?: Record<string, unknown>;
        error?: unknown;
      }>(host, opts, "POST", `/run?force=${opts.force ? "true" : "false"}`);
      // A failed backup ends the command with exit code 1 (BOFF-33909), so a
      // script or a scheduler sees it.
      if (!data.ok) process.exitCode = 1;
      if (
        maybePrintJson(opts, {
          ok: !!data.ok,
          action: "run",
          result: redact(data),
        })
      )
        return;
      if (data.ok) {
        const b = data.backup as Record<string, unknown> | undefined;
        if (b && b.error === "Skipped: no changes")
          console.log("No changes detected. Use --force to back up anyway.");
        else if (b)
          console.log(
            `Backup completed: ${b.id}\n  Size: ${(Number(b.dbSizeBytes) / 1024).toFixed(1)} KB\n  Path: ${b.storagePath}\n  Duration: ${b.durationMs}ms`,
          );
      } else
        console.error("Backup failed:", data.error || JSON.stringify(data));
    });

  backup
    .command("restore <backupId>")
    .description("Restore database from a backup")
    .option("--dry-run", "Validate only")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(
      async (backupId: string, opts: { dryRun?: boolean } & BackupFlags) => {
        const data = await call<{
          success?: boolean;
          message?: string;
          preRestorePath?: string;
        }>(host, opts, "POST", "/restore", {
          backupId,
          dryRun: opts.dryRun ?? false,
        });
        if (!data.success) process.exitCode = 1;
        if (
          maybePrintJson(opts, {
            ok: !!data.success,
            action: "restore",
            backupId,
            result: redact(data),
          })
        )
          return;
        console.log(
          data.success ? data.message : `Restore failed: ${data.message}`,
        );
        if (data.preRestorePath)
          console.log(`  Safety backup: ${data.preRestorePath}`);
      },
    );

  backup
    .command("list")
    .description("List available backups")
    .option("--limit <n>", "Limit results", "20")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(async (opts: { limit: string } & BackupFlags) => {
      await runMultimode<{
        ok: boolean;
        total: number;
        backups: BackupRecord[];
      }>({
        mode: pickOutputMode(opts),
        fetchData: () =>
          call<{ ok: boolean; total: number; backups: BackupRecord[] }>(
            host,
            opts,
            "GET",
            `/list?limit=${encodeURIComponent(opts.limit)}`,
          ),
        plain: (data) => {
          if (data.ok && data.backups.length > 0) {
            console.log(`Backups (${data.total} total):\n`);
            for (const b of data.backups)
              console.log(
                `  ${b.id}\n    Date: ${new Date(b.timestamp).toLocaleString()}  Size: ${(b.dbSizeBytes / 1024).toFixed(1)} KB  Target: ${b.storageTarget}\n`,
              );
          } else console.log("No backups found.");
        },
        interactive: async (data) => {
          if (!data.ok || data.backups.length === 0) {
            await interactiveDetail({
              title: "backups",
              body: "No backups found.",
            });
            return;
          }
          const rows: TableRow[] = data.backups.map((b) => ({
            id: b.id,
            label: b.id,
            hint: `${(b.dbSizeBytes / 1024).toFixed(1)} KB`,
            detail: [
              `id:        ${b.id}`,
              `date:      ${new Date(b.timestamp).toLocaleString()}`,
              `size:      ${(b.dbSizeBytes / 1024).toFixed(1)} KB`,
              `target:    ${b.storageTarget}`,
            ].join("\n"),
          }));
          await interactiveTable({
            title: `backups — ${data.total} total`,
            rows,
          });
        },
        json: (data) => redact(data),
      });
    });

  backup
    .command("config")
    .description("Show or update configuration")
    .argument("[action]")
    .argument("[key]")
    .argument("[value]")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(
      async (
        action: string | undefined,
        key: string | undefined,
        value: string | undefined,
        opts: BackupFlags,
      ) => {
        if (!action || action === "show") {
          await runMultimode<{ config: Record<string, unknown> }>({
            mode: pickOutputMode(opts),
            fetchData: () =>
              call<{ config: Record<string, unknown> }>(
                host,
                opts,
                "GET",
                "/config",
              ),
            plain: (data) => {
              // customS3 carries the S3 secret; never print it.
              console.log(JSON.stringify(redact(data.config), null, 2));
            },
            interactive: async (data) => {
              await interactiveDetail({
                title: "backup config",
                body: JSON.stringify(redact(data.config), null, 2),
              });
            },
            json: (data) => redact(data),
          });
          return;
        }
        if (action === "set" && key && value) {
          let parsed: unknown;
          try {
            parsed = parseConfigValue(value);
          } catch (err) {
            console.error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
            return;
          }
          const data = await call<{ ok?: boolean }>(
            host,
            opts,
            "PUT",
            "/config",
            { [key]: parsed },
          );
          if (!data.ok) process.exitCode = 1;
          if (
            maybePrintJson(opts, {
              ok: !!data.ok,
              action: "config-set",
              key,
              value: redact({ [key]: parsed })[key],
            })
          )
            return;
          if (data.ok)
            console.log(
              `Updated ${key} = ${JSON.stringify(redact({ [key]: parsed })[key])}`,
            );
          else console.error(`Could not update ${key}.`);
        } else {
          console.error("Usage: vibe backup config [show | set <key> <value>]");
          process.exitCode = 1;
        }
      },
    );

  backup
    .command("status")
    .description("Show scheduler status")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(async (opts: BackupFlags) => {
      await runMultimode<{ status: Record<string, unknown> }>({
        mode: pickOutputMode(opts),
        fetchData: async () => {
          const data = await call<{ status?: Record<string, unknown> }>(
            host,
            opts,
            "GET",
            "/status",
          );
          if (!data.status) {
            throw new Error(
              "The agent's backup API answered without a status. Update the plugin with `vibe plugin update @vibecontrols/vibe-plugin-agent-backup`.",
            );
          }
          return { status: data.status };
        },
        plain: (data) => {
          const s = data.status;
          console.log(
            `Backup status:\n  Enabled: ${s.enabled}\n  Scheduler: ${s.schedulerRunning ? "running" : "stopped"}\n  Target: ${s.storageTarget}\n  Total: ${s.totalBackups}\n  Last: ${s.lastBackupTime ?? "never"}\n  Next: ${s.nextScheduledBackup ?? "n/a"}`,
          );
        },
        interactive: async (data) => {
          const s = data.status;
          await interactiveDetail({
            title: "backup status",
            body: [
              `Enabled:    ${s.enabled}`,
              `Scheduler:  ${s.schedulerRunning ? "running" : "stopped"}`,
              `Target:     ${s.storageTarget}`,
              `Total:      ${s.totalBackups}`,
              `Last:       ${s.lastBackupTime ?? "never"}`,
              `Next:       ${s.nextScheduledBackup ?? "n/a"}`,
            ].join("\n"),
          });
        },
        json: (data) => redact(data),
      });
    });

  backup
    .command("delete <backupId>")
    .alias("rm")
    .description("Delete a backup and its stored file")
    .option("-y, --yes", "Delete without asking")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(async (backupId: string, opts: { yes?: boolean } & BackupFlags) => {
      if (!opts.yes && !(await confirmDelete(backupId))) {
        console.log("Nothing deleted.");
        return;
      }
      const result = await deleteBackup(host, opts, backupId);
      if (maybePrintJson(opts, { ...result, action: "delete", backupId }))
        return;
      if (result.ok) console.log(`Deleted backup ${backupId}.`);
      else {
        console.error(result.message);
        process.exitCode = 1;
      }
    });

  backup
    .command("test")
    .description("Test storage connection")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(...AGENT_URL_OPTION)
    .action(async (opts: BackupFlags) => {
      await runMultimode<{ ok: boolean; message: string }>({
        mode: pickOutputMode(opts),
        fetchData: () =>
          call<{ ok: boolean; message: string }>(
            host,
            opts,
            "POST",
            "/test-connection",
          ).then((data) => {
            if (!data.ok) process.exitCode = 1;
            return data;
          }),
        plain: (data) => {
          console.log(
            data.ok
              ? `Connection OK: ${data.message}`
              : `Connection failed: ${data.message}`,
          );
        },
        interactive: async (data) => {
          await interactiveDetail({
            title: "backup test",
            body: data.ok
              ? `Connection OK\n${data.message}`
              : `Connection failed\n${data.message}`,
          });
        },
        json: (data) => redact(data),
      });
    });
}

/**
 * Asks before a delete when someone is at the terminal. Without a terminal
 * (a script, CI) nothing is deleted unless `--yes` was given, so a missing
 * flag can never remove a backup unasked.
 */
async function confirmDelete(backupId: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      `Pass --yes to delete backup ${backupId} without a prompt (no terminal to ask on).`,
    );
    process.exitCode = 1;
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `Delete backup ${backupId} and its stored file? This cannot be undone. [y/N] `,
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Deletes one backup through the agent. The agent answers 404 for an id it
 * does not know and 502 when the stored file could not be removed (it then
 * keeps the backup listed so the delete can be repeated); both become a
 * message that says what to do next instead of a bare status.
 */
export async function deleteBackup(
  host: HostServices | undefined,
  flags: TargetFlags,
  backupId: string,
): Promise<{ ok: boolean; message: string }> {
  try {
    await call<{ ok: boolean }>(
      host,
      flags,
      "DELETE",
      `/backups/${encodeURIComponent(backupId)}`,
    );
    return { ok: true, message: "Deleted" };
  } catch (err) {
    if (err instanceof AgentRequestError && err.status === 404)
      return {
        ok: false,
        message: `No backup ${backupId} on this agent. See the ids with 'vibe backup list'.`,
      };
    if (err instanceof AgentRequestError && err.status === 502) {
      const body = err.body;
      const cause =
        body !== null &&
        typeof body === "object" &&
        "error" in body &&
        typeof body.error === "string"
          ? `: ${body.error}`
          : "";
      return {
        ok: false,
        message: `The stored file could not be deleted${cause}. The backup stays listed; run the command again.`,
      };
    }
    throw err;
  }
}

/**
 * Reads a `vibe backup config set <key> <value>` value: true/false, a number,
 * a JSON object (for `customS3`, which has several fields), or else the text
 * as it is.
 */
export function parseConfigValue(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  const trimmed = value.trim();
  if (trimmed.startsWith("{")) {
    // A text that starts with "{" and parses is always one JSON object.
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `The value looks like JSON but could not be read (${reason}). Keep it in a file and pass "$(cat s3.json)".`,
        { cause: err },
      );
    }
  }
  if (trimmed !== "" && !isNaN(Number(trimmed))) return Number(trimmed);
  return value;
}
