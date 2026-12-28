# @vibecontrols/vibe-plugin-agent-backup

<!-- VIBECONTROLS_OSS_BODY_START -->

> Back up the agent's database to workspace files or your own S3 bucket — restore on demand.

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-agent-backup
```

Or install the npm package directly into an existing project that hosts the VibeControls agent:

```bash
bun add @vibecontrols/vibe-plugin-agent-backup
# or
npm install @vibecontrols/vibe-plugin-agent-backup
```

## How it works

**Agent** plugins extend the agent itself with cross-cutting capabilities (state backup / restore, AI-provider configuration, etc.). They are not tied to a single meta plugin contract.

## Commands

```bash
vibe backup status            # scheduler, target, last and next backup
vibe backup run [--force]     # back up now (--force skips change detection)
vibe backup list [--limit n]
vibe backup restore <id> [--dry-run]
vibe backup delete <id> [--yes]   # remove a backup and its stored file (alias: rm)
vibe backup config [show | set <key> <value>]
vibe backup test              # check the storage connection
```

Workspace storage (the default target) keeps the backups of every agent in one folder of the workspace's files, `VibeControls/Agent Backups`. A file is named `<agent>-<id>-<time>.vcbackup`, where `<id>` is the first eight characters of the agent's workspace record id, so the backups of two agents stay apart even when they share a machine or a machine is linked again. A backup is private to the agent that made it, and the folder does not count towards the plan's folder limit. Backups made by earlier versions stay in `backups/vibecontrols/agents/<agent>-<id>` and can still be restored and deleted. The workspace's plan must include file storage. When it does not, `vibe backup test` and `vibe backup run` say so and name the next step: a workspace admin raises the plan's limit, or you switch to Custom S3 storage:

```bash
# s3.json: {"endpoint": "https://s3.<region>.amazonaws.com", "bucket": "...", "region": "...",
#           "accessKeyId": "...", "secretAccessKey": "...", "pathPrefix": "vibecontrols"}
vibe backup config set customS3 "$(cat s3.json)"   # a file keeps the secret out of your shell history
vibe backup config set storageTarget custom-s3
vibe backup test
```

Every command talks to the agent this CLI targets. Pass `--agent-url http://localhost:<port>` for another agent on this machine (`vibe list` shows them); its key is found the same way as for the core `vibe` commands, or set `AGENT_API_KEY` (the older `VIBE_AGENT_API_KEY` still works). A key from the environment is never sent to an agent on another machine unless `VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1` is set. `--json` prints machine-readable output.

## More

- npm: <https://www.npmjs.com/package/@vibecontrols/vibe-plugin-agent-backup>
- Source: <https://github.com/BurdenOff/vibe-plugin-agent-backup>
- Plugin contract / SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- Plugin catalogue: <https://vibecontrols.com/plugins/agent-backup>

<!-- VIBECONTROLS_OSS_BODY_END -->

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
