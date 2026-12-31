# Feishu roadmap

The first preview supports a trusted Feishu account, a dedicated private session and optional read-only group topics in an existing workspace. Verify first mentions, group approval, blocking and separate topics across restarts. Verify the first reply, a follow-up, a denied sender, a restart and a rollback. Project worktrees, proactive posts, workspace routing, approvals in chat and memory remain opt-in experiments. Use the remaining checks below before promoting them.

## Adding another channel

Keep account verification separate from the destination agent. A channel adapter extracts a human direct message and identifies the service, bot account, tenant where applicable, chat and sender. The shared verifier checks a short-lived code. Only the local operator confirms the default Paseo session. Never merge identities by display name or by an ID from another service.

The current configuration and delivery ledger serve one Feishu application. Before enabling multiple accounts, isolate credentials, conversation bindings, receipts and duplicate detection per channel and account. Preserve existing Feishu state on upgrade. Test identical message IDs in two accounts and revoke one without disturbing the other.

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
| Prepare for public release | Verify the workspace allowlist on a test group, monitor idle subscriptions and turn failures during extended use, then test Git installation and rollback on another host. |

Paseo owns workspace identity and lifecycle. A route grants access to metadata and execution separately from any human approval required by the agent. Never derive identity from a path or a display name. Keep session routing local to the host, app, route and sender. Use a dedicated private agent for an existing workspace and reuse a group agent only through its original verified task binding.
