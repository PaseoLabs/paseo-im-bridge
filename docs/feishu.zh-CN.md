# 飞书接入指南

[返回首页](../README.zh-CN.md) · [English](./feishu.md)

使用企业自建应用接入飞书。插件通过长连接接收消息，无需公网回调。无法在飞书核实的操作仍需在 Paseo 中确认。

在 `config.json` 中按自建应用所在的服务域设置 `feishu.domain`。飞书用 `feishu`（默认），Lark 用 `lark`。

同一主机可以接入多个飞书应用。按[添加第二个机器人](../README.zh-CN.md#添加第二个机器人)逐个验证，再选择工作区与角色。不同应用下的同一位成员需要分别核对 Open ID。

首个应用保留原文件。后续每个应用使用原配置旁边的 `config.json.connections/<id>/` 目录，独立保存 `config.json`、`bridge.env` 和 `state/`。私聊和群聊分别设置进度详情，同一主机的连接共用这两项设置。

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

向导使用本机免密连接，支持默认端口或主机配置的 IPv4 回环端口。它会在新目录 `~/.config/paseo-im-bridge/` 创建配置和凭据文件。已有单人私聊时可用[群聊向导](#群聊自动接入)。私聊发送验证码后页面没有变化时，请核对应用发布状态、可用范围、事件订阅和权限。验证码不触发 Agent，安装完成后再发普通消息验证答复。

验证期间主机断线时，请保持向导打开。自动重试两次后，可以点「重试」检查原会话。如果会话已过期，请重新输入 App Secret 建立连接。已发布的飞书应用在设置未变时无需重新发布。

**授权与数据。** 飞书消息会交给你选择的 Agent，内容和附件可能随请求发送给模型提供商。Agent 可使用其在主机上的实际权限。消息正文和会话映射会保存在本地 SQLite，当前没有自动过期。新安装默认在私聊显示进度详情，在群聊隐藏详情。开启群聊进度详情后，全群可见阶段说明、步骤标题和工具分类。

**升级提醒。** 新版默认关闭从 Paseo 主动发起群话题的能力，已有 `reviewers` 路由也适用。如需保留，请在升级时[按群授权工作区](#从-paseo-主动发起群话题)。原话题内的回复和附件仍按 Agent 归属校验。

## 群聊自动接入

首次连接时按[首页步骤](../README.zh-CN.md#首次连接)选择工作区。已有连接可在「编辑连接」中启用群聊，选择适合群成员共享的工作区。

- **直接使用**。将机器人加入群聊，授权成员在新消息中 @ 机器人并提问。首次提及会登记该群并处理这条问题。只有机器人被邀请、没有提问时，不创建记录或会话。
- **新群需确认**。适合敏感工作区。首次提及只登记待确认的群，在「连接」核对群后允许接入，再重新提问。群名读取不可用时显示群 ID 后八位，确认时可核对完整 ID。群名不作为授权依据。
- **普通对话**。同一群的普通 @ 共用上下文，依次处理并直接在群里回复。
- **独立任务**。在主窗口新发 `@机器人 新任务：检查 PR #123` 或 `@机器人 /task 检查 PR #123`。只有发起人能在该话题继续提问、查进度或用 `/stop` 请求停止。追问时再次 @ 机器人。需要免 @ 续聊时才开通 `im:message.group_msg`。
- **查进度**。@ 机器人发送「当前状态」或 `/status`。群聊主窗口只显示你在本群最近一次普通提问的编号和状态。独立话题内显示本任务进度。发送「我的任务」或 `/tasks` 查看最近五项独立任务，标题全群可见。
- **结果待核对**。所有分段收到飞书回执后才显示「已回复」。若状态不明，先不要重发。请把请求编号和时间告知机器人维护者。维护者在「连接」对应会话的「查看记录」或「近期收发」核对编号，必要时打开会话。编号仅用于查找近期记录。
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

在「连接」查看排队、待处理异常和对应会话。「私聊进度详情」和「群聊进度详情」可分别开关。修改配置或更新源码后执行 `paseo plugin reload im-bridge`。已打开的 Agent 如未获得新工具，重新打开会话。

### 从旧版迁移

插件只打开当前格式的状态库。从 **0.1.1** 升级时，在独立的 0.3.0 源码目录中运行[一次性转换脚本](./upgrade-0.1.1.mjs)。其他版本请先核实数据格式，切勿直接套用。

1. 等任务、投递、评审和进度反馈全部结束，停用旧插件。[完整备份](../SECURITY.md#disconnect-or-roll-back)源码、配置、凭据和状态目录，包含数据库及可能存在的 WAL 文件。另复制一份备份用于转换。
2. 复制 `config.json`，把 `stateDir` 指向尚不存在的新目录，例如配置目录下的 `./state-0.3.0`。保留机器人、租户、主机和未变更的路由 ID。去掉 `port`、`paseo.pluginTokenFile`、路由中的 `senders`、`viewerTokenFile`、`assistant` 和群聊的 `workspaceRouting`。原助手请改用新的专用 Agent 和路由 ID。专用私聊只保留[允许的工作区字段](#为已有私聊授权独立任务)。
3. 确认新状态目录的父目录已存在。在 0.3.0 源码目录执行以下命令，将两个路径换成数据库备份和新配置的实际路径。转换全程无需连接飞书或 Paseo。

```sh
npm ci --ignore-scripts
node --import tsx docs/upgrade-0.1.1.mjs /path/to/backup/state/bridge.sqlite /path/to/prepared/config.json
```

4. 转换失败时不要启用新插件。成功后将新配置和 `bridge.env` 放入 `~/.config/paseo-im-bridge/`，权限设为 600。移动配置时确保 `stateDir` 仍指向转换后的目录。只启动一个实例，检查连接，逐个核对待确认的群聊。曾自动接入的群需重新确认共享会话，已停用的群保持停用。

接收新消息前，可同时恢复旧版源码、配置和原数据库回退。接收新消息后，须先核对投递记录。不要用空库重新接入已有机器人。

## 飞书应用配置

在 [飞书开发者后台](https://open.feishu.cn/app) 创建**企业自建应用**：

1. 开启机器人能力，把应用可用范围限制到参与者。
2. 先在 IM Bridge 建立长连接，再到飞书后台将事件订阅方式设为**长连接**，订阅 `im.message.receive_v1`。要使用[点选卡片](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions)，在「回调配置」中也选择长连接，订阅「卡片回传交互」`card.action.trigger`。
3. 按需开通以下权限。
   - `im:message:send_as_bot`：以应用机器人身份发送消息。
   - `im:message.group_at_msg:readonly`：接收人类 @ 机器人的群消息。
   - `im:message:readonly`：按已知消息 ID 核对回复目标、读取合并转发的文字、下载私聊消息中的图片；Bridge 不扫描聊天历史。
   - 群任务需要发送附件时，开通[上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create)权限 `im:resource:upload`（已有 `im:resource` 也可）。Bridge 主机需要 `/usr/bin/python3` 3.8+ 以读取和校验工作区附件。
   - 真人在已接入话题中免 @ 续聊需要应用身份权限 `im:message.group_msg`（获取群组中所有消息），发布应用版本后生效。
   - 需要其他机器人参与时，用 `im:message.group_at_msg.include_bot:readonly` 接收人类和机器人 @。接收机器人不带 @ 的回复还需要 `im:message.group_msg.include_bot:read`。普通路由配置 `botIds`，评审路由配置 `reviewers`。
   - [更新进度卡](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch)需要 `im:message:update`。查询群机器人可使用 `im:chat.members:read`。
   - 私聊和群任务的[表情回执](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create)需要 `im:message.reactions:write_only`。群任务可设置 `tasks.reactions` 为 `false` 关闭表情，进度卡仍然更新。
   - 连接向导通过私聊验证身份，即使仅使用群聊也要开通 `im:message.p2p_msg:readonly`。手动配置私聊时还需设置 `chatType: "p2p"`。
4. 发布应用并等待审批通过。已发布且订阅和权限都已生效的应用可直接验证。如需群聊，把应用机器人加入目标群，例如 `项目开发群`，确认它有发言权限。
5. 手动配置时，使用同一应用的 API Explorer/管理入口，核对 receiving tenant key、目标 `chat_id`、允许发送人的 `open_id`、目标成员的 `open_id`。Open ID 随应用变化，不能从其他应用复制；重名不能作为身份依据。若查群成员需要额外目录权限，仅用于受控配置，不默认扩大运行权限。

群里新发任务时需要 @ 机器人。已接入的任务或评审话题中，获授权的真人可以直接回复。Bridge 根据根消息、父消息或已登记的话题 ID 定向投递；其他群消息会被忽略。机器人仅在下文所述的评审等待期内可以省略 @。群聊接收纯文本和由文字、Markdown、代码块、链接、@ 组成的富文本。多语言正文优先选中文，只读取一种语言。仅真人群任务支持图片和文件。遇到未知富文本节点时整条忽略，避免截取部分指令执行。机器人发出的卡片消息仅作输出，不把它自己的消息当输入。

私聊和群任务收到真人消息后，Bridge 在原消息上加 `OnIt`。普通排队和中途补充不另发文字。飞书确认所有答复分段已送达后换成 `DONE`，失败或结果不确定时换成 `ERROR`。停止指令的 `DONE` 表示停止请求已处理。表情不可用时继续处理消息。需要工具权限时，飞书会发文字提醒，请在 Paseo 中审批。投递异常也会有文字提醒。

## 运行中调整任务

私聊中只有一个普通任务在执行时，直接发「先别发，改成只跑测试」即可追加要求。连续补充按接收顺序处理，疑问句也默认追加。独立任务请回复原话题。Agent 在步骤之间调用 `feishu_check_updates` 时，可以在当前轮次读取并应用补充。正在执行的命令可能会先完成。附件、等待审批时的消息，以及本轮未读取或无法确认归属的补充会留到后续轮次。群聊主窗口的普通 @ 提问各自排队，互不干预。

## 私聊任务和查询

独立私聊和已授权工作区路由的专用私聊可在主窗口新发文字消息 `/task 检查 PR #123` 或 `新任务：检查 PR #123`。新 Agent 共享工作区文件，使用独立上下文，需要在指令中写清目标。Codex 请求只读权限，OMP 使用询问模式。在任务话题内继续提问或用 `/status`、`/result` 查询当前任务。普通私聊继续发给原 Agent。暂不支持嵌套创建任务。

修改新群确认方式或其他成员名单会保留你的独立私聊和任务。撤销你的访问权限、更换共享工作区或角色会解除原绑定。若无法识别旧话题，请在主窗口新发消息并补充上下文。

在仅限一位用户的私聊中，单独发送以下命令或中文短语。即使 Agent 正忙，也能查询私聊记录。输错斜杠命令不会提交任务。

| 命令 | 中文短语 | 用途 |
| --- | --- | --- |
| `/help` | 帮助 | 查看当前私聊可用的操作 |
| `/task 任务内容` | 新任务：任务内容 | 在支持的私聊中开启独立话题 |
| `/stop` | 停止 | 请求停止当前对话中的任务 |
| `/status` | 当前状态 | 先看当前任务和已开放的进度，再按接收顺序查看排队和提交中的请求，每页五条 |
| `/tasks` | 我的任务 | 每页五条，同一独立话题的追问合并展示。追问后显示最新请求号和固定话题号，归档时核对话题号 |
| `/result` | 最近结果 | 查看最近结束的任务是否有已确认送达的答复 |

从 `/help` 开始，在同一张卡片上查看当前状态和任务记录，刷新或翻页。状态卡能唯一确定执行中的任务时，才会显示「请求停止」。请在 60 秒内确认。任务变化或插件重载后，旧确认失效。Agent 会在下一次检查消息时处理停止请求。

按钮需要订阅 `card.action.trigger`，原地更新还需要 `im:message:update`。没开回调也可以直接输入命令。「最近结果」按钮和 `/result` 都会单独发送正文。

从 `/tasks` 复制请求号，用 `/result #1234abcd` 回看指定答复。长答复末尾会提示如何查看下一段。只要有一段投递未确认，就需要在 Paseo 核对。Bridge 不会从 Agent 历史记录猜测或补发答案。发送 `/stop` 可请求停止当前任务。

普通私聊和群聊直接回复，独立任务使用话题。专用私聊 Agent 忙碌时，若想单独答疑且不改变原任务，请写「追问：17.6 兼容吗？」。Agent 检查新消息时可以先给简短回答，原任务继续执行。没赶上检查点的问题会在原任务成功结束后交给同一 Agent 单独回答。原任务结果不确定时请先在 Paseo 核对。修改要求和停止指令仍作用于原任务。

空闲时，同一人在同一话题首条消息后 1 秒内连续发的文字会合为一次请求，回复最后一条。附件、停止指令和执行中的补充消息单独处理。收到消息后先加表情，10 秒内答完就直接回复。请求满 10 秒仍在处理时，Bridge 在原消息下开一张进度卡。权限确认立即提醒，不等计时。追问有自己的卡，保留之前的答复。发卡前请求已结束或已被后续指令替代时，跳过这张卡。

私聊短答直接发文本，长答和带格式的答复发富文本。飞书确认全部分段送达后，原进度卡显示「已完成」和耗时。开启详情且有公开进展时，「执行过程」默认收起。群任务仍将答案写回进度卡，其余分段跟在同一话题下。投递结果不确定时不另发副本。机器人评审继续使用文本。

进度卡优先展示本轮 Agent 明确公开的阶段说明和任务步骤。专用私聊中，Agent 也可以在下一次工具调用前发一条以 `【飞书进度】` 开头的独立短说明。普通会话正文不会逐条转发。Agent 在本机 Paseo Progress 新建本轮任务后，用 `progress_ticker` 发送以 `【飞书进度】` 开头的单行说明（正文最多 180 字符）。例如 `【飞书进度】已定位失败原因，正在验证修复。` 公开的阶段说明会保留到答复投递，新的进度任务或未标记的状态更新会清除之前的阶段说明。普通状态栏文字不会转发。任务步骤最多列出六步，标题和状态对聊天成员可见。请勿在公开说明或步骤标题中写入敏感内容。

没有可展示的说明或步骤时，卡片列出本轮最近四组工具活动，只显示分类和次数。没有工具活动时只显示状态和耗时。将 `tasks.progress` 设为 `false` 可关闭群任务的阶段说明、步骤和活动同步。

## 本地配置与秘密

在 `~/.config/paseo-im-bridge/` 创建权限为 600 的 `config.json` 和 `bridge.env`。私聊参考[基础示例](../config.example.json)，群聊参考[进阶示例](./config.advanced.example.json)。复制需要的路由，替换所有示例身份。将 `FEISHU_APP_SECRET` 写入 `bridge.env`，按需添加 Paseo 密码。不要把凭据提交到仓库。指定其他配置时，在宿主环境设置 `PASEO_IM_BRIDGE_CONFIG`。默认目录没有配置时会使用旧目录。

- `userIds`：允许驱动会话的人员。不要默认允许全群。
- `botIds`：允许参与的其他机器人，默认空；同一路由最多连续接受两条机器人消息，授权人员发言后重置。
- `agent.kind=existing`：新消息的默认接收 Agent；对已发送消息的回复优先使用持久化的原发送 Agent 绑定，不必经过默认 Agent。
- 独立话题会话可改成 `{"kind":"per-thread","provider":"codex","cwd":"/absolute/authorized/workspace","modeId":"auto-review"}`。同一根消息稳定映射到同一个 Agent；`modeId` 仅用于首次创建，后续由 Paseo/用户管理，不构成持续准入条件或 OS 沙箱。
- 如 daemon 需要密码，在 `paseo` 中添加 `passwordEnv`，指向本地环境变量名。

所有有权发指令的人/机器人必须被信任到该 Agent 的实际权限级别。Prompt 中的外部数据标识只是防御措施，不是隔离边界；共享 Agent 也不是跨群/跨租户数据隔离。对不可信参与者，应使用独立低权限 OS 用户/容器和独立工作目录。

用 `node dist/cli.js doctor --config "$HOME/.config/paseo-im-bridge/config.json"` 检查本机凭据加载和 Paseo 身份。飞书连接状态以插件设置为准。

## 为已有私聊授权独立任务

专用私聊可在 Agent 所在的工作区运行 `/task`。在以下配置中限定允许的项目，修改后重载插件。要继续任务，直接回复原话题。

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

请按需授权项目。`"all"` 会包含当前和未来的所有项目。独立任务共享工作区文件，使用全新的会话上下文。Codex 请求只读权限，OMP 使用询问模式。需要确认工具权限时，请在 Paseo 中处理。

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
   - 执行途中可以在原话题直接补充要求，见[运行中调整任务](#运行中调整任务)。
   - 单独发「停一下」或 `/stop` 表示停止这个话题。Agent 在检查点结束工作，不强杀正在运行的命令。新输入会拦住尚未发送的旧答复和附件；已发出的不会撤回。Bridge 不能拦截 Agent 从其他工具执行的发布。
4. 在 Paseo 打开负责 agent 可继续私聊或安排其他 agent 协作。Bridge 只回传已关联飞书输入的最终答复。要从 Paseo 主动发回任务话题，调用 `feishu_reply`，使用此前飞书输入的 routeId 和 messageId。
5. 在已接入的任务话题中直接回复截图、带图富文本或单个文件。每条图片消息最多 4 张，合计最多 4 MiB。文件最多 10 MiB，支持 PDF、DOCX、XLSX、MD、TXT、LOG、CSV、JSON、YML 和 YAML。文件会上传给该任务的 Paseo Agent。
6. 在原任务话题要求发送指定文件。负责 Agent 用 `feishu_reply_file` 发送本机任务 worktree 中明确选定的相对路径，例如 `docs/design/方案.pdf`。支持上述文件格式和 PNG、JPG、JPEG、WebP，单个文件最多 30 MiB。原有 `feishu_reply_word` 只发送 DOCX。两个工具都只发回原任务话题。`queued` 表示已入队；同一 key 的 `feishu_delivery_status` 返回 `sent` 和消息 ID 才表示飞书已接收。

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

`proactiveWorkspaceIds` 填写完整的 Paseo 工作区 ID。省略或留空即关闭主动发群消息。只授权可信工作区。插件在入队和实际发送前都会核对来源，移除授权会拦截尚未发出的新话题。重载插件后重新打开会话，刷新可用工具。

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

私聊和群话题的答复只显示正文。Agent 和工作区信息保留在本机回执中。卡片失效或因格式、长度被明确拒收时，改发富文本，富文本仍被明确拒收时改用纯文本。同一分段沿用原话题和去重标识。含飞书 @ 标签示例的内容按字面展示，主动评审请求及其工具回复继续使用文本消息。

普通连通测试引导 Agent 简短确认，省略例行的“未执行其他操作”说明，不裁剪实际答复。回复这条消息会返回原 Agent；新发一条非回复消息走默认 Agent。Bridge 状态通知单独标识，不冒充 Agent 答复。原 Agent 已归档、删除或不再获授权时明确失败，不改投默认 Agent、不创建替代会话；无法确认来源的历史回复同样不猜测路由。

## 故障与恢复

出现 `paseo_terminal_persistence_failed` 时，检查本地存储和对应 Agent 的执行记录。插件会在核对该轮结果时重试写入。再次失败时将该轮标为结果未知，其他 Agent 继续运行。重新提交前先确认原任务是否完成。

- 设置页持续显示「等待重连」时，检查插件日志和主机连接。重载前先核对未完成任务的执行及投递情况。

- 把文字、图片或带图的富文本直接发给机器人，或在飞书选择「逐条转发」给机器人。不用 @，图文会发给私聊配置的现有 Paseo Agent；只对 `userIds` 中的真人启用图文转发。飞书的[消息资源接口](https://open.feishu.cn/document/server-docs/im-v1/message/get-2)不提供「合并转发」里的图片。合并转发时 Bridge 仍传递可读文字，遇到内嵌图片会提示逐条转发。
- 引用自己在同一私聊里发过的独立消息时，Bridge 会核对引用关系和发送者，再把可读图文交给原有 Agent。连续引用时，最多沿已登记的引用关系回溯八层，中间消息须为同一人发出的可读文字。已有会话沿用原消息绑定；未知来源的机器人消息、跨聊天消息和未绑定的旧话题回复不会改投默认 Agent。私聊完全不响应时，先运行「连接自检」，再检查是否有失败或未知的发件阻塞队列。
- SQLite 在 ACK 前持久化，目录 `0700`、数据库 `0600`。同一个 state 只能运行一个服务；状态库绑定应用、租户和主机身份。路由的群或 Agent 改变须使用新 route ID，不能把旧队列投递给新目标。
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

## 验证

提交改动前运行 `npm run format:check`、`npm run typecheck`、`npm run lint` 和 `npm run build`。类型检查覆盖插件运行代码。运行相关测试，例如 `node --import tsx --test test/tasks.test.ts`。请使用虚构的身份、项目和群名编写测试。

`npm test` 覆盖来源/目标授权、mention 注入边界、同毫秒顺序、幂等与崩溃状态、多段原子入队、运行中/待审批时继续转发、turn 关联及未知状态。实际运行验证与单测不同：飞书开通后，还需在指定群验证 @ 触发、原话题答复、准确 @ 目标成员、重复事件、未授权成员拒绝和断线重连。不要把本地 HTTP 模拟当成飞书线上验收。
