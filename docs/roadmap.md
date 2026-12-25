# Feishu roadmap

Keep Feishu as the only channel until a user can find, resume and manage work reliably from chat. Each milestone has an acceptance check. Shipping source and verifying a live bot are separate steps.

| Milestone | Acceptance check |
| --- | --- |
| Find work | A trusted sender can list permitted projects, search active workspaces and distinguish duplicate names. A group sees only eligible tasks started by that sender in the same chat. |
| Resume work | An explicit continuation with one match reaches the correct workspace. A choice survives a restart. Revoked access, an archived target, conflicting matches or a lost acknowledgment never redirect work to the default agent. |
| Private assistant | Reuse one dedicated agent after restart. Show only the owner’s permitted work, confirm suggested destinations and forward the original request once. |
| Verify in Feishu | Exercise private and group replies, cancellation, concurrent topics, restarts and permission changes on an isolated app. Confirm message history, reaction and card behavior on both desktop and mobile. |
| Improve routing | Evaluate suggested workspaces against labeled ambiguous requests. Add editable project aliases and measure wrong-project choices before considering automatic selection. |
| Manage memory | Verify preference and summary edits in Feishu. Add pagination and retention controls. Keep delivery deduplication independent of content retention. Do not reuse private summaries in groups. |
| Prepare for public release | Restrict proactive sends by workspace, isolate observation faults, release idle subscriptions, and verify Git install, upgrade and rollback on a clean host. |

Paseo owns workspace identity and lifecycle. A route grants access to metadata and execution separately from any human approval required by the agent. Never derive identity from a path or a display name. Keep session routing local to the host, app, route and sender. Use a dedicated private agent for an existing workspace and reuse a group agent only through its original verified task binding.
