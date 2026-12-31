# Paseo IM Bridge

Talk to a Paseo agent in a private chat or start work in a group topic. Follow-ups in an authorized topic can continue without mentioning the bot again. Group tasks can open a worktree for a configured project or GitHub pull request.

The plugin connects messaging platforms to Paseo agents and workspaces. It runs on the Paseo host and receives events over a long-lived connection. A short request gets a direct reply. For longer private requests and group tasks, the bot updates a progress card with the answer. Step titles and tool activity are hidden by default. The settings page offers English and Chinese. Bot status messages use Chinese.

## Setup

The first available channel is Feishu. Set `feishu.domain` to `feishu` (default) for the Feishu service or `lark` for the Lark service.

Use Paseo 0.22.4 or later, Node.js 22.13 or later and the default plugin ID `im-bridge`. Open the plugin settings, choose English and select Connect Feishu. Choose a dedicated private session or a workspace for read-only Codex group topics. Ordinary replies return automatically. No skill is required. Configure the bot credentials, tenant, chat, allowed senders and Paseo host on the daemon machine. See the [setup guide](./docs/feishu.md) for permissions and route examples. The optional GitHub title lookup uses the host's `gh` account. Sending task files requires Python 3.8 or later at `/usr/bin/python3`.

## Access and storage

- Incoming messages and attachments reach the selected agent and may be sent to its model provider. Replies and enabled progress details are visible to members of the destination chat.
- Senders can request work with the agent's existing permissions. Only connect trusted users and workspaces. With the starter configuration, approvals stay in Paseo.
- Group posts initiated from Paseo are off by default. Set `proactiveWorkspaceIds` for each trusted group. Existing thread replies require a matching agent. The optional external CLI uses separate sender credentials.
- The local SQLite database retains message text, delivery records and conversation mappings without automatic expiry. Deleting it also removes duplicate protection. The optional local HTTP interface is off by default.
