/**
 * The name an agent's backups are kept under: the start of the file name in
 * workspace files, and the folder in Custom S3. Before BOFF-36306 it was the
 * agent's own folder below `backups/vibecontrols/agents/` in workspace files,
 * and older backups are still found there by this name.
 *
 * The folder used to be named after the agent's name alone, which defaults to
 * the machine's host name. Two agent identities then shared one folder: a
 * second profile on the same machine, or the same machine linked again after
 * its agent was removed from the workspace. wspace-files-svc gives EDIT on a
 * folder only to the identity that created it, so every backup of the second
 * agent was refused with "You do not have EDIT permission on this folder"
 * (BOFF-33915, seen on the Linux test machine on 25 December).
 *
 * The agent's workspace record id is unique per link, so a short piece of it
 * keeps the backups of two agents apart while the name stays readable. An agent that is not linked (Custom S3 only) has no record id and
 * keeps the plain name.
 */

/** Characters of the record id kept in the folder name. */
const RECORD_ID_CHARS = 8;
/** The longest agent name kept in the folder name. */
const MAX_NAME_LENGTH = 64;

export function backupFolderName(
  agentName: string,
  agentRecordId: string | null | undefined,
): string {
  // A slash would split the folder path and a backslash or colon is refused
  // by some storage backends; the name is only a label, so they become dashes.
  const name =
    agentName
      .replace(/[/\\:]+/g, "-")
      // Leading and trailing dots go too, so "." or ".." can never name a
      // folder that reads as a relative path.
      .replace(/^[\s.-]+|[\s.-]+$/g, "")
      .slice(0, MAX_NAME_LENGTH) || "agent";
  const id = (agentRecordId ?? "")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, RECORD_ID_CHARS)
    .toLowerCase();
  return id ? `${name}-${id}` : name;
}
