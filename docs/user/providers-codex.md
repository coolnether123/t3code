# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex → Sign in to Codex** in **Settings → Providers**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Pick **API key** as the sign-in method and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, add a Codex instance with **Configure manually**. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Configure multiple CLI logins with a **shadow home** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | _(leave empty)_     |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its CODEX_HOME path and Shadow home path fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **CODEX_HOME path**. Keep the shadow directory fresh—don't copy your full Codex home into it.
- The shadow account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **CODEX_HOME path** (no shadow home) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **CODEX_HOME path** from the model picker.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. Connections you made earlier keep working as before.

- Manage shared usage and credits through **Manage usage** in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Disconnecting stops running threads while preserving history.

## Features and options

- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Click **Sign in** on the thread notice, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.

## Use the Codex desktop app

In **Settings > Providers**, turn on **Use Codex desktop app** for a Codex
instance to run its threads in the Codex desktop installation on the machine
hosting that environment. The host app supplies its sign-in, plugins, connectors,
browser extension, and approvals. On macOS, install the host bridge setup. The
server can run on macOS or Windows. The shadow-home setting is hidden while
this option is on because the desktop installation owns the Codex home.

On Windows, sign in to Codex Desktop and install the standalone Codex CLI for the
same Windows account. In a non-elevated PowerShell window, run these commands
once to install and start the local app-server daemon, then confirm its status:

```powershell
codex app-server daemon bootstrap
codex app-server daemon version
```

If you use a custom `CODEX_HOME`, use it for both Codex Desktop and the T3 server.
Keep the Windows path short; the daemon's local socket address has a 108-byte
limit. With **Binary path** left as `codex`, T3 uses the standalone CLI from that
Codex home when it is present. The provider model picker uses the desktop daemon's
model catalog and reasoning options, and T3 sends the selected model and reasoning
level with the turn request.

The setting is saved with the provider instance on its environment. You can
change it from a remote client; it does not switch the host or account used by
another environment. If the host daemon is unavailable, the instance shows its
connection error in provider settings, the model picker, and the thread. T3 does
not switch that instance to managed Chrome or silently choose another provider.
When a desktop-backed thread opens, its work log lists the MCP servers and
bundled plugin skills the daemon reports for that thread. If either inventory
cannot be read, the log says so instead of treating it as an empty list.

## Open native Codex chats

Choose **Codex chats** in the sidebar to view your existing native Codex sessions.
This view keeps Codex conversations separate from your T3 chats while still
letting you search sessions, read their messages and tool activity, and send a
follow-up from the same conversation. A direct link keeps the selected session
open when you refresh or return to it later.

The view works in the T3 Code desktop app, in a desktop browser, and in a mobile
browser. The native React Native mobile app does not include this view; use the
mobile browser when you need to reach native Codex sessions from a phone.

Sending a follow-up requires the Codex host to be connected. T3 reports delivery
as queued, sent, failed, or unconfirmed; the native Codex session remains the
source of truth for the assistant turn and its progress. If the host is
unavailable, reconnect it before sending. T3 watches a delivered turn for up to
five minutes; if it is still running, choose **Keep watching** or refresh the
conversation to continue observing it.

Native Codex permission settings and the connected host's project policy
continue to apply to these sessions. T3 can show that a session needs
attention, but it cannot approve a Codex request that the connected host does
not support. Use the native Codex session when it asks for an approval or other
interaction.

Existing chats show **Codex CLI** or **Codex desktop** in the chat header and
sidebar. On mobile, the same label appears above the chat and beside its list
entry. The label describes the chat's configured provider instance, not the app
you use to view it. If you change that instance's runtime setting later, the
label follows the setting; it is not a historical record of earlier turns.

In the web or desktop client, **Start desktop draft** on a Codex CLI chat opens a separate chat draft in
the same project and checkout when a desktop-backed Codex instance is ready.
It copies the currently loaded transcript into the unsent message. Earlier
turns may be omitted; load them first or add the missing context yourself.
Review and edit the message before sending. A transcript above the message
limit does not create a draft. This is text context, not a native
continuation: the desktop app gets a new provider thread, while the original
chat and its history stay unchanged. Files, attachments, approvals, and live
tool state do not transfer as active state.
