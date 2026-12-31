# Changes

## 0.2.0 (unreleased)

- Find a linked session from recent incoming or outgoing activity in each chat. The last ten events omit message content and sender details.
- Identify archived sessions with **Check connection**. On supported hosts, confirm before unarchiving a linked private session and checking again. Group sessions remain manual.
- Upgrade and rollback require no database or configuration changes.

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
