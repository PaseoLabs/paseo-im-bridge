# Paseo IM Bridge

**English** · [简体中文](./README.zh-CN.md)

Message a [Paseo](https://paseo.sh) agent in Feishu or add the bot to a group and mention it. Replies stay in the original chat.

## Install

This source preview uses a local Paseo 0.22.4+ host, Node.js 22.13+ and a **new, dedicated Feishu bot**. You do not need a skill, a separate MCP server or a public webhook. The setup prompts and status messages are in Chinese.

1. For private messages, prepare a dedicated Paseo session. For groups, choose an existing workspace suitable for sharing and set up Codex.
2. Create an [internal Feishu app](https://open.feishu.cn/app), enable the bot, restrict access to yourself and request the [direct message permissions](./docs/feishu.md#1-create-the-app). For groups also request `im:message.group_at_msg:readonly`. Use a bot with no other event consumer.
3. Run these commands on the Paseo host.

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
npm run setup
```

Select a private session by number, or enter `0` for groups only. Choose `1` for automatic group access, `2` for approval per group or Enter to skip groups. Select an existing workspace if prompted. Enter the App ID and App Secret. Keep the terminal open while enabling long connections, subscribing to `im.message.receive_v1` and publishing the app. Send the one-time code in a **direct message** to your bot, even for a group-only setup. Type `yes` in the terminal to save. The code verifies your identity and gets no chat reply. If approval takes over five minutes, repeat setup after approval.

Once saved, install from the same directory. Keep the checkout in place.

```sh
paseo plugin install "$PWD"
```

In Paseo plugin settings, open **消息渠道** and check for **已连接**. Send a private message or invite your bot to a group and mention it in a new message.

## Use the bot in groups

Automatic access handles your first mention in each group. Only you can ask by default, but **everyone in the group sees replies**. Each topic gets a separate read-only Codex session in the same workspace. For sensitive workspaces choose approval per group. Approve the group under **消息渠道** and ask again. You can also disable and restore groups there.

For an existing single-owner bot, run `npm run setup:groups` followed by `paseo plugin reload im-bridge`. Existing manual routes take precedence. See [group settings](./docs/feishu.md#automatic-group-access).

For existing installations, Lark, custom ports or password-protected hosts, see [manual setup and advanced features](./docs/feishu.md). The selected agent and model provider may receive your messages. The local database retains them. Read [Access and data](./SECURITY.md) before connecting other users.

[MIT license](./LICENSE)
