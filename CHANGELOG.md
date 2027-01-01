# Changes

## 0.3.0 (candidate)

- Connect multiple Feishu bots to one Paseo host. Choose a workspace, Codex or OMP profile and allowed members separately for each group. Individual DMs stay separate when group settings change.
- Mention the bot to chat with your group. Start a separate topic with `/task` and reply there to continue. Ordinary private messages still reach your usual agent.
- Use `/help`, `/status` and `/tasks` without interrupting the agent. In DMs, `/result` retrieves confirmed replies. Only confirmed delivery of every part counts as replied.
- Send follow-ups directly during a task. The agent reads them in order at checkpoints, including changes phrased as questions. Both `/stop` and `／stop` request a stop. Handle permission requests in Paseo.
- Open private and group sessions by name in **Connections**. Expand **Tasks and activity** for history and task cleanup. Dedicated owner DMs support `/task` in the current workspace by default. Remove `workspaceRouting` from existing routes before upgrading. **Check connection** can restore a linked private session after confirmation on supported hosts.
- Use the settings wizard and native Paseo tools. Removed the standalone dashboard, terminal setup wizard, external send API, MCP adapter, workspace picker, assistant routing, background commands, Bridge memory, review queries and in-chat tool approvals.

**Upgrade from 0.1.1** requires an [offline export](docs/feishu.md#upgrading-an-existing-connection) before enabling the new version. Automatically connected groups require fresh approval before sharing a conversation. Subscribe to `card.action.trigger` and grant `im:message:update` to use card controls. Text commands work without callbacks.

## 0.1.1

- Choose **Check connection** in settings to diagnose host connectivity, Feishu permissions, bot identity and linked destinations without sending a message.
- Install and update from the Paseo registry. The listing includes an IM Bridge icon, English and Simplified Chinese overviews, and screenshots for both languages.
- During verification the wizard retries interrupted status checks twice, then offers a manual retry. It keeps the active setup session without resending credentials.
- New connections use the setup wizard’s language for task progress, retry notices and permission reminders. Existing installations keep Chinese by default. To switch languages, see [task status language](docs/feishu.md#task-status-language). No configuration or database migration is required.

## 0.1.0

Connect a dedicated Feishu bot to Paseo. Each configuration supports one Feishu app and multiple groups. Install from [source](README.md#install). No separate skill, MCP server or public webhook is required.

- Verify your Feishu account by private message. Choose a private session, a shared workspace for groups, or both.
- Invite the bot to a group and mention it in a new message. By default, only the owner can ask and each new group requires approval. Ask again after approval. Each topic gets its own read-only Codex session.
- Review access and delivery issues in Paseo. The connection page groups the private session and its task counts together and shows each group’s approval status.
- Settings follow the app language. The terminal wizard supports English and Chinese. Bot status messages are in Chinese.

### Upgrading from beta.2 or RC1

No database or configuration migration is required. Existing file-managed routes retain their permissions. Follow the [upgrade](README.md#upgrade-or-uninstall) and [rollback](SECURITY.md#disconnect-or-roll-back) instructions before switching branches.

### Scope

A setup draft expires after 30 minutes of waiting for approval and does not survive a client or host restart. Advanced manual routing and Lark are outside the tested scope of this release.
