# Paseo IM Bridge

[English](./README.md) · **简体中文**

在飞书里给 [Paseo](https://paseo.sh) 的 Agent 发消息。插件把答复发回原对话，长任务会显示进度。

## 首次连接

源码预览版支持飞书。准备好运行中的本机 Paseo 0.22.4+、Node.js 22.13+ 和一个**新建的专用机器人**。普通收发无需安装 Skill、单独配置 MCP 或提供公网地址。

1. 在 Paseo 新建一个权限合适的专用会话。它将接收你的私聊，审批仍在 Paseo 中处理。
2. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，启用机器人，仅对自己开放。申请[私聊所需权限](./docs/feishu.zh-CN.md#第一次使用)。不要复用已接入其他服务的机器人。
3. 在运行 Paseo 的主机上执行以下命令。

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
npm run setup
```

按编号选择默认会话，输入 App ID 和 App Secret。保持终端开启，在飞书后台选择长连接，订阅 `im.message.receive_v1` 并发布应用。**私聊**机器人发送终端里的验证码，回到终端输入 `yes` 确认。验证码仅用于验证身份，机器人不会回复这条消息。等待审批超过五分钟时，获批后重新运行向导。

配置保存后，在同一目录安装插件。请保留该目录。

```sh
paseo plugin install "$PWD"
```

打开 Paseo 插件设置中的「消息渠道」，看到「已连接」后，私聊机器人发送「请回复连接成功」。检查飞书和选中的 Paseo 会话是否出现同一条答复。

## 可以连接多个 Agent 吗？

可以。向导先连接一个私聊和一个默认会话。需要分开处理多个项目时，可按工作区使用不同的 Agent，或让群聊的每个话题使用独立 Agent。默认关闭群发、自动路由和跨项目访问。

已有配置、Lark、自定义端口或需要密码的主机请使用[手动配置与进阶功能](./docs/feishu.zh-CN.md)。消息会交给所选 Agent 和模型服务商，本地数据库会保留消息。请阅读[权限与数据说明](./SECURITY.md)。

[MIT 许可证](./LICENSE)
