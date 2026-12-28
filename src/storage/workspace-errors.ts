/**
 * Turns a failed workspace files call into an error that names the cause and
 * the next step (BOFF-33915).
 *
 * The agent's gateway client reports a refused request as
 * `Gateway request failed at <url>: <message> (<status>)`, and GraphQL errors
 * arrive as plain messages. Shown as they are, a 403 reads "You don't have
 * permission to do that", which tells the person neither whose permission is
 * missing nor what to do about it.
 *
 * Messages stay short (the web app's Backup tab shows at most 200 characters),
 * so the full original text is kept on {@link WorkspaceFilesError.detail} for
 * the agent log.
 */

/** What a refusal means, judged from the status code and wording the gateway uses. */
export type WorkspaceFilesFailure =
  | "permission"
  | "folder"
  | "unauthenticated"
  | "quota"
  | "unavailable"
  | "other";

const PERMISSION =
  /\(403\)|\b403\b|forbidden|permission|not allowed|access denied|default:deny/i;
/**
 * wspace-files-svc refused the folder itself ("You do not have EDIT permission
 * on this folder"): the agent may use workspace files, but not save into this
 * folder. Every agent may save into the shared backup folder, so this is
 * unexpected; it was common when each agent had a folder that only the identity
 * that made it could write to (BOFF-33915).
 */
const FOLDER_PERMISSION = /permission on this folder/i;
const UNAUTHENTICATED =
  /\(401\)|\b401\b|unauthenticated|unauthori[sz]ed|session expired|credential/i;
/**
 * The workspace's plan refused the call: wspace-files-svc checks folders
 * (platform.folders.count) and stored bytes (platform.files.storage_bytes)
 * against the plan, and the gateway answers a missing or used-up allowance
 * with QUOTA_NOT_PROVISIONED or QUOTA_EXHAUSTED and HTTP 429 (wording from
 * wspace-public-gateway quota-messages.ts).
 */
const QUOTA =
  /quota|plan does not include|plan's limit|allowance reached|QUOTA_NOT_PROVISIONED|QUOTA_EXHAUSTED|QUOTA_EXCEEDED|storage limit/i;
/** A transient rate limit, which is not a plan refusal even when it says "limit". */
const RATE_LIMITED = /too many requests|rate limit/i;
const UNAVAILABLE =
  /\(5\d\d\)|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|timed out|unreachable/i;

export function classifyWorkspaceFilesFailure(
  message: string,
): WorkspaceFilesFailure {
  if (UNAUTHENTICATED.test(message)) return "unauthenticated";
  if (RATE_LIMITED.test(message)) return "unavailable";
  if (QUOTA.test(message)) return "quota";
  if (FOLDER_PERMISSION.test(message)) return "folder";
  if (PERMISSION.test(message)) return "permission";
  if (UNAVAILABLE.test(message)) return "unavailable";
  return "other";
}

/** The longest piece of an unrecognised cause that goes into the message. */
const MAX_CAUSE_LENGTH = 50;
/**
 * The longest step description that goes into the message. Steps can carry a
 * folder name (the agent's name), which has no length limit of its own.
 */
const MAX_ACTION_LENGTH = 60;
/** The longest plan refusal that goes into the message (its first sentence). */
const MAX_QUOTA_CAUSE_LENGTH = 50;
/** What the web app's Backup tab shows of an error. */
export const MAX_MESSAGE_LENGTH = 200;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The HTTP status the gateway client appends as ` (<status>)`, when there is one. */
function statusOf(raw: string): string | null {
  return /\((\d{3})\)\s*$/.exec(raw)?.[1] ?? null;
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return String(cause);
}

/** The cause without the gateway client's "Gateway request failed at <url>: " prefix. */
function shortCause(raw: string): string {
  const text = raw
    .replace(/^Gateway request failed at \S+:\s+/i, "")
    .replace(/\.$/, "")
    .trim();
  return clip(text, MAX_CAUSE_LENGTH);
}

/**
 * The first sentence of a plan refusal, without the gateway prefix and the
 * status. The rest of the gateway's text ("A workspace admin can review the
 * plan…") is replaced by the backup-specific next step.
 */
function quotaCause(raw: string): string {
  const text = raw
    .replace(/^Gateway request failed at \S+:\s+/i, "")
    .replace(/\s*\(\d{3}\)\s*$/, "")
    .trim();
  const sentence = /^(.+?[.!])(\s|$)/.exec(text)?.[1] ?? text;
  return clip(sentence.replace(/\.$/, ""), MAX_QUOTA_CAUSE_LENGTH);
}

function describeFailure(
  action: string,
  failure: WorkspaceFilesFailure,
  raw: string,
): string {
  const step = clip(action, MAX_ACTION_LENGTH);
  const status = statusOf(raw);
  const code = status ? ` (${status})` : "";
  switch (failure) {
    case "permission":
      return `Could not ${step}: the workspace refused this agent's credentials${code}. Try again in 10 minutes, run 'vibe setup' to relink, or use Custom S3 storage.`;
    case "folder":
      return `Could not ${step}: this agent may not save into the backup folder${code}. Ask a workspace admin to contact support, or use Custom S3 storage.`;
    case "unauthenticated":
      return `Could not ${step}: the workspace did not accept this agent's credentials${code}. Run 'vibe setup' to link the agent again.`;
    case "quota":
      return `Could not ${step}: ${quotaCause(raw)}${code}. Ask a workspace admin to raise the plan's limit, or use Custom S3 storage.`;
    case "unavailable":
      return `Could not ${step}: workspace files is unavailable (${shortCause(raw)}). Check the network, then retry.`;
    case "other":
      return `Could not ${step}: ${shortCause(raw)}. Retry; if it keeps failing, see 'vibe logs'.`;
  }
}

/** Error for a failed workspace files call: a short, actionable message, with the full cause on `detail`. */
export class WorkspaceFilesError extends Error {
  readonly failure: WorkspaceFilesFailure;
  readonly detail: string;

  constructor(action: string, cause: unknown) {
    const raw = messageOf(cause).trim() || "unknown error";
    const failure = classifyWorkspaceFilesFailure(raw);
    // The parts are clipped so the whole message fits; this is the last guard.
    super(clip(describeFailure(action, failure, raw), MAX_MESSAGE_LENGTH));
    this.name = "WorkspaceFilesError";
    this.failure = failure;
    this.detail = raw;
  }
}

/**
 * The chosen storage target cannot be used at all (for example the agent was
 * never linked). The message already says what to do.
 */
export class StorageTargetNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageTargetNotReadyError";
  }
}

/** True for the expected failures whose message tells the person what to do. */
export function isActionableBackupError(err: unknown): boolean {
  return (
    err instanceof WorkspaceFilesError ||
    err instanceof StorageTargetNotReadyError
  );
}
