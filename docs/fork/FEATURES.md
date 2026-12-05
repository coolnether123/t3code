# Fork features to preserve during nightly merges

This inventory records the fork behavior retained on upstream nightly
`v0.1.14-nightly.20261204.5690`. Upstream subagents and delegated tasks replaced
the old fork workers.

| Behavior                                                                                 | Source owners                                                                                                                   | Existing verification                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice calls, operator notifications, new-chat calls, streaming and barge-in              | `apps/server/src/speech/`, `packages/contracts/src/speech.ts`, web speech components                                            | Speech service and store tests beside their sources; `packages/contracts/src/speech.test.ts`                                                                    |
| Otis button, conversation screen, chronological call timeline and personality activation | `apps/web/src/components/otis/`, `apps/web/src/session-logic.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts` | Otis browser tests, `session-logic.test.ts`, `CodexAdapterV2.test.ts`, orchestration HTTP snapshot tests                                                        |
| Usage and Limits modals retain their public URLs, reset history, paid line and year view | `apps/web/src/routes/_chat.usage.tsx`, `apps/web/src/routes/_chat.usage-resets.tsx`, `apps/web/src/components/usage/`           | Usage and reset report tests beside their sources; integrated desktop and phone-width verification                                                              |
| Usage history, quota and reset history, prompt reports and repeated-input reports        | `apps/server/src/usage/`, `packages/contracts/src/usage.ts`, mobile usage state and widgets                                     | `UsageService.test.ts`, `UsageService.scan.test.ts`, `usagePromptReport.test.ts`, `usageRepeatedInput.test.ts`, `usageScanStore.test.ts` in the usage directory |
| Bounded usage reads continue refreshing until complete                                   | `apps/server/src/usage/`                                                                                                        | Usage service and scan tests, including cancellation and deadline cases                                                                                         |
| Environment-scoped sidebar and last selected chat per environment                        | `apps/web/src/`, `packages/client-runtime/`                                                                                     | Existing sidebar and environment state tests; inspect current entry points before resolving moved files                                                         |
| Birthday celebration preference                                                          | `apps/web/src/components/`, web settings                                                                                        | `apps/web/src/components/BirthdayCelebration.browser.test.tsx`                                                                                                  |
| Desktop daemon support, continuation of isolated-home sessions, sandbox and MCP recovery | Server provider adapters and provider packages                                                                                  | Adapter and provider tests beside the affected implementation; preserve upstream CLI authentication behavior                                                    |
| Managed Chrome control                                                                   | Server browser services and CLI                                                                                                 | Existing browser service and CLI tests                                                                                                                          |
| Authenticated semantic agent CLI                                                         | `apps/server/src/cli/agent.ts`, `agentProtocol.ts`                                                                              | `agent.test.ts`, `agentProtocol.test.ts`, `agentExit.test.ts` in that directory                                                                                 |
| Sol default and discovery with Luna and Astra retained                                   | Contracts and provider discovery                                                                                                | Model selection and provider discovery tests beside those implementations                                                                                       |
| Telemetry defaults off                                                                   | Settings contracts and server settings                                                                                          | Existing settings default tests                                                                                                                                 |
| Windows deployment mirror pruning with protected runtime state                           | `scripts/launch-t3-code.ps1`, `scripts/t3-build-common.ps1`                                                                     | `scripts/launch-t3-code.test.ps1`                                                                                                                               |

The Mac staged-install and maintenance-lock changes remain part of fork history.
Windows nightly sync must preserve them in merges without running Mac deployment
commands or updating Mac branches. A moved feature needs its source and test
mapping updated here before the sync candidate is accepted.

Windows release preparation, idle evidence, supervisor coordination, recovery and
nightly sync live in `scripts/t3-*.mjs`, `scripts/t3-*.ps1` and
`tools/t3-supervisor/`. Their isolated checks are the matching `.fixture.mjs`
files. Open-call coverage crosses `apps/server/src/speech/callStore.ts`,
`apps/server/src/orchestration-v2/http.ts`, `apps/server/src/cli/agentProtocol.ts`
and `packages/contracts/src/orchestrationV2.ts`; `callService.test.ts` covers the
call lifecycle and unavailable registry.

## macOS patches

| Patch                                                                                       | Decision and reason                                                                                      |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Project sections, history and sort order (`2ab1f84aba`, `9cc78787f4`)                       | Keep. Existing projects use section membership and history. Upstream task folders cover scheduled tasks. |
| Scheduled task to project section (`84b2c5e64f`)                                            | Keep the section foreign key independently of the upstream scheduled-task folder field.                  |
| Per-message feedback (`1645028d1c`)                                                         | Keep the message rows and feedback commands. Upstream collects agent feedback with a different schema.   |
| Wait sidebar (`3b81fb44e9`)                                                                 | Keep the fork's view of waiting threads.                                                                 |
| Thread and section links (`16821b9035`, `506915ac86`)                                       | Keep macOS link dispatch and thread autolinks. Adopt upstream's balanced Markdown destination parser.    |
| Child thread lineage                                                                        | Keep the `child` relationship in the protocol and projection. Elora's saved threads use it.              |
| Guarded continuation (`662dfbe7b2`, `5556afe825`)                                           | Keep continuation ownership and scoped provider homes.                                                   |
| Stale provider recovery (`1a591cc2a2`, `508b0a86b6`)                                        | Keep local recovery for the fork's stale provider sessions.                                              |
| Desktop daemon fallback (`f222abdd57`)                                                      | Keep the platform daemon fallback and background launch.                                                 |
| Named accounts and model defaults                                                           | Keep the Mac account routing and local model preferences.                                                |
| Quota archives (`a06d76c567`)                                                               | Keep the SHA-256 and UUID archive format for existing usage history.                                     |
| Project cache TTL and sampling (`bb378228bd`, `4da726846e`)                                 | Drop the older implementation. Upstream owns these paths on this nightly.                                |
| Antigravity foreign credentials, Windows path deduplication and project-picker cancellation | Use upstream's implementation. Keep fork account routing and CLIProxy integration.                       |

Mac v2 databases from the older fork reuse upstream IDs 81–101. Startup
validates the known ledger, archives those 21 records, records 16 equivalent
upstream migrations under their canonical IDs and retains the five distinct
fork migrations in a separate ledger. The migration fixtures verify the known
history and reject an unfamiliar history before writing. The release rehearsal
checks database integrity, migration records, retained data and a real server
snapshot on a copy.

Run the macOS nightly release from a reviewed checkout on the target host.

```sh
/usr/bin/python3 scripts/t3-nightly-macos-lock.py --upstream-nightly /absolute/path/nightly.json
```

The private configuration uses `role` (`backend` or `desktop`), `repository`,
`artifactRoot`, `backupRoot`, `baseDir`, `lockRoot`, `node`, `vp`, `forkRef`,
and `taskId`. All paths are absolute. Point `lockRoot` to the host's existing
nightly lock directory, `forkRef` to the initially reviewed fork ref, and
`node` and `vp` to the workspace toolchain. A backend also needs `runtimeNode`
for its deployed runtime. The repository needs its `upstream` and `origin`
remotes. The most recent successful release becomes the fork input for the
next run. A conflict leaves the candidate worktree for review.

The desktop rollback command is
`bash scripts/launch-t3-code-macos.sh --nightly-v2 --rollback-nightly <run-id> --backup-root <path> --expected-branch HEAD --expected-commit <release-sha>`.
The backend rollback command is
`node scripts/deploy-macos-backend.ts --rollback-nightly <nightly-rollback.json>`.
Use the exact source checkout and release receipt for the affected host.
