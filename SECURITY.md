# Access and data

Use a dedicated bot and a dedicated Paseo session. Anyone you authorize can request work with that session’s permissions. Check the session’s workspace, tools and provider before connecting it. Group replies are visible to the group. Keep private and group agents separate. Use separate OS accounts or containers when participants do not trust each other.

A dedicated single-owner DM receives the linked agent’s final answer to the Feishu turn, even when someone adds input in Paseo or another agent reports back. The answer may reflect those inputs. Keep unrelated private work in another session.

A single-owner DM can start a separate task in its linked workspace. The sender cannot choose another project. Codex tasks request read-only access and OMP tasks use Ask mode.

With approval enabled, a mention requests access. Verify the chat ID, workspace, profile and members before approving. Without approval, authorized users can introduce the bot in groups they can invite it to. Replies are visible to all participants, even when a single user may ask questions. Choose a workspace safe to share with the whole group. Changes to bot defaults do not revoke existing group access. Edit or disable the affected group directly. Ordinary mentions share one conversation per group. Tell members that other authorized members can refer to earlier questions. Use a separate task for work that needs fresh context. Only the initiator can direct an explicit `/task` topic, but the group sees the replies. Sessions in one workspace share files. Codex receives a read-only sandbox setting. OMP runs in Ask mode. Neither setting isolates users from readable files or external tools. Only share a workspace and profile suitable for every authorized member. Review the provider’s tools and host integrations separately before sharing access.

Use the setup page only on a trusted device over a protected connection to a trusted host. The App Secret travels to the daemon during setup. The plugin keeps it in memory during verification, writes it to the host credential file on confirmation and never returns it to the settings page. To keep credential entry on the host, [configure the connection manually](./docs/feishu.md#2-configure-the-host-manually).

The setup code grants access to the person who sends it once you confirm. Keep it private. Close setup if it appears in another chat. Use one event consumer per app. During setup, messages other than the verification code are discarded.

Settings can show bot names, recent event times, states, linked session titles and IDs. Connection checks read session titles for archived targets. Host administrators can explicitly unarchive a fixed private session on supported hosts. Confirm the intended session before restoring access. To revoke access, disable the bridge or remove the binding. Archiving an agent leaves its binding in place. Only the host settings action can archive a selection of completed `/task` agents through the bridge. The preview expires after five minutes. Feishu users receive no archive permission.

The plugin runs with the daemon account’s access. Keep the configuration directory private, with mode 600 for the configuration and credential files. Chat text and attachments can reach your model provider. SQLite retains messages, chat bindings and delivery records without automatic expiry. Deleting the database removes duplicate protection. Protect backups as you would the original files.

## Disconnect or roll back

Disable an individual connection in settings to stop its plugin runtime. Removing a disabled wizard connection deletes the active configuration and credential file. Local history, backup copies, Paseo agents and the Feishu application remain. Revoke credentials in Feishu separately. Older versions and standalone tools ignore the plugin's disabled markers. Before downgrading, restore the pre-upgrade configuration and check which app will start. Never restore an old delivery database over a live one without reconciling pending sends.

1. Stop new requests and check for unfinished work, queued deliveries and uncertain receipts. Disable the plugin with `paseo plugin disable im-bridge`. Check running tasks separately in Paseo.
2. Back up the configuration, credentials and state directory together while stopped. Keep the previous source revision. To revoke access, remove the route or sender and review the linked agent before enabling the plugin again. Rotate exposed credentials at the provider.
3. Restore the previous compatible code and dependencies. Keep the current delivery ledger. Never replay a stale snapshot after receiving new messages. If the old version cannot read current state, leave it disabled pending reconciliation.
4. Enable one instance and verify the host, bot, recipients and pending deliveries before resuming work.

## Reporting

Use GitHub’s private vulnerability reporting option if available, or contact a maintainer privately. Include the affected revision, impact and a minimal reproduction using synthetic data. Keep credentials, private identifiers, message bodies, databases and raw logs out of public issues.
