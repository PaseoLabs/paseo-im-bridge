# Feishu roadmap

Keep Feishu as the only channel until a user can find, resume and manage work reliably from chat. Each milestone has an acceptance check. Shipping source and verifying a live bot are separate steps.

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
