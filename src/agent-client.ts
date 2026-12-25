/**
 * How the `vibe backup ...` commands reach the agent's backup API
 * (BOFF-33909).
 *
 * The commands used to call `http://localhost:3005` with the key from
 * `VIBE_AGENT_API_KEY`. An agent on any other port was unreachable, there was
 * no `--agent-url`, and the key is not in that variable, so the agent
 * answered 401 and `vibe backup status` crashed with "undefined is not an
 * object (evaluating 's.enabled')". This follows vibe-plugin-tunnel's
 * agent client (BOFF-33848): the agent URL from the flag, the environment or
 * the host, the key from the host CLI, and errors that say what to do next.
 */
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

export const DEFAULT_AGENT_URL = "http://localhost:3005";

/** The config key under which the agent CLI hands out its API key. */
export const AGENT_API_KEY_CONFIG = "static-api-key";

/** Flags every backup command accepts to pick its agent. */
export interface TargetFlags {
  agentUrl?: string;
}

/** Where the commands send their requests, and how they sign in. */
export interface AgentTarget {
  baseUrl: string;
  profile: string;
  headers: Record<string, string>;
}

type Env = Record<string, string | undefined>;

/** The agent the commands talk to, in priority order. */
export function resolveAgentBaseUrl(
  flags: TargetFlags,
  host: Pick<HostServices, "getAgentBaseUrl"> | undefined,
  env: Env = process.env,
): string {
  const raw =
    flags.agentUrl ||
    env.AGENT_BASE_URL ||
    env.AGENT_URL ||
    env.VIBE_AGENT_URL ||
    host?.getAgentBaseUrl?.() ||
    DEFAULT_AGENT_URL;
  return raw.trim().replace(/\/+$/, "");
}

/** The profile whose backups the commands manage. */
export function resolveProfile(env: Env = process.env): string {
  const profile = env.VIBECONTROLS_PROFILE || "default";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
    throw new Error(
      `VIBECONTROLS_PROFILE '${profile}' is not a valid profile name.`,
    );
  }
  return profile;
}

const LOCAL_AGENT_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

/** True when the URL points at this machine. */
export function isLocalAgentUrl(agentUrl: string): boolean {
  try {
    const hostname = new URL(agentUrl).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    return LOCAL_AGENT_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/**
 * The agent API key for `baseUrl`. For an agent on this machine: the
 * environment, else the key the agent CLI hands out for that agent, else
 * the key of the agent the CLI targets. For a remote URL the local key is
 * never sent; AGENT_API_KEY only with VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1.
 */
export async function resolveApiKey(
  host: Pick<HostServices, "getConfig"> | undefined,
  baseUrl: string,
  env: Env = process.env,
): Promise<string | undefined> {
  const local = isLocalAgentUrl(baseUrl);
  const fromEnv = env.AGENT_API_KEY ?? env.X_AGENT_API_KEY;
  if (fromEnv) {
    if (local || env.VIBECONTROLS_SEND_API_KEY_TO_REMOTE === "1") {
      return fromEnv;
    }
    throw new Error(
      `Refusing to send AGENT_API_KEY to ${baseUrl}, which is not this machine. Set VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1 only if you trust that agent, or unset AGENT_API_KEY.`,
    );
  }
  if (!local) return undefined;
  try {
    // Agents from BOFF-33909 on serve the key of the agent at a given URL;
    // older ones only the key of the agent the CLI targets.
    const forUrl = await host?.getConfig?.(
      `${AGENT_API_KEY_CONFIG}:${baseUrl}`,
    );
    if (forUrl) return forUrl;
    return (await host?.getConfig?.(AGENT_API_KEY_CONFIG)) || undefined;
  } catch {
    return undefined;
  }
}

export async function resolveAgentTarget(
  flags: TargetFlags,
  host: HostServices | undefined,
  env: Env = process.env,
): Promise<AgentTarget> {
  const profile = resolveProfile(env);
  const baseUrl = resolveAgentBaseUrl(flags, host, env);
  const key = await resolveApiKey(host, baseUrl, env);
  return {
    baseUrl,
    profile,
    headers: key ? { "x-agent-api-key": key } : {},
  };
}

/** The profile-scoped URL of a backup API path such as `/status`. */
export function backupUrl(target: AgentTarget, path: string): string {
  return `${target.baseUrl}/api/profiles/${encodeURIComponent(target.profile)}/backup${path}`;
}

function isConnectionRefused(err: unknown): boolean {
  const code =
    err && typeof err === "object"
      ? (err as { code?: unknown }).code
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return (
    code === "ECONNREFUSED" ||
    code === "ConnectionRefused" ||
    /ECONNREFUSED|ConnectionRefused|Unable to connect/i.test(message)
  );
}

/**
 * One request to the agent's backup API. Failures say what to do next: an
 * agent that does not answer, a missing or wrong key, a backup plugin the
 * agent has not loaded, or the agent's own error message.
 */
export async function backupRequest<T>(
  target: AgentTarget,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(backupUrl(target, path), {
      method,
      headers:
        body === undefined
          ? target.headers
          : { "Content-Type": "application/json", ...target.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (isConnectionRefused(err)) {
      throw new Error(
        `No agent answered at ${target.baseUrl}. See which agents run and on which port with \`vibe list\`, then pass --agent-url http://localhost:<port>, or start the agent with \`vibe start\`.`,
        { cause: err },
      );
    }
    throw err;
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `The agent at ${target.baseUrl} refused the request (${res.status}). Run the command on the agent's machine as the user who started it, or set AGENT_API_KEY to the key shown by \`vibe key show --show-secret\`.`,
    );
  }
  if (res.status === 404) {
    throw new Error(
      `The agent at ${target.baseUrl} has no backup API. Install the plugin with \`vibe plugin install @vibecontrols/vibe-plugin-agent-backup\`, then restart the agent with \`vibe restart\`.`,
    );
  }
  const text = await res.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const fields =
      parsed && typeof parsed === "object"
        ? (parsed as { error?: unknown; message?: unknown; details?: unknown })
        : {};
    const detail =
      [fields.error, fields.message, fields.details]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .join(": ") || text;
    throw new Error(
      `${method} ${path} failed (${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  if (parsed === undefined) {
    throw new Error(
      `${method} ${path}: the agent at ${target.baseUrl} did not answer with JSON.`,
    );
  }
  return parsed as T;
}
