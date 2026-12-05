# Elora's nightly T3 update

Read the last outcome in `~/.local/share/t3-nightly/runs/last-status.txt`. A landed line gives the commit and completion time. A held line explains which admission check found work still in progress or low battery. A failed line names the operation or error. Detailed receipts live in `run-*/result.json` beside their command logs. Treat those directories as private because the install checks read existing chats.

## Run the scheduled job

Elora's background LaunchAgent, `com.christinesmith.t3-nightly-sync`, runs at 03:30 in `America/New_York`, or 02:30 Central. To trigger the registered job once and read its status, use the logged-in user's launchd domain.

```sh
launchctl kickstart "gui/$(id -u)/com.christinesmith.t3-nightly-sync"
launchctl print "gui/$(id -u)/com.christinesmith.t3-nightly-sync"
cat ~/.local/share/t3-nightly/runs/last-status.txt
```

Kickstart returns before the job finishes. Check the time on the status line after the job exits. Leave an already-running job in place.

## Source and registration

The scheduled job reads `~/.local/share/t3-nightly/config.json`. Keep it owner-only, mode 0600. Its repository is `~/Developer/t3code/.git`, its branch is `christine/guarded-continuations-sol` and its deployment target is `elora`. Use absolute paths in the file. Preserve the verified machine identity, Node and Vite Plus paths, focused tests and guarded installer backup directory. Each run derives the expected listener from Elora's desktop exposure setting and pins the setting and running process through the pre-stop check. The installer verifies its replacement process against the same setting before accepting the swap.

Launchd reads the wrapper from the release branch's Git object at the start of each invocation. The wrapper checks the same commit under the nightly lock, creates a detached worktree and takes a private copy of its controller scripts before the merge. An update to the release branch takes effect on the next invocation. A dirty checkout or an edit to another branch cannot replace the running controller.

Keep the release branch free of attached worktrees. Develop and test a repair on a separate branch. Before advancing the release branch, confirm the installed source and previous release tip are both ancestors of the tested commit. Under the nightly lock, advance the local ref with its expected previous value. A changed value requires a fresh comparison. This procedure needs no push.

For a fresh registration, run the installer from the tested release source on verified Elora. Inspect its plan before installing.

```sh
node scripts/register-t3-nightly-macos.mjs "$HOME/.local/share/t3-nightly/config.json"
node scripts/register-t3-nightly-macos.mjs "$HOME/.local/share/t3-nightly/config.json" --execute
```

Registration retains the 03:30 local schedule and background priority. It refuses a conflicting schedule or an existing copy of the same plist. If migrating an old registration, retain its plist and confirm that its job has finished before replacing and reloading that exact label. Normal branch updates use the existing registration.

## What happens overnight

Elora checks power, keyboard and mouse idle time, background agents, T3 work, pending requests, speech playback and other guarded installers. It needs over 20 minutes without keyboard or mouse input. A Mac on battery needs at least 40% charge. The controller checks again before expensive work and the installer rechecks before stopping the running app.

With the Deck's “Listen while I work” setting on, passive listening passes with a fresh listener heartbeat. A reported call, speech or active dashboard recording holds the update. If the Deck cannot confirm listening, the receipt reports a failed check.

The candidate merges the current upstream main. For a recurring conflict, an operator can save a reviewed two-parent merge at the local ref `refs/archive/nightly-reviewed/<base>/<original-upstream>`. Use full commit IDs. The first parent must be the current release base and the second must be the named upstream commit. The nightly can then stage the complete reviewed tree, including new files. If upstream has advanced, Git must merge those changes cleanly into the reviewed resolution. The run receipt records the proposal and fetched upstream commit.

A conflict without a usable proposal can start one `gpt-6.2-sol` high resolver in the run's checkout. Its transcript and the exact revisions stay with the run. The controller installs dependencies from the merged lockfile with `vp install --frozen-lockfile`, then runs the required checks, tests and package build in that checkout. The approved sidebar and message-link commit must be an ancestor of the release.

The controller advances the local release branch by fast-forward after the candidate passes its gates and packaging. The installed commit stays reachable if the installer subsequently holds. The guarded macOS installer retains a rollback. Acceptance requires the installed release, health and environment identity, two existing chats' latest messages, checkpoint and served fork assets to match the saved evidence. An interrupted installation retains its swap journal and rollback evidence for reconciliation. A source hash alone cannot accept it.

This job installs on Elora. Millie's service, source, credentials and rollback state belong to its own host. Any future deployment there needs a tested target and fresh admission on Millie.

## If a run stops

The Python supervisor owns a non-inherited kernel lock. Every five minutes it compares command and resolver output, changes in the worker process group, disk I/O, page-ins and peak memory. Productive work has no elapsed-time limit. Two successive samples without observable progress trigger termination of that run's group. A silent fixed-memory computation without I/O or child activity can look like a stalled process. The private logs identify the last stage.

The supervisor waits for remaining worker or installer rollback processes before removing its worktree. A separate pipe reader detects supervisor death. It verifies the recorded process group, cleans up the temporary checkout, and writes a failed receipt with the swap evidence. A later launch also checks for an interrupted run after a machine restart. Keep the lock file in place. Its existence does not indicate an active owner.

For a hold, leave the schedule in place for the next quiet window. For a failure, inspect the named operation in that run's log. If the receipt records an attempted swap, preserve the installer state and rollback while checking what is actually installed. Source work for a future run always starts in a new checkout.
