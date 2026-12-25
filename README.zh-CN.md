# Paseo IM Bridge

[English](./README.md) · **简体中文**

将 [Paseo](https://paseo.sh) 的 Agent 和工作区接入团队使用的即时通讯平台。在同一段对话里发起任务、查看进度、接收结果。

- **私聊** — 向指定的 Agent 提问或发送截图。
- **私聊主助手** — 记住偏好，汇总最近的工作，推荐合适的工作区。
- **群话题** — @ 机器人发起任务，在原话题里直接追问。
- **实时进度** — 长任务显示进度卡，完成后在原卡展示答案。
- **项目协作** — 通过 GitHub PR 链接创建工作区，在聊天中接收交付文件。

## 安装

需要 Paseo 0.22.4+ 和 Node.js 22.13+。在运行 Paseo 的主机上执行以下命令。

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
paseo plugin install "$PWD"
```

## 支持的渠道

| 渠道 | 接入指南 |
| --- | --- |
| 飞书 | [连接机器人](./docs/feishu.zh-CN.md) |

## 许可证

[MIT](./LICENSE)
