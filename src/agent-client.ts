/**
 * How the `vibe backup ...` commands reach the agent's backup API
 * (BOFF-33909): the plugin SDK's agent client, which every plugin command
 * shares. It picks the agent (`--agent-url`, the environment, the host CLI),
 * its key (AGENT_API_KEY, the older VIBE_AGENT_API_KEY, else the key the
 * agent CLI hands to plugin commands; never sent to a remote agent unasked)
 * and the profile-scoped path, and its errors say what to do next.
 */
import {
  agentRequest,
  type AgentTarget,
} from "@vibecontrols/plugin-sdk/agent-client";

export {
  AgentRequestError,
  resolveAgentTarget,
  type AgentTarget,
  type TargetFlags,
} from "@vibecontrols/plugin-sdk/agent-client";

const PLUGIN_PACKAGE = "@vibecontrols/vibe-plugin-agent-backup";

/** One request to the agent's backup API (`/backup<path>`). */
export function backupRequest<T>(
  target: AgentTarget,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  fetchImpl?: typeof fetch,
): Promise<T> {
  return agentRequest<T>(target, method, `/backup${path}`, body, {
    pluginPackage: PLUGIN_PACKAGE,
    fetchImpl,
  });
}
