<img src="./assets/icon.png" width="80" alt="IM Bridge" />

# Paseo IM Bridge

[English](./README.md) · **简体中文**

在飞书里私聊 [Paseo](https://paseo.sh) 的 Agent，或把机器人拉进群，@ 它提问。答复会回到原对话。

每份 IM Bridge 配置连接一个专用飞书应用。同一个机器人可以同时处理私聊和多个群的提问。普通收发无需安装 Skill、单独配置 MCP 或提供公网地址。插件设置页跟随 Paseo 客户端语言显示中文或英文，终端向导按系统语言显示中文或英文，新连接的[任务状态消息](./docs/feishu.zh-CN.md#任务状态语言)使用首次设置时的向导语言，已有机器人默认继续使用中文。

## 首次连接

准备好 Paseo 0.22.4+ 和 Node.js 22.13+。页面向导适用于本机免密连接。使用 Lark、主机密码或复杂路由时，请参考[手动配置](./docs/feishu.zh-CN.md#手动安装和升级)。

1. 阅读[权限与数据说明](./SECURITY.md)。插件以主机账户的权限运行。在目标主机的「设置 → 插件」中打开「启用插件」总开关。
2. 在目标主机上从[插件市场](https://paseo.sh/plugins/paseolabs/im-bridge)安装 IM Bridge。开发者也可选择[源码安装](./docs/feishu.zh-CN.md#手动安装和升级)。

```sh
paseo plugin add paseolabs/im-bridge
```

3. 在 Paseo 打开「插件 → IM Bridge → 设置」，确认信任该插件后点击「连接飞书」。共享设备或不可信的连接请改用[主机终端向导](./docs/feishu.zh-CN.md#终端向导)。
4. 在[飞书开放平台](https://open.feishu.cn/app)创建专用企业自建应用，启用机器人，先仅对自己开放，申请[所需权限](./docs/feishu.zh-CN.md#第一次使用)。在向导中输入 App ID 和 App Secret，点击「建立长连接」。不要复用已接入其他服务的机器人。
5. 保持设置页打开，或点击「稍后继续」并在 30 分钟内回到当前客户端。重启客户端或主机会丢失草稿。在飞书后台启用长连接，订阅 `im.message.receive_v1` 并发布应用。等审批通过后再生成验证码。5 分钟内**私聊**机器人发送验证码。仅使用群聊也要验证一次。机器人不会回复验证码。
6. 选择专用私聊会话、共享工作区，或同时启用两者。核对权限，确认验证码由自己发送后保存。看到「已连接」后，点右上角的「连接自检」核对权限和所选会话或工作区。自检不会发送消息。请在飞书发一条新消息，确认能收到答复。

<img src="./docs/images/connections-zh.png" width="360" alt="连接设置示例，使用模拟数据" />

## 群聊怎么用？

在「编辑连接」中启用群聊，选择一个内容适合分享的已有工作区，并确保主机上的 Codex 可用。把机器人拉进群，用飞书的提及功能 @ 它。默认逐群确认，允许接入后请重新提问。关闭「新群需确认」后，你在新群首次 @ 机器人即可提问。

默认只有你可以提问，**答复全群可见**。每个话题使用独立的 Codex 只读会话，共用该工作区。更换工作区、接入策略或重新启用群聊后，已有群需要重新确认。你可以在设置页停用或恢复单个群。[手工群配置](./docs/feishu.zh-CN.md#群聊自动接入)优先。

## 使用哪个模型？

私聊沿用所选会话的模型和推理级别。要更换模型或调整推理级别，请在 Paseo 中打开该会话修改。

通过向导接入的群聊每个新话题使用 Codex。插件不指定模型或推理级别。Paseo 优先使用该工作区的 Codex 模型列表中标记为默认的模型，未标记时选择第一项。同一话题的后续消息沿用原会话。

## 查找会话

在「插件 → IM Bridge → 设置」中，展开某个私聊或群聊的「近期收发」，可以查看最近 10 条记录。有关联会话时，点「打开会话」即可回到 Paseo。列表显示本地时间、收发方向和状态，隐藏消息正文和发送人。点「刷新」获取最新记录。

私聊没有回复时，先点「连接自检」。如果绑定的会话已归档，请核对会话名称和短 ID，点「取消归档…」并[确认恢复会话](./docs/images/restore-zh.png)。已授权的私聊用户将能重新使用该会话。插件会再次自检，不会重发旧消息。如果没有恢复按钮，请在 Paseo 中手动取消归档。最后在飞书发一条新消息验证回复。

## 编辑连接

向导创建的简单配置可在页面编辑。旧版目录和高级配置仍由主机文件管理。更换私聊会话前请等任务结束，新会话会获得独立的对话绑定。首次编辑会将原配置备份到 `config.json.before-edit`。

## 升级与卸载

先等待任务和投递完成。用 `paseo plugin ls im-bridge` 确认安装来源，执行 `paseo plugin disable im-bridge` 停用插件，再一起备份配置、凭据和状态目录。

**市场安装**。运行 `paseo plugin update im-bridge` 更新到市场已审核的版本。执行 `paseo plugin enable im-bridge` 后检查连接。GitHub 新版本通过市场审核后才能用此方式更新。

**目录安装**。确认源码目录没有未提交的修改，依次执行 `git fetch origin`、`git switch main` 和 `git merge --ff-only origin/main`。这也适用于从 Beta 或 RC 分支切换到主分支。核对变更后执行 `npm ci --ignore-scripts`，再执行 `paseo plugin enable im-bridge`。恢复使用前检查连接。如有问题，请参考[回退说明](./SECURITY.md#disconnect-or-roll-back)。

卸载时先停用插件，再执行 `paseo plugin remove im-bridge` 并在飞书撤销机器人权限。Paseo 会删除市场安装的插件文件。自行检出的源码和外部配置仍会保留。妥善保护 `~/.config/paseo-im-bridge/` 或旧版 `~/.config/paseo-feishu-bridge/`。删除数据库会同时清除消息历史和去重记录。

[进阶功能与实验范围](./docs/roadmap.md) · [问题反馈](https://github.com/PaseoLabs/paseo-im-bridge/issues/new?template=bug_report.md) · [贡献指南](./CONTRIBUTING.md) · [MIT 许可证](./LICENSE) · [更新记录](./CHANGELOG.md)
