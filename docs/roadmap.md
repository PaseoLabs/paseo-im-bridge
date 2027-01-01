# Feishu roadmap

## 0.3.0 · Manage Feishu conversations and tasks

Keep each bot’s credentials and conversations separate. Preserve individual DMs across group policy changes. Let people continue a conversation or start an independent task without changing the default session.

- Confirm that ordinary mentions in a new group share context and that existing topics keep their bindings. Check that only the initiator can continue a separate task.
- Match each separate task to its topic ID. Archive only idle sessions with confirmed replies. Restore the original session before continuing.

- Keep activity collapsed until requested. Show the last ten incoming and outgoing events per active route without exposing chat content, attachments, sender identities or raw API errors. Open a session only from a stored agent ID on the same host.
- Keep connection checks read-only. Offer a separate confirmation for a dedicated, archived private session on a capable host. Reject a stale confirmation or changed target. Never unarchive a group session or workspace, switch the binding, or replay a message.
- Verify compact and wide layouts in both languages, an unsupported host, expired confirmation, duplicate clicks, unavailable workspaces, and an upgrade and rollback from 0.1.1. Check a new direct message and group mention on an isolated bot before publishing.

## After 0.3.0

Prefer clearer delivery and approval diagnostics before adding retry actions. A delivery with an unknown outcome may already be visible in Feishu. Keep retries manual until duplicate prevention can be verified across restarts.

Project worktrees, proactive posts, workspace routing, approvals in chat and memory remain opt-in experiments. Use the checks below before promoting them.

## Adding another channel

Keep account verification separate from the destination agent. A channel adapter extracts a human direct message and identifies the service, bot account, tenant where applicable, chat and sender. The shared verifier checks a short-lived code. Only the local operator confirms the default Paseo session. Never merge identities by display name or by an ID from another service.

Each Feishu connection owns its credentials, conversation bindings, receipts and duplicate detection. Verify identical message IDs in two accounts, revoke one without disturbing the other and preserve the original state on upgrade.

## Acceptance checks

| Milestone | Acceptance check |
| --- | --- |
| Find work | A trusted sender can list permitted projects, search active workspaces and distinguish duplicate names. A group sees only eligible tasks started by that sender in the same chat. |
| Resume work | An explicit continuation with one match reaches the correct workspace. A choice survives a restart. Revoked access, an archived target, conflicting matches or a lost acknowledgment never redirect work to the default agent. |
| Private assistant | Reuse one dedicated agent after restart. Show only the owner’s permitted work, respect the configured routing mode and forward the request once. |
| Background tasks | Start a task while automatic routing is off. Confirm that a new DM reaches the assistant and a threaded reply reaches the original workspace. Verify one-time selection and status across reloads. |
| Verify in Feishu | Exercise private and group replies, cancellation, concurrent topics, restarts and permission changes on an isolated app. Confirm message history, reaction and card behavior on both desktop and mobile. |
| Improve routing | Test private project aliases, renamed workspaces and ambiguous requests with the configured model. Measure wrong-project choices and unnecessary clarification requests in automatic mode. |
| Manage memory | Verify named notes, search, pagination and deletion in Feishu. Add retention controls. Keep delivery deduplication independent of content retention. Do not reuse private summaries in groups. |
| Promote advanced routing | Verify the workspace allowlist on a test group, monitor idle subscriptions and turn failures during extended use, then test Git installation and rollback on another host. |

Paseo owns workspace identity and lifecycle. A route grants access to metadata and execution separately from any human approval required by the agent. Never derive identity from a path or a display name. Keep session routing local to the host, app, route and sender. Use a dedicated private agent for an existing workspace and reuse a group agent only through its original verified task binding.
