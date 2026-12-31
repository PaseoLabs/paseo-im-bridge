# Paseo IM Bridge

[English](./README.md) · **简体中文**

在飞书里私聊 [Paseo](https://paseo.sh) 的 Agent，或把机器人拉进群，@ 它提问。答复会回到原对话。

## 首次连接

源码预览版支持飞书。准备好运行中的本机 Paseo 0.22.4+、Node.js 22.13+ 和一个**新建的专用机器人**。普通收发无需安装 Skill、单独配置 MCP 或提供公网地址。

1. 私聊请准备一个专用会话。群聊请准备一个内容适合分享的已有工作区，并确保 Codex 可用。
2. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，启用机器人，仅对自己开放。申请[所需权限](./docs/feishu.zh-CN.md#第一次使用)。群聊还需 `im:message.group_at_msg:readonly`。不要复用已接入其他服务的机器人。
3. 在运行 Paseo 的主机上执行以下命令。

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
npm run setup
```

按编号选择私聊会话（仅群聊选 `0`）。群聊选择 `1` 直接使用、`2` 逐群确认，或按回车跳过。选好工作区后输入 App ID 和 App Secret。保持终端开启，在飞书后台选择长连接，订阅 `im.message.receive_v1` 并发布应用。**私聊**机器人发送终端里的验证码，回到终端输入 `yes` 确认。仅群聊也要通过一次私聊验证身份。机器人不会回复验证码，无需在各群重复验证。等待审批超过五分钟时，获批后重新运行向导。

配置保存后，在同一目录安装插件。请保留该目录。

```sh
paseo plugin install "$PWD"
```

打开 Paseo 插件设置中的「消息渠道」，看到「已连接」后，私聊机器人，或将它加入群聊并发一条新消息「@机器人 请回复连接成功」。请用飞书的提及功能选择机器人。

## 群聊怎么用？

选择「直接使用」后，你在新群首次 @ 机器人即可得到答复。默认只有你能发起请求，**答复全群可见**。每个话题使用独立的 Codex 只读会话，共用已有工作区。敏感工作区请选「逐群确认」，在「消息渠道」中确认目标群后重新提问。该页面也可以停用或恢复群聊。

已连接单人私聊的机器人可运行 `npm run setup:groups`，然后运行 `paseo plugin reload im-bridge`。已有的手工群配置优先。[成员权限和例外设置](./docs/feishu.zh-CN.md#群聊自动接入)

已有配置、Lark、自定义端口或需要密码的主机请使用[手动配置与进阶功能](./docs/feishu.zh-CN.md)。消息会交给所选 Agent 和模型服务商，本地数据库会保留消息。请阅读[权限与数据说明](./SECURITY.md)。

[MIT 许可证](./LICENSE)
