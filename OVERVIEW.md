# IM Bridge

Message a dedicated Paseo session in Feishu or mention the bot in a group. Connect multiple bots to one host and choose a workspace and Codex or OMP profile for each. Each user has a private session. New groups share context within each group. Use `/task` for a separate topic. Sessions in a workspace share files. By default, only you can ask. Everyone in the group sees the answers.

The plugin runs on the Paseo host and receives events over a long connection. Replies return to the original chat. By default, progress cards show steps and tool categories in private chats and hide them in groups. Settings follow the Paseo app language. For new connections, task status messages use the language of the setup wizard. Existing bots keep Chinese.

Expand **Recent activity** to find a linked session without displaying message content. **Check connection** identifies archived sessions. On supported hosts, you can confirm to unarchive a linked private session.

## Setup

Use Paseo 0.22.4 or later, Node.js 22.13 or later and the default plugin ID `im-bridge`. Open the plugin settings and choose **Connect Feishu**. Follow the [setup guide](https://github.com/PaseoLabs/paseo-im-bridge/blob/main/README.md#install) to grant permissions and verify your account. Select a private session, a group workspace or both. Ordinary replies require no separate skill.

For Lark, custom hosts or advanced routing, see the [manual guide](https://github.com/PaseoLabs/paseo-im-bridge/blob/main/docs/feishu.md#2-configure-the-host-manually). The optional GitHub title lookup uses the host's `gh` account. Sending task files requires Python 3.8 or later at `/usr/bin/python3`.

## Access and storage

- Incoming messages and attachments reach the selected agent and may be sent to its model provider. Replies and enabled progress details are visible to members of the destination chat.
- Senders can request work with the agent's existing permissions. Only connect trusted users and workspaces. With the starter configuration, approvals stay in Paseo.
- Group posts initiated from Paseo are off by default. Set `proactiveWorkspaceIds` for each trusted group. Existing thread replies require a matching agent. The optional external CLI uses separate sender credentials.
- The local SQLite database retains message text, delivery records and conversation mappings without automatic expiry. Deleting it also removes duplicate protection. The optional local HTTP interface is off by default.
