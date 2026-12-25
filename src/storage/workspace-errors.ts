/**
 * Turns a failed workspace files call into an error that names the cause and
 * the next step (BOFF-33915).
 *
 * The agent's gateway client reports a refused request as
 * `Gateway request failed at <url>: <message> (<status>)`, and GraphQL errors
 * arrive as plain messages. Shown as they are, a 403 reads "You don't have
 * permission to do that", which tells the person neither whose permission is
 * missing nor what to do about it.
 */

/** What a refusal means, judged from the status code and wording the gateway uses. */
export type WorkspaceFilesFailure =
  "permission" | "unauthenticated" | "unavailable" | "other";

const PERMISSION =
  /\(403\)|\b403\b|forbidden|permission|not allowed|access denied|default:deny/i;
const UNAUTHENTICATED =
  /\(401\)|\b401\b|unauthenticated|unauthori[sz]ed|session expired|credential/i;
const UNAVAILABLE =
  /\((?:502|503|504)\)|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|timed out|unreachable/i;

export function classifyWorkspaceFilesFailure(
  message: string,
): WorkspaceFilesFailure {
  if (UNAUTHENTICATED.test(message)) return "unauthenticated";
  if (PERMISSION.test(message)) return "permission";
  if (UNAVAILABLE.test(message)) return "unavailable";
  return "other";
}

/** The step to suggest for each kind of failure. */
const NEXT_STEP: Record<WorkspaceFilesFailure, string> = {
  permission:
    "The workspace refused this agent's own credentials for workspace files. " +
    "Linked agents receive the file permissions automatically within about 10 minutes; " +
    "try again then. If it still fails, link the agent again with 'vibe setup', " +
    "or switch the backup storage target to Custom S3.",
  unauthenticated:
    "The workspace did not accept this agent's credentials. " +
    "Run 'vibe setup' to link the agent again, then retry.",
  unavailable:
    "The workspace files service could not be reached. Check the agent's network connection and retry in a minute.",
  other:
    "Retry in a minute; if it keeps failing, check the agent log ('vibe logs') for details.",
};

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return String(cause);
}

/**
 * Error for a failed workspace files call. Its message reads
 * `Could not <action> in workspace files: <cause>. <next step>` so the
 * original cause stays visible next to the advice.
 */
export class WorkspaceFilesError extends Error {
  readonly failure: WorkspaceFilesFailure;
  readonly detail: string;

  constructor(action: string, cause: unknown) {
    const raw = messageOf(cause).trim() || "unknown error";
    const failure = classifyWorkspaceFilesFailure(raw);
    super(
      `Could not ${action} in workspace files: ${raw.replace(/\.$/, "")}. ${NEXT_STEP[failure]}`,
    );
    this.name = "WorkspaceFilesError";
    this.failure = failure;
    this.detail = raw;
  }
}
