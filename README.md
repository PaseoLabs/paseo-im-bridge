# Paseo IM Bridge

**English** · [简体中文](./README.zh-CN.md)

Message a [Paseo](https://paseo.sh) agent in Feishu. The bridge returns the answer to the same chat and shows progress for longer tasks.

## Install

This source preview uses a local Paseo 0.22.4+ host, Node.js 22.13+ and a **new, dedicated Feishu bot**. You do not need a skill, a separate MCP server or a public webhook. The setup prompts and status messages are in Chinese.

1. Create a dedicated session in Paseo. Choose its permissions carefully. You handle approval requests in Paseo.
2. Create an [internal Feishu app](https://open.feishu.cn/app), enable the bot, restrict access to yourself and request the [direct message permissions](./docs/feishu.md#1-create-the-app). Use a bot with no other event consumer.
3. Run these commands on the Paseo host.

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
npm run setup
```

Select your default session by number and enter the App ID and App Secret. Keep the terminal open while enabling long connections, subscribing to `im.message.receive_v1` and publishing the app. Send the code in a **direct message** to your bot. Type `yes` in the terminal to save. The code verifies your identity and gets no chat reply. If approval takes over five minutes, repeat setup after approval.

Once saved, install from the same directory. Keep the checkout in place.

```sh
paseo plugin install "$PWD"
```

In Paseo plugin settings, open **消息渠道** and check for **已连接**. Send “Please reply with connected” to the bot. Check that the same response appears in Feishu and the selected session.

## Can I use multiple agents?

Yes. Setup starts with one private chat and a default session. You can later route work to separate workspace agents or use a separate agent for each group topic. Proactive posts, automatic routing and access to additional projects are off by default.

For existing installations, Lark, custom ports or password-protected hosts, see [manual setup and advanced features](./docs/feishu.md). The selected agent and model provider may receive your messages. The local database retains them. Read [Access and data](./SECURITY.md) before connecting other users.

[MIT license](./LICENSE)
