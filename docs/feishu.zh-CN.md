# 飞书接入指南

[返回首页](../README.zh-CN.md) · [English](./feishu.md)

使用企业自建应用接入飞书。插件通过长连接接收消息，无需公网回调。无法在飞书核实的操作仍需在 Paseo 中确认。

在 `config.json` 中按自建应用所在的服务域设置 `feishu.domain`。飞书用 `feishu`（默认），Lark 用 `lark`。

同一主机可以接入多个飞书应用。按[添加第二个机器人](../README.zh-CN.md#添加第二个机器人)逐个验证，再选择工作区与角色。不同应用下的同一位成员需要分别核对 Open ID。

首个应用保留原文件。后续每个应用使用原配置旁边的 `config.json.connections/<id>/` 目录，独立保存 `config.json`、`bridge.env` 和 `state/`。终端向导和兼容接口仍使用原配置。私聊和群聊分别设置进度详情，同一主机的连接共用这两项设置。

## 第一次使用

使用[首页向导](../README.zh-CN.md#首次连接)时按需准备以下权限。向导自动识别租户、私聊和发送人，仅自己使用时无需查询 Open ID 或手填 JSON。

| 用途 | 权限 |
| --- | --- |
| 接收私聊和一次性身份验证 | `im:message.p2p_msg:readonly` |
| 发送答复 | `im:message:send_as_bot` |
| 核对引用、读取消息资源 | `im:message:readonly` |
| 群内提及（使用群聊时） | `im:message.group_at_msg:readonly` |
| 更新私聊和项目任务的进度卡 | `im:message:update` |
| 表情回执（可选） | `im:message.reactions:write_only` |

向导使用本机免密连接，支持默认端口或主机配置的 IPv4 回环端口。它会在新目录 `~/.config/paseo-im-bridge/` 创建配置和凭据文件。已有单人私聊时可用[群聊向导](#群聊自动接入)。收不到验证码时，请核对应用发布状态、可用范围、事件订阅和权限。验证码不触发 Agent，安装完成后再发普通消息验证答复。

验证期间主机断线时，请保持向导打开。自动重试两次后，可以点「重试」检查原会话。如果会话已过期，请重新输入 App Secret 建立连接。已发布的飞书应用在设置未变时无需重新发布。

**授权与数据。** 飞书消息会交给你选择的 Agent，内容和附件可能随请求发送给模型提供商。Agent 可使用其在主机上的实际权限。消息正文和会话映射会保存在本地 SQLite，当前没有自动过期。新安装默认在私聊显示进度详情，在群聊隐藏详情。开启群聊进度详情后，全群可见阶段说明、步骤标题和工具分类。

**升级提醒。** 新版默认关闭从 Paseo 主动发起群话题的能力，已有 `reviewers` 路由也适用。如需保留，请在升级时[按群授权工作区](#从-paseo-主动发起群话题)。原话题内的回复和附件仍按 Agent 归属校验。

## 终端向导

在已安装开发依赖的源码目录执行 `npm run setup`。保持终端开启，等应用发布获批后按回车生成验证码。5 分钟内私聊机器人发送验证码，确认由本人发送后输入 `yes`。按提示安装插件，已安装则执行 `paseo plugin reload im-bridge`。不要同时启动页面和终端向导。

## 群聊自动接入

首次安装按[首页步骤](../README.zh-CN.md#首次连接)选择工作区。已有向导配置可在「编辑连接」中启用群聊。也可在本机插件源码目录为符合条件的单人私聊执行以下命令。向导只向配置文件增加 `groupDefaults`，在旁边保留 `config.json.before-groups`。它不会启动第二条飞书连接。

```sh
npm run setup:groups
paseo plugin reload im-bridge
```

- **直接使用**。将机器人加入群聊，授权成员在新消息中 @ 机器人并提问。首次提及会登记该群并处理这条问题。只有机器人被邀请、没有提问时，不创建记录或会话。
- **新群需确认**。适合敏感工作区。首次提及只登记待确认的群，在「连接」核对群后允许接入，再重新提问。群名读取不可用时显示群 ID 后八位，确认时可核对完整 ID。群名不作为授权依据。
- **对话模式**。新群默认开启，同一群的普通 @ 共用上下文，依次处理并直接在群里回复。已有群保留话题模式，每条新 @ 各开一个话题。在「连接」中按群切换。已有话题保留原会话，重新开启对话模式后继续原群聊会话。
- **独立任务**。在群聊主窗口新发 `@机器人 /task 检查 PR #123` 或 `@机器人 新任务：检查 PR #123`。只有发起人可以在该话题中继续提问、查询 `/status` 或用 `/stop` 请求停止。在群里 @ 机器人并发送 `/help` 或「帮助」查看用法。主窗口发送 `/tasks`、`/status`、「我的任务」或「当前状态」查看自己最近五项独立任务，标题和答复全群可见。状态以最近一次追问为准，所有分段收到飞书回执后才显示「已回复」。看到「答复投递待核对」时，先在 Paseo 核对，避免重复提交。普通群聊里的其他提问可以继续。话题内回复请再次 @ 机器人，需要免 @ 续聊时才开通 `im:message.group_msg`。
- **工作区**。会话共享原工作区文件。自动接入仅处理文字和可解析的富文本，默认不新建 worktree、不启用群内审批或主动发帖。
- **停用**。在「连接」停用后，新的提及不会自动恢复该群。已提交的任务请在 Paseo 核对。恢复后请发新消息开启会话。

手动配置时，在 `config.json` 顶层添加以下字段。工作区 ID 和绝对目录必须属于同一个可见的本机项目工作区。向导默认使用 `owner`，只有通过验证的账号可以提问。

```json
{
  "groupDefaults": {
    "ownerId": "ou_VERIFIED_OWNER",
    "workspaceId": "wks_SELECTED",
    "cwd": "/absolute/path/to/workspace",
    "access": "owner",
    "requireConfirmation": true
  }
}
```

如需增加可信成员，设置 `"access": "members"` 和 `"memberIds": ["ou_VERIFIED_MEMBER"]`。使用 `"access": "all"` 时仍由所有者首次提及，此后允许全群真人提问。所有模式下，群内其他人也能看到答复。修改工作区或授权范围后，已接入的群需要重新确认。已在 `routes` 中显式登记的群使用自己的规则。未配置 `groupDefaults` 的旧安装保持原样。

## 整理独立任务

主机已连接且支持消息队列和恢复会话时，打开「连接」，在对应的私聊或群聊下点「整理独立任务」。按话题编号和时间核对，必要时打开会话。勾选后点「归档所选」，在五分钟内确认。每次最多列出十项，刷新可继续整理。

只列出已回复且空闲的任务。执行中、排队中、待审批、投递未确认或还有未归档子代理的会话都会跳过。确认时会再次核对，请避免同时在 Paseo 启动这些会话。插件不会定时自动归档。

归档后，所有设备都会隐藏该会话，任务列表也会移除该话题。历史、文件和原有绑定保留。需要继续时，在 Paseo 恢复原会话，再到原话题重新提问。归档期间的提问不会自动重发。

## 任务状态语言

任务状态、权限提醒和重试通知使用首次连接时的向导语言。已有连接默认使用中文。在主机的私有 `bridge.env` 中设置 `IM_BRIDGE_BOT_LANGUAGE=en` 或 `IM_BRIDGE_BOT_LANGUAGE=zh`，再执行 `paseo plugin reload im-bridge` 即可切换。此设置不会翻译智能体答复、任务标题或实验性命令。

## 手动安装和升级

已按首页安装的用户可以跳过重复安装。在仓库目录执行 `npm run build` 即可使用下文的本机诊断命令。

从源码安装，使用默认插件 ID `im-bridge`。插件在主机上使用运行 Paseo 的账户权限，请先检查源码和依赖。使用 Paseo 0.22.4 或更高版本、Node.js 22.13 或更高版本。先检出仓库并安装依赖，执行插件安装命令前完成飞书和路由配置。保留该目录，Paseo 按路径加载源码。构建产物供本机 CLI 使用。

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
npm run build
npm run typecheck
npm run lint
# 在此处完成本地配置
node dist/cli.js doctor
paseo plugin install "$PWD"
paseo plugin ls im-bridge
paseo plugin logs im-bridge
```

在「IM Bridge → 设置 → 连接」右上角点「连接自检」。它会核对主机连接、飞书长连接、机器人身份和应用消息权限。有固定会话或群聊共享工作区时，也会核对目标是否可用。自检不验证事件和卡片回调订阅。「未确认」表示无法取得结果。「需处理」会附上修复提示，修改飞书权限后请重新发布应用，再次自检。

自检不会发送消息，也无法确认事件订阅和应用发布状态。若仍收不到答复，请确认已发布的应用已订阅 `im.message.receive_v1`，再用授权账号发一条新消息，或在新群话题中 @ 机器人。

在「连接」查看排队、待处理异常和对应会话。「私聊进度详情」和「群聊进度详情」可分别开关。升级时，两项都沿用之前手动保存的隐私选择。修改配置或更新源码后执行 `paseo plugin reload im-bridge`。已打开的 Agent 如未获得新工具，重新打开会话。

### 从旧版迁移

1. 确认没有正在投递或执行的任务。停用旧的 LaunchAgent 并取消登录自启，禁用旧插件 `feishu-bridge`。备份配置目录、SQLite 数据库及原版本代码。
2. 保留原配置目录 `~/.config/paseo-feishu-bridge`、路由 ID、状态路径、端口和主机身份。旧 `pluginTokenFile` 无需转移，插件不再读取它。使用外部 CLI、MCP 或控制台时先配置下文的兼容接口。
3. 按上面的命令安装并检查连接、话题及回执。确认后移除旧插件注册。回滚时先禁用新插件，再恢复旧代码、旧插件和启动项，禁止两个版本同时接收事件。

## 飞书应用配置

在 [飞书开发者后台](https://open.feishu.cn/app) 创建**企业自建应用**：

1. 开启机器人能力，把应用可用范围限制到参与者；发布并由企业管理员批准。
2. 事件订阅选择**长连接**，订阅 `im.message.receive_v1`。要使用[点选卡片](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions)，在「回调配置」中也选择长连接，订阅「卡片回传交互」`card.action.trigger`。
3. 按需开通以下权限。
   - `im:message:send_as_bot`：以应用机器人身份发送消息。
   - `im:message.group_at_msg:readonly`：接收人类 @ 机器人的群消息。
   - `im:message:readonly`：按已知消息 ID 核对回复目标、读取合并转发的文字、下载私聊消息中的图片；Bridge 不扫描聊天历史。
   - 群任务需要发送附件时，开通[上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create)权限 `im:resource:upload`（已有 `im:resource` 也可）。Bridge 主机需要 `/usr/bin/python3` 3.8+ 以读取和校验工作区附件。
   - 真人在已接入话题中免 @ 续聊需要应用身份权限 `im:message.group_msg`（获取群组中所有消息），发布应用版本后生效。
   - 需要其他机器人参与时，用 `im:message.group_at_msg.include_bot:readonly` 接收人类和机器人 @。接收机器人不带 @ 的回复还需要 `im:message.group_msg.include_bot:read`。普通路由配置 `botIds`，评审路由配置 `reviewers`。
   - [更新进度卡](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch)需要 `im:message:update`。查询群机器人可使用 `im:chat.members:read`。
   - 私聊和群任务的[表情回执](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create)需要 `im:message.reactions:write_only`。群任务可设置 `tasks.reactions` 为 `false` 关闭表情，进度卡仍然更新。
   - 需要单聊时另加 `im:message.p2p_msg:readonly`，并配置 `chatType: "p2p"`。
4. 如需群聊，把应用机器人加入目标群，例如 `项目开发群`，确认它有发言权限。
5. 手动配置时，使用同一应用的 API Explorer/管理入口，核对 receiving tenant key、目标 `chat_id`、允许发送人的 `open_id`、目标成员的 `open_id`。Open ID 随应用变化，不能从其他应用复制；重名不能作为身份依据。若查群成员需要额外目录权限，仅用于受控配置，不默认扩大运行权限。

群里新发任务时需要 @ 机器人。已接入的任务或评审话题中，获授权的真人可以直接回复。Bridge 根据根消息、父消息或已登记的话题 ID 定向投递；其他群消息会被忽略。机器人仅在下文所述的评审等待期内可以省略 @。群聊接收纯文本和由文字、Markdown、代码块、链接、@ 组成的富文本。多语言正文优先选中文，只读取一种语言。仅真人群任务支持图片和文件。遇到未知富文本节点时整条忽略，避免截取部分指令执行。机器人发出的卡片消息仅作输出，不把它自己的消息当输入。

私聊和群任务收到真人消息后，Bridge 在原消息上加 `OnIt`。普通排队和中途补充不另发文字。飞书确认所有答复分段已送达后换成 `DONE`，失败或结果不确定时换成 `ERROR`。停止指令的 `DONE` 表示停止请求已处理。表情不可用时继续处理消息。未启用审批卡或无法在卡片上处理的权限请求，以及投递异常，仍有文字提醒。

独立私聊和已授权工作区路由的专用私聊可在主窗口新发文字消息 `/task 检查 PR #123` 或 `新任务：检查 PR #123`。新 Agent 共享工作区文件，使用独立上下文，需要在指令中写清目标。Codex 请求只读权限，OMP 使用询问模式。在任务话题内继续提问或用 `/status`、`/result` 查询当前任务。普通私聊继续发给原 Agent。暂不支持嵌套创建任务。

修改新群确认方式或其他成员名单会保留你的独立私聊和任务。撤销你的访问权限、更换共享工作区或角色会解除原绑定。若无法识别旧话题，请在主窗口新发消息并补充上下文。

在仅限一位用户的私聊中，单独发送以下命令或中文短语。即使 Agent 正忙，Bridge 也能直接查询当前私聊的记录，不调用模型、不改变任务。

| 命令 | 中文短语 | 用途 |
| --- | --- | --- |
| `/help` | 帮助 | 查看当前私聊可用的操作 |
| `/status` | 当前状态 | 查看当前任务、已开放的进度和排队数量 |
| `/tasks` | 我的任务 | 每页五条，同一独立话题的追问合并展示。追问后显示最新请求号和固定话题号，归档时核对话题号 |
| `/queue` | 排队列表 | 按接收顺序查看排队和提交中的请求 |
| `/result` | 最近结果 | 查看最近结束的任务是否有已确认送达的答复 |

从 `/help` 开始，在同一张卡片上切换状态、任务和队列，刷新或翻页。状态卡能唯一确定执行中的任务时，才会显示「请求停止」。请在 60 秒内确认。任务变化或插件重载后，旧确认失效。Agent 会在下一次检查消息时处理停止请求。

按钮需要订阅 `card.action.trigger`，原地更新还需要 `im:message:update`。没开回调也可以直接输入命令。「最近结果」按钮和 `/result` 都会单独发送正文。

从 `/tasks` 复制请求号，用 `/result #1234abcd` 回看指定答复。长答复末尾会提示如何查看下一段。只要有一段投递未确认，就需要在 Paseo 核对。Bridge 不会从 Agent 历史记录猜测或补发答案。发送 `/stop` 可请求停止当前任务。

普通私聊和对话模式的群聊直接回复，独立任务使用话题。专用私聊 Agent 忙碌时可直接提问，或用 `/ask 17.6 兼容吗？` 或「追问：17.6 兼容吗？」明确区分问题和指令。Agent 检查新消息时可以先给简短回答，原任务继续执行。没赶上检查点的问题会在原任务成功结束后交给同一 Agent 单独回答。原任务结果不确定时请先在 Paseo 核对。修改要求和停止指令仍作用于原任务。

空闲时，同一人在同一话题首条消息后 1 秒内连续发的文字会合为一次请求，回复最后一条。附件、停止指令和执行中的补充消息单独处理。收到消息后先加表情，10 秒内答完就直接回复。请求满 10 秒仍在处理时，Bridge 在原消息下开一张进度卡。权限确认立即提醒，不等计时。追问有自己的卡，保留之前的答复。发卡前请求已结束或已被后续指令替代时，跳过这张卡。

私聊短答直接发文本，长答和带格式的答复发富文本。飞书确认全部分段送达后，原进度卡显示「已完成」和耗时。开启详情且有公开进展时，「执行过程」默认收起。群任务仍将答案写回进度卡，其余分段跟在同一话题下。投递结果不确定时不另发副本。机器人评审继续使用文本。

进度卡优先展示本轮 Agent 明确公开的阶段说明和任务步骤。专用私聊中，Agent 也可以在下一次工具调用前发一条以 `【飞书进度】` 开头的独立短说明。普通会话正文不会逐条转发。Agent 在本机 Paseo Progress 新建本轮任务后，用 `progress_ticker` 发送以 `【飞书进度】` 开头的单行说明（正文最多 180 字符）。例如 `【飞书进度】已定位失败原因，正在验证修复。` 公开的阶段说明会保留到答复投递，新的进度任务或未标记的状态更新会清除之前的阶段说明。普通状态栏文字不会转发。任务步骤最多列出六步，标题和状态对聊天成员可见。请勿在公开说明或步骤标题中写入敏感内容。

没有可展示的说明或步骤时，卡片列出本轮最近四组工具活动，只显示分类和次数。没有工具活动时只显示状态和耗时。将 `tasks.progress` 设为 `false` 可关闭群任务的阶段说明、步骤和活动同步。

## 本地配置与秘密

在 `~/.config/paseo-im-bridge/` 创建权限为 600 的 `config.json` 和 `bridge.env`。私聊参考[基础示例](../config.example.json)，群聊参考[进阶示例](./config.advanced.example.json)。复制需要的路由，替换所有示例身份。将 `FEISHU_APP_SECRET` 写入 `bridge.env`，按需添加 Paseo 密码。不要把凭据提交到仓库。指定其他配置时，在宿主环境设置 `PASEO_IM_BRIDGE_CONFIG`。默认目录没有配置时会使用旧目录。

- `userIds`：允许驱动会话的人员。不要默认允许全群。
- `botIds`：允许参与的其他机器人，默认空；同一路由最多连续接受两条机器人消息，授权人员发言后重置。
- `mentionUserIds`：允许主动 @ 的成员。MCP 只接受确认过的 Open ID，不按姓名自动猜测或搜索。
- `agent.kind=existing`：新消息的默认接收 Agent；对已发送消息的回复优先使用持久化的原发送 Agent 绑定，不必经过默认 Agent。
- 独立话题会话可改成 `{"kind":"per-thread","provider":"codex","cwd":"/absolute/authorized/workspace","modeId":"auto-review"}`。同一根消息稳定映射到同一个 Agent；`modeId` 仅用于首次创建，后续由 Paseo/用户管理，不构成持续准入条件或 OS 沙箱。
- 如 daemon 需要密码，在 `paseo` 中添加 `passwordEnv`，指向本地环境变量名。
- `senders`（仅外部 CLI / MCP）：该路由允许主动发信的 Agent 列表，每项为 `{"agentId":"已核实的完整 Agent ID","tokenEnv":"独立凭据的环境变量名"}`。一个路由可配置多个 Agent；每个 Agent/路由组合使用独立 token，不能复用环境变量或 token 值。名称与 workspace 由 Bridge 从已验证 serverId 的 Paseo 查询，不接受调用者自报。

所有有权发指令的人/机器人必须被信任到该 Agent 的实际权限级别。Prompt 中的外部数据标识只是防御措施，不是隔离边界；共享 Agent 也不是跨群/跨租户数据隔离。对不可信参与者，应使用独立低权限 OS 用户/容器和独立工作目录。

用 `node dist/cli.js doctor --config "$HOME/.config/paseo-im-bridge/config.json"` 检查本机凭据加载和 Paseo 身份。飞书连接状态以插件设置为准。

## 查找工作区和继续任务

此功能默认关闭。仅在可信的单人私聊或已配置任务的群聊中启用。修改配置后重载插件。

**私聊** — 在 `personal` 路由内添加下列字段。保留一个 `userIds` 成员，使用 `agent.kind: "existing"`，不要配置其他机器人。请按主机上已有的 Provider 和权限模式修改示例。`projectIds` 使用 `paseo project ls --json` 中的项目 ID。

```json
{
  "workspaceRouting": {
    "projectIds": ["prj_REPLACE"],
    "provider": "codex",
    "modeId": "auto"
  }
}
```

如果主机上的 Codex 支持 `auto-review`，可以把 `workspaceRouting.modeId` 设为 `"auto-review"`。Codex 会自动审核符合条件的请求，保留工作区沙箱，部分操作仍需你确认。此设置仅在创建时生效。已有 Agent 请在 Paseo 中调整模式。

可在 `workspaceRouting` 内加入 `"projectAliases": {"prj_REPLACE": ["Shop", "企业版"]}`。发送「工作区列表 Shop」或「继续 Shop Redis，检查内存增长」。别名只在原有授权范围内缩小搜索范围。匹配多个工作区时会要求选择。修改别名后重载插件，重新查询候选项。

明确授权整个主机时，可以用字符串 `"all"` 替换项目列表。这会包含将来新增项目的工作区，并允许在其中启动 Agent。先用单个测试项目验证。不要在多人共用的账号上开启。

**群话题** — 在已有 `tasks` 的群路由上添加 `"workspaceRouting": true`，和 `tasks` 同级。新开话题时 @ 机器人。可查找和续办的范围限于本人在本群发起、已绑定且仍获授权的任务。候选标题和分支会出现在群内。续办话题只接受发起人的指令。

| 发送消息 | 机器人行为 |
| --- | --- |
| 我的项目 | 按项目统计当前可见的活跃工作区 |
| 工作区列表 Redis | 按标题、名称、分支或项目查找，最多显示 8 项 |
| 最近任务 | 查看本人在这条路由中处理过的工作区，按最近完成的轮次排序 |
| 继续 Redis，检查内存增长 | 唯一匹配时派发原请求，有多个匹配时列出候选 |
| 选择 2 | 在 10 分钟内选择原列表第 2 项，群内须回复同一话题 |
| 继续 #编号 | 用列表中的短编号指定工作区 |
| 继续上次的任务 | 找回这条路由上最近完成的工作区任务 |

目前按名称、分支和已登记的 PR 等信息匹配，不会搜索聊天正文。「昨天那个 Redis 内存增长的问题，继续分析一下」会按「Redis 内存增长」查找标题，时间词不作为日期筛选条件。

私聊中「继续检查日志」会发给当前 Agent。要指定工作区，请在「继续」和名称之间留空格，例如「继续 Redis」，或使用 `/resume Redis`。指定工作区未命中时不会自动交给其他 Agent。回复已绑定的消息优先回到原话题。群里可用「继续 + 完整 GitHub PR 链接」找回原任务 Agent。私聊首次指定某工作区时会在其中建立专属 Agent，后续复用，不读取该工作区其他 Agent 的聊天历史。工作区中的文件会共享。开始新任务前先确认其他人没有同时修改文件。

目录查询只读取 Paseo 元数据，不创建 Agent。后台、内部和正在归档的工作区不参与匹配。插件在本地 SQLite 中保存任务归属、请求引用和候选 ID，重启后仍可核对。目标失效或权限被撤销时不会自动改投其他工作区。关闭此功能会停用已选工作区的路由，保留本地记录。

## 私聊主助手

此功能默认关闭。私聊路由只允许一个用户，不配置其他机器人或主动发送凭据。本地主机可将原来的 `personal` 路由替换为下面的配置。更换默认 Agent 时请使用新的路由 ID。先授权一个测试项目，并选用权限受限的模式。

```json
{
  "id": "personal-assistant",
  "chatId": "oc_REPLACE",
  "chatType": "p2p",
  "userIds": ["ou_REPLACE"],
  "assistant": "managed",
  "workspaceRouting": {
    "projectIds": ["prj_REPLACE"],
    "provider": "codex",
    "modeId": "auto"
  }
}
```

首次普通私聊时，插件在 Paseo 中创建专属工作区和 Agent。重载后继续复用，空闲时不调用模型。已有专属 Agent 时，可改用 `"assistant": "existing"`，同时填写 `"agent": {"kind":"existing","agentId":"REPLACE"}`。原有会话历史会保留。请使用独立工作区，避免与其他用户或路由共用。

以下三项都配置在私聊主助手的 `workspaceRouting` 中，默认关闭，可独立启用，无需打开自动转发。

| 配置 | 用法 |
| --- | --- |
| `"reviewLogin": "你的GitHub登录名"` | 新开私聊问「我有哪些 PR 需要 review？」或发 `/reviews`。插件用主机上已登录的 `gh` 向 GitHub.com 发起固定只读查询，核对账号后返回最近更新的十个开放 PR 和完整列表链接。只统计直接请求你评审的 PR，排除仅请求团队的 PR。 |
| `"autoApproveTools": ["feishu_check_updates", "progress_start", "progress_ticker", "progress_finish"]` | 核对本人、话题、当前轮和参数后，仅批准列出的单次 Codex 工具调用。可删去不需要的项。不能加入命令、文件修改或消息发送。 |
| `"approvalCards": true` | 在私聊进度卡上处理可核实的 Codex 命令和 MCP 工具请求。先按上文订阅 `card.action.trigger`。只有本人可以点「允许一次」或「拒绝」。 |

卡片会在飞书展示命令、路径或工具参数，仅在可信私聊中启用。无法唯一匹配、不能完整展示或疑似包含凭据的请求仍在 Paseo 处理。按钮 10 分钟内有效，重载后旧按钮失效。点击后插件会再次核对当前请求。插件只能处理底层 Agent 发起的审批，无法限制 Full Access 已经允许的操作。

在私聊主助手的 `workspaceRouting` 中设置 `"autoRoute": true`，可以直接说「帮我核实迁移注意事项」。主助手判断目标明确时，插件会将当前文字和必要时同话题内的一条原问题交给已授权工作区的专属 Agent。接着在原话题追问即可。目标有歧义时，在 10 分钟内点一下卡片上的任务即可。只有发起人能点选。也可以直接补充说明，原话题收到新消息后旧卡片失效。自动路由不会代你批准工具权限。

启用自动路由后，新问题可以直接用熟悉的工作区名称开头，例如「星河迁移有哪些注意事项？」。如果名称唯一，且你在该工作区私聊过或有可引用的群聊答复，问题会直接交给该工作区的私聊 Agent。

要引用群聊答复，在同一配置中添加 `"historyRoutes": ["team-review"]`，把示例值换成任务群的路由 ID。此功能默认关闭。两条路由都须授权给你。每次最多引用四段相关答复，限你本人在同一项目、同一工作区提出的文字问题，且答复须有飞书送达回执并在一条消息内发完。移除配置后停止新增引用，已发送的内容仍会保留在 Agent 的会话历史中。

默认保留手动确认。按提示在 10 分钟内回复「确认 1234abcd 1」，末位是候选序号。两种模式都可以用「继续 #编号」指定工作区。普通任务运行时，单独发「助手，汇总一下最近的进展」可以直接询问主助手。

### 后台任务

在私聊里单独发「后台 Redis 排查：检查重试测试结果」。用工作区全名、项目名、项目别名或工作区编号指定目标。唯一匹配时直接执行，有多个匹配时点选卡片，最多列出最近 8 个。按钮需要启用 `card.action.trigger`，10 分钟内有效。

任务在原话题更新进度和结果。要补充要求或停止任务，请回复原话题。单独发的新消息不会追加到后台任务。发送「后台任务」直接查看最多 10 个可见的私聊工作区话题，进行中的优先。后台任务沿用工作区的审批设置，无需开启自动转发。

### 私人记忆

| 消息 | 用途 |
| --- | --- |
| 偏好：使用简洁中文 | 保存个人偏好 |
| 记住：周一开计划会 | 记录长期信息 |
| 记住项目 Shop：先在预发布环境验证 | 按项目名或别名记录决策 |
| 记住工作区 Redis 排查：重试测试已通过 | 按工作区名称保存摘要 |
| 查记忆 Shop 重试 | 按项目、别名、工作区或内容查找，同时匹配多个关键词 |
| 我的记忆、我的记忆 第2页 | 查看可见条目和记忆编号，每页最多 20 条 |
| 忘记 记忆编号 | 删除对应条目。修改时先删除再重新保存。 |

重名时请从「工作区列表」取编号，用「记住项目 #12345678：内容」或「记住工作区 #12345678：内容」。每条记忆限单行 400 字，请勿保存密钥。私有目录位于 `stateDir/assistants/`，包含 `AGENTS.md`、`USER.md`、`MEMORY.md`、`projects/` 和 `notes/`。选择已有 Agent 时，插件不会改写其工作区文件。

询问主助手时，插件按问题关键词优先选取相关工作区和记忆，最多提供 120 个获授权的工作区、40 条记忆和 12 条近期任务状态。询问进度或总结时，还会提供本私聊已送达任务答复的前 320 个字符。群聊和项目 Agent 的请求不附带这些信息。删除记忆或调整授权后，历史消息、模型会话和投递记录仍会保留。路由授权不能限制模型自身的工具权限。停用时移除该路由并重载插件。更换使用者时请使用新的路由和 Agent。

## 从飞书发起开发任务

在自动接入的群路由上设置一次 `tasks`。每个授权项目使用本机 `paseo project ls --json` 返回的 projectId，以及已核对的 GitHub 仓库名。已有的评审路由可以原地开启任务，保留原话题绑定。

```json
{
  "id": "team-review",
  "chatId": "oc_REPLACE_WITH_GROUP_ID",
  "chatType": "group",
  "reviewers": {},
  "userIds": ["ou_REPLACE_WITH_TASK_INITIATOR"],
  "allowGroupUserReplies": false,
  "viewerTokenFile": "team-review-viewer.token",
  "tasks": {
    "provider": "codex",
    "modeId": "auto",
    "projects": [
      { "name": "paseo", "projectId": "prj_REPLACE", "repository": "getpaseo/paseo" }
    ]
  }
}
```

1. 授权发起人在群里新发一条消息，如「@机器人 帮我看一下 https://github.com/getpaseo/paseo/pull/123」。Bridge 按仓库选项目，为话题创建 PR 工作区和负责 agent。带项目名的普通任务会从该项目新建 worktree。工作区和 agent 取飞书首条请求的简短标题。单个已登记仓库的 Issue 或 PR 链接通过本机 `gh` 读取标题并保留编号；查询失败时使用消息文本和编号。相同消息重投使用相同的创建标识。
2. 项目可配置 `aliases`（组件名）和 `coordinationProject`（同路由内的上级项目名）。例如将 Console 和 APIServer 分别指向各自的仓库，两者的上级都填 `platform`。单个 PR 链接优先；只提一个组件时进入该仓库，涉及同一产品多个仓库时进入上级项目。未登记仓库的 PR 会要求澄清。没有唯一匹配时，在原话题回复项目名或一个完整 PR 链接。Bridge 保留最初的任务内容。群里有约定的默认项目时可设置 `tasks.defaultProject` 为项目名。
   - 运行中的卡片更新失败后，3 秒后按最新状态重试。结束状态的更新按 3 秒至 1 小时退避，重启后继续，不重发答复。
   - 卡片区分排队、等待审批、连接中断、状态暂不可读和模型限流。执行中连续 20 分钟未观察到新活动时会提示检查，任务仍继续运行。
3. 后续在原话题直接回复即可继续。发起权限来自 `userIds`；`people` 中的成员也能参与已分配的话题。`allowGroupUserReplies` 允许群成员回复主动发出的评审请求。命名的评审机器人通过对原评审请求的引用返回意见。
   - 不用等上一条答完。例如先说「写成 Word」，再说「先别发，章节换个顺序」。Bridge 按收到的顺序保存；原 Agent 在步骤之间或发件前读取文本补充，只回复修正后的结果。图片、权限等待、无法核对当前轮次或本轮来不及读取的输入保留到后续轮次。私聊中只有一个普通任务进行时，可以直接补充。后台任务请回复原话题。
   - 单独发「停一下」或 `/stop` 表示停止这个话题。Agent 在检查点结束工作，不强杀正在运行的命令。新输入会拦住尚未发送的旧答复和附件；已发出的不会撤回。Bridge 不能拦截 Agent 从其他工具执行的发布。
4. 在 Paseo 打开负责 agent 可继续私聊或安排其他 agent 协作。Bridge 只回传已关联飞书输入的最终答复。要从 Paseo 主动发回任务话题，调用 `feishu_reply`，使用此前飞书输入的 routeId 和 messageId。
5. 在已接入的任务话题中直接回复截图、带图富文本或单个文件。每条图片消息最多 4 张，合计最多 4 MiB。文件最多 10 MiB，支持 PDF、DOCX、XLSX、MD、TXT、LOG、CSV、JSON、YML 和 YAML。文件会上传给该任务的 Paseo Agent。
6. 在原任务话题要求发送指定文件。负责 Agent 用 `feishu_reply_file` 发送本机任务 worktree 中明确选定的相对路径，例如 `docs/design/方案.pdf`。支持上述文件格式和 PNG、JPG、JPEG、WebP，单个文件最多 30 MiB。原有 `feishu_reply_word` 只发送 DOCX。两个工具都只发回原任务话题。`queued` 表示已入队；同一 key 的 `feishu_delivery_status` 返回 `sent` 和消息 ID 才表示飞书已接收。

## 可选的本机兼容接口

默认不监听 HTTP。需要旧控制台、CLI 或 stdio MCP 时，在配置目录创建 `compatibility.json`。只使用控制台时填写 `{"tokenFiles":{}}`，并删除不用的 `senders`。使用 CLI 或 MCP 时，为各路由的每个发送 Agent 分配独立凭据。

```json
{"tokenFiles":{"FEISHU_TEAM_TOKEN":"team.token"}}
```

用 `node dist/cli.js token --token-file ~/.config/paseo-im-bridge/team.token` 创建凭据。文件路径相对于配置目录。只将对应文件交给被授权的进程。能够读取文件的本机进程均可以该身份发信。

重载插件后，用 `curl --noproxy '*' -f http://127.0.0.1:18767/health` 检查连接状态。移走 `compatibility.json` 并重载即可关停接口。

### 本机控制台

在群路由配置一次 `viewerTokenFile`。运行 `node dist/cli.js token --token-file /absolute/private/path/team-review-viewer.token` 生成该只读凭据，重载插件后打开 http://127.0.0.1:18767/，选择文件即可。每个凭据只展示一条路由。旧路由的发送凭据仍可用于查看其状态。

使用只读凭据点击「检查权限与群机器人」，核对本路由的授权和候选机器人。命令行可用 `node --env-file="$HOME/.config/paseo-im-bridge/bridge.env" dist/cli.js inspect-feishu --config "$HOME/.config/paseo-im-bridge/config.json"` 查询全部已配置路由。查询不发消息，不自动授权。权限无法读取时显示未知，仍须核对事件订阅和应用发布状态。

「异常处理」列出当前路由中待核对、失败、等待审批或选项目、自动重试的记录，独立于最近 50 条消息。可按状态筛选，查看错误码、下次重试时间和处理建议。页面只读，恢复命令供本机操作者核对后使用。

话题任务表显示项目、PR、工作区、待选项目或执行状态和飞书投递状态，点击「打开 Paseo」可进入负责 agent。下方消息表可核对最近投递、重试和错误码；只有出站 sent 且带消息 ID 表示飞书已确认接收。页面每五秒刷新，消息正文、访问凭据和工具日志不进入快照。

## 从 Paseo 主动发起群话题

在 `routes` 添加一个群聊。群内人员和评审 Agent 的 Open ID 都应从同一个飞书应用的视角核对。

```json
{
  "id": "review",
  "chatId": "oc_REPLACE_WITH_GROUP_ID",
  "chatType": "group",
  "reviewers": { "reviewer-a": "ou_REPLACE_WITH_REVIEWER_ID" },
  "proactiveWorkspaceIds": ["wks_REPLACE_WITH_TRUSTED_WORKSPACE_ID"],
  "people": { "同事姓名": "ou_REPLACE_WITH_COLLEAGUE_ID" },
  "userIds": ["ou_REPLACE_WITH_AUTHORIZED_USER_ID"]
}
```

`proactiveWorkspaceIds` 填写完整的 Paseo 工作区 ID。省略或留空即关闭主动发群消息。只授权可信工作区。插件在入队和实际发送前都会核对来源，移除授权会拦截尚未发出的新话题。重载插件后重新打开会话，刷新可用工具。外部 CLI 和 MCP 仍使用独立的 `senders`。

`reviewers` 和 `people` 分别登记可以 @ 的飞书 Agent 和人员。空的 `reviewers` 允许已获授权的工作区直接发文本。
`people` 和可选的 `userIds` 授权指定成员回复。设为 `"allowGroupUserReplies": true` 可让该群所有成员通过引用已发出的请求回复。
真人回复要求飞书应用有群聊 @ 事件权限。机器人回复要求 `im:message.group_at_msg.include_bot:readonly`。
更新路由后重载插件。

在 Paseo 会话中说「用机器人在 review 群 @同事姓名，发……」，Agent 通过 `feishu_send` 把姓名作为
`recipient`。首次回复会等到原 Agent 可接收新任务；同一轮中的真人补充可在检查点读取。
同一个 Paseo Agent 用 `feishu_reply` 在原话题回复。给机器人收尾时省略 `recipient`，需要对方再评审时显式填写原评审机器人的别名。不能换人。原收件人是真人时仍沿用原 @ 对象。

Bridge 确认发出显式 @ 评审机器人的请求后，在同一话题等待该机器人一次免 @ 回复，最长一小时。带父消息 ID 时须指向这次请求。收到新的有效输入或发出收尾回复后结束等待。真人在已接入话题继续回复不受这一小时限制。

每个评审话题连续接收 5 条机器人消息后暂停。第 6 条到达时只提示一次，不 @ 对方。请由获授权的真人在同一话题回复下一步要求。被拦的消息不会在恢复时补发，其他话题独立计数。
收到多条消息时，用最近一次读取的消息 ID 回复，不向已经过时的请求发件。

## 可选的按会话 MCP 接入

启用本机兼容接口后，在选定 Agent/provider 的 MCP 配置中增加 stdio server。以下路径替换为本机绝对路径；不要擅自写入当前 daemon 配置或重启它。

```json
{
  "mcpServers": {
    "feishu-team": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/paseo-im-bridge/dist/cli.js", "mcp",
        "--url", "http://127.0.0.1:18767",
        "--token-file", "/absolute/private/path/team.token"
      ]
    }
  }
}
```

工具：

- `feishu_send`：`idempotencyKey`、`text`、可选 `mentions` 和 `replyTo`。目的聊天和发送 Agent 由 token 绑定，不能由模型指定任意 chat ID、Agent 或 workspace。`replyTo` 必须是本路由已知且绑定当前发送 Agent 的会话，不能接管另一个 Agent 的话题。
- `feishu_delivery_status`：在当前 Agent/路由作用域内按同一 key 查询结果；只有 `sent` 且带 `messageId` 才表示已发送。同一 key 可供不同 Agent 独立使用；重试保留首次登记的来源快照。
- `feishu_bridge_status`：本路由队列计数、凭据绑定 Agent 与连接状态，不返回消息正文或秘密。

每次不同的沟通使用新的 key；超时后查询/重试必须保留原 key。`queued` 只表示落盘，不表示消息已发送。需要的提及成员 ID 应由配置负责人核对并提供给该 Agent。

私聊和群话题的答复只显示正文。Agent 和工作区信息保留在本机回执中。卡片失效或因格式、长度被明确拒收时，改发富文本，富文本仍被明确拒收时改用纯文本。同一分段沿用原话题和去重标识。含飞书 @ 标签示例的内容按字面展示，主动评审请求及其工具回复继续使用文本消息。

普通连通测试引导 Agent 简短确认，省略例行的“未执行其他操作”说明，不裁剪实际答复。回复这条消息会返回原 Agent；新发一条非回复消息走默认 Agent。Bridge 状态通知单独标识，不冒充 Agent 答复。原 Agent 已归档、删除或不再获授权时明确失败，不改投默认 Agent、不创建替代会话；无法确认来源的历史回复同样不猜测路由。

CLI 也可主动发送：

```sh
node dist/cli.js send --url http://127.0.0.1:18767 \
  --token-file "$HOME/.config/paseo-im-bridge/team.token" \
  --key team-status-001 --text-file /private/path/status.txt --mention ou_VERIFIED_OWNER
node dist/cli.js status --url http://127.0.0.1:18767 \
  --token-file "$HOME/.config/paseo-im-bridge/team.token" --key team-status-001
```

## 故障与恢复

出现 `paseo_terminal_persistence_failed` 时，检查本地存储和对应 Agent 的执行记录。插件会在核对该轮结果时重试写入。再次失败时将该轮标为结果未知，其他 Agent 继续运行。重新提交前先确认原任务是否完成。

- 设置页持续显示「等待重连」时，检查插件日志和主机连接。重载前先核对未完成任务的执行及投递情况。

- 把文字、图片或带图的富文本直接发给机器人，或在飞书选择「逐条转发」给机器人。不用 @，图文会发给私聊配置的现有 Paseo Agent；只对 `userIds` 中的真人启用图文转发。飞书的[消息资源接口](https://open.feishu.cn/document/server-docs/im-v1/message/get-2)不提供「合并转发」里的图片。合并转发时 Bridge 仍传递可读文字，遇到内嵌图片会提示逐条转发。
- 引用自己在同一私聊里发过的独立消息时，Bridge 会核对引用关系和发送者，再把可读图文交给原有 Agent。连续引用时，最多沿已登记的引用关系回溯八层，中间消息须为同一人发出的可读文字。已有会话沿用原消息绑定；未知来源的机器人消息、跨聊天消息和未绑定的旧话题回复不会改投默认 Agent。私聊完全不响应时，先检查 `/health`，再检查是否有失败或未知的发件阻塞队列。
- SQLite 在 ACK 前持久化，目录 `0700`、数据库 `0600`。同一个 state 只能运行一个服务；监听端口和 app/tenant/server 身份被绑定。路由的群或 Agent 改变须使用新 route ID，不能把旧队列投递给新目标。
- 每条入站消息在确认前先落库。Agent、话题、当前轮次均能核对时，`feishu_check_updates` 才向该 Agent 返回补充；没有读取时由 Bridge 等待后续轮次。不要用普通客户端的 `steer` 代替检查点：provider 拒绝时 daemon 可能中断当前轮。聊天文字不能代替权限审批。
- 只发布准确匹配请求和 turn 的最后一条 assistant message，并要求持久化的成功终态及其后取得的历史快照。不转发 reasoning、tool logs 或其他 turn 的结果。历史缺口、epoch 变化、同一 turn 插入其他 prompt、丢失完成事件都进入 `unknown`，不猜答案。
- `workspace_create_failed`：先在目标仓库运行 `gh repo view`，仅检查 `gh auth status` 不能确认 `gh` 认得当前仓库。查看 Paseo 的创建回执，核实没有留下工作区、worktree 或 Agent。排除原因后，禁用插件，执行 `retry-workspace --config FILE --id 失败消息ID`，再启用插件。旧回执保留；只有未绑定、尚未投递的工作区创建任务可在原话题恢复。
- 只有能确认尚未提交的请求才会因额度、限流、服务繁忙或连接中断自动退避重试。重试时间保存在本机。重试耗尽后，确认故障已排除且原话题没有新指令，禁用插件，执行 `node dist/cli.js retry-dispatch --config FILE --id 失败消息ID`，再启用插件。仅允许恢复未提交的真人请求。
- 发送到 Paseo 时若 ACK 不确定，不重放；bridge 重启后仍保留 `unknown`，同一 Agent 的后续投递暂停直到操作者核对并处置。仅最终答复无法关联时，不阻止继续转发新消息。这是通信结果不确定的保护，不是等待 Agent 空闲。
- 飞书拒收卡片或富文本时，日志中的 `result_format_fallback` 记录下一种格式、错误码和可用的数字子码。超时、权限不足、内容审核失败不会触发换格式。分段答复遇到永久失败后，不再单独发送剩余分段。升级不会重发历史失败消息。
- 飞书 create/reply 的 UUID 去重窗口为一小时；本服务只在保守的 55 分钟窗口内以同一 UUID 重试。不承诺网络条件下的 exactly-once。
- 群里收到 @ 却没有进入任务时，检查日志中的 `message_ignored`。格式诊断记录路由、消息 ID、类型和原因，不记录正文。`reaction_unavailable`、`reaction_remove_failed` 或 `progress_update_failed` 表示回执操作失败。检查表情权限或卡片状态，不要因此重复发起任务。
- 群任务按话题保持发件顺序，其他发件在同一路由内排队。未知或永久失败的队首会阻塞同一队列中的后续消息。进度卡和机器人暂停通知失败不阻塞答复。检查 Paseo/飞书实际副作用后，可禁用插件后执行 `abandon --config ... --kind inbox|outbox --id ...`。放弃某段答复会同时取消该答复后续尚未尝试发送的分段。已发出的部分仍可见，请先核对整条答复。
- 每路由最多 100 条未收敛输入/主动发件；收件满队列会向 SDK 抛出失败，不成功 ACK 未持久化的请求，等待上游重试。上游重试不是无限保证，应及时排除阻塞；机器人预算拒绝属于有意的策略拒绝。
- 禁用插件时停止新接收并等待当前本地操作结束。不取消已经提交的 Agent 工作。启动后恢复已确认任务的观察；未确认状态保留给操作者。
- 状态库含消息正文和会话映射，未自动过期；不要提交、上传或直接清空。制定保留策略时必须同时保留去重和未知状态账本；删除状态库会丢失重放保护。
- 来源升级会原地增加 outbox 来源字段，不清空历史状态。旧已发送记录保留；没有可验证来源的旧待发送记录会失败关闭，需操作者核对，不能补造身份后自动重发。旧 route token 应改为明确绑定某个 Agent 的 `senders` 配置；给其他 Agent 签发独立凭据。

## 验证

提交改动前运行 `npm run format:check`、`npm run typecheck`、`npm run lint` 和 `npm run build`。类型检查覆盖插件运行代码。运行相关测试，例如 `node --import tsx --test test/tasks.test.ts`。请使用虚构的身份、项目和群名编写测试。

`npm test` 覆盖来源/目标授权、mention 注入边界、同毫秒顺序、幂等与崩溃状态、多段原子入队、运行中/待审批时继续转发、turn 关联及未知状态。实际运行验证与单测不同：飞书开通后，还需在指定群验证 @ 触发、原话题答复、准确 @ 目标成员、重复事件、未授权成员拒绝和断线重连。不要把本地 HTTP 模拟当成飞书线上验收。
