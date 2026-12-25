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

/** The longest piece of an unrecognised cause that goes into the message. */
const MAX_CAUSE_LENGTH = 60;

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
  return text.length > MAX_CAUSE_LENGTH
    ? `${text.slice(0, MAX_CAUSE_LENGTH - 1)}…`
    : text;
}

function describeFailure(
  action: string,
  failure: WorkspaceFilesFailure,
  raw: string,
): string {
  switch (failure) {
    case "permission":
      return `Could not ${action}: the workspace refused this agent's credentials (403). Try again in 10 minutes, run 'vibe setup' to relink, or use Custom S3 storage.`;
    case "unauthenticated":
      return `Could not ${action}: the workspace did not accept this agent's credentials (401). Run 'vibe setup' to link the agent again.`;
    case "unavailable":
      return `Could not ${action}: workspace files could not be reached (${shortCause(raw)}). Check the agent's network and retry.`;
    case "other":
      return `Could not ${action}: ${shortCause(raw)}. Retry; if it keeps failing, see 'vibe logs'.`;
  }
}

/** Error for a failed workspace files call: a short, actionable message, with the full cause on `detail`. */
export class WorkspaceFilesError extends Error {
  readonly failure: WorkspaceFilesFailure;
  readonly detail: string;

  constructor(action: string, cause: unknown) {
    const raw = messageOf(cause).trim() || "unknown error";
    const failure = classifyWorkspaceFilesFailure(raw);
    super(describeFailure(action, failure, raw));
    this.name = "WorkspaceFilesError";
    this.failure = failure;
    this.detail = raw;
  }
}
