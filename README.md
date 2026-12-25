# Paseo IM Bridge

**English** · [简体中文](./README.zh-CN.md)

Connect [Paseo](https://paseo.sh) agents and workspaces to your team’s messaging platforms. Start tasks, follow their progress, and get results in the same conversation.

- **Direct messages** — Ask an agent a question or send a screenshot.
- **Private assistant** — Remember preferences, summarize recent work and suggest a workspace.
- **Group threads** — Start a task with a mention and follow up in the same thread.
- **Live progress** — Track longer tasks and see the final answer on the same card.
- **Project work** — Open a workspace from a GitHub pull request and receive files in chat.

## Install

Requires Paseo 0.22.4+ and Node.js 22.13+. Run on the Paseo host.

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
paseo plugin install "$PWD"
```

## Supported channels

| Channel | Setup |
| --- | --- |
| Feishu | [Connect your bot](./docs/feishu.md) |

## License

[MIT](./LICENSE)
