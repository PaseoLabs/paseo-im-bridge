# Connect a Feishu bot

[Back to Paseo IM Bridge](../README.md) · [Simplified Chinese](./feishu.zh-CN.md)

Use **Add connection** for each additional Feishu app on this host. Follow the [workspace and profile guide](../README.md#connect-another-bot). Verify every app separately. A profile belongs to Paseo, and each app has its own user IDs.

The first app keeps its original files. Additional apps use `config.json.connections/<id>/` next to the original configuration, each with its own `config.json`, `bridge.env` and `state/`. The terminal setup and optional compatibility server still target the original configuration. Private chat and group progress preferences apply across all connections on this host.

Start with a private chat and one dedicated agent. Once that works, add a group for project tasks or reviews. The bot receives events over a persistent connection, so you don't need a public webhook.

## 1. Create the app

For the [setup wizard](../README.md#install), request the first four scopes below. Reactions are optional. For groups also request the mention scope. Keep card callbacks off for basic use. The wizard discovers the chat, sender and tenant and writes the host files for you. Skip manual configuration and go to [verification](#3-verify-the-connection).

Choose the service domain where your organization registered the app.

| Developer console | `feishu.domain` |
| --- | --- |
| [Feishu](https://open.feishu.cn/app) | `feishu` (default) |
| [Lark](https://open.larksuite.com/app) | `lark` |

Create an internal app, enable the bot, and limit its availability to your intended users. Select a long connection for event delivery and subscribe to `im.message.receive_v1`. For [interactive choices](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions), also select a long connection under **Callbacks** and subscribe to `card.action.trigger`. Enable the scopes for the features you use. Publish your changes and get administrator approval.

| Capability | App scope |
| --- | --- |
| Send as the bot | `im:message:send_as_bot` |
| Verify reply targets and read message resources | `im:message:readonly` |
| Receive direct messages | `im:message.p2p_msg:readonly` |
| Update progress cards | `im:message:update` |
| Add reactions | `im:message.reactions:write_only` |
| Receive mentions in groups | `im:message.group_at_msg:readonly` |
| Follow a group thread without a new mention | `im:message.group_msg` |
| Receive mentions from other bots | `im:message.group_at_msg.include_bot:readonly` |
| Receive unmentioned replies from bots | `im:message.group_msg.include_bot:read` |
| Discover group bots | `im:chat.members:read` |
| Upload task files | `im:resource:upload` or `im:resource` |

Group-wide message access lets the app receive all group messages. Enable it only when you need follow-ups without a mention. For group use, add the bot to the target group and allow it to post.

## Source installation

For development or terminal setup, use a separate checkout. Skip the last command if you already installed from the registry. Keep the directory in place for a directory installation.

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
paseo plugin install "$PWD"
```

## Terminal setup

From a checkout with development dependencies installed, run `npm run setup` on the host. Keep the terminal open until publication is approved, then press Enter to generate the code. A code expires in five minutes. Confirm with `yes` only if you sent it. Install the directory or reload an existing installation with `paseo plugin reload im-bridge`. Do not start the terminal wizard and the page wizard together.

## Automatic group access

For an existing wizard setup, open **Edit connection**. To add groups from the terminal to an eligible single-owner bot, run `npm run setup:groups` in the checkout. This adds `groupDefaults` to the host configuration and saves the original as `config.json.before-groups`. Reload with `paseo plugin reload im-bridge`. Fresh installations can select the same options during setup.

Add the bot to a group and mention it in a new message. Automatic access handles the first question. If approval is required, open **Connections**, select **Approve** for the pending group and confirm. Mention the bot again to ask your question. New groups start in **Conversation mode**. New mentions share one session in that group and receive inline replies. Each mention waits for the previous turn. Existing groups keep topic mode, where a new mention opens a separate session. Change the switch for each group in **Connections**. Existing topics keep their bindings.

Mention the bot with `/task Review PR #123` in a new message for an independent topic. Only the initiator can continue or request a stop with `/stop`. Mention the bot on follow-ups unless you enabled `im:message.group_msg`. Mention the bot with `/help` for group commands. Use `/status` in a topic to check that task. In the main chat, `/status` and `/tasks` list your five most recent separate tasks in the group. The group can see these titles and replies. Status reflects the latest follow-up. **Replied** requires a Feishu receipt for every part. If delivery is unconfirmed, check Paseo before resubmitting. Other mentions in Conversation mode can continue.

Text and supported rich text work without a new worktree, file uploads or proactive posting. Disable a group in settings to stop new requests. Check existing work separately in Paseo.

For manual setup, set the top-level `groupDefaults` to an object with the verified `ownerId`, a visible project’s `workspaceId`, its absolute `cwd` and a boolean `requireConfirmation`. The default `access` is `owner`. Use `members` with an explicit `memberIds` list for trusted users. With `all`, only the owner can introduce the bot, then any human member can ask. Replies are visible to everyone. Changes to the workspace or membership require fresh approval. Explicit routes take precedence. Removing defaults disables automatic access.

## 2. Configure the host manually

On the Paseo host, copy [config.example.json](../config.example.json) into `~/.config/paseo-im-bridge/config.json`. Create `bridge.env` alongside it. Limit both files to their owner with mode `600`.

- In `config.json`, set the app ID, tenant key and service domain. Use the same app's developer console to verify the chat ID and each authorized user's Open ID. IDs from another app may differ.
- Set `paseo.serverId` from `$PASEO_HOME/server-id`, normally `~/.paseo/server-id`. Set the route's `agent.agentId` to the full ID of the dedicated Paseo agent.
- In `bridge.env`, set `FEISHU_APP_SECRET` to the app secret. If Paseo requires a password, set `paseo.passwordEnv` to the name of another variable in that file. Keep credentials out of Git.

For a different config path, set `PASEO_IM_BRIDGE_CONFIG` in the host environment. When the default file is absent, the plugin also checks `~/.config/paseo-feishu-bridge/config.json`.

**Access and privacy.** Only authorize senders you trust with the agent's existing permissions. Messages and attachments may reach the configured model provider. The local SQLite database retains message text and conversation mappings without automatic expiry. Use separate low-privilege accounts or containers for independent trust boundaries. Requests that cannot be verified in chat stay in Paseo.

## 3. Verify the connection

If the host disconnects during verification, keep the wizard open. After two automatic retries, choose **Retry** to check the same session. If the session has expired, reconnect with the App Secret. An already published Feishu app does not need to be published again unless its settings changed.

After [installing the plugin](../README.md#install), use the default plugin ID. Reload after changing the configuration.

```sh
paseo plugin reload im-bridge
paseo plugin ls im-bridge
paseo plugin logs im-bridge
```

Open **IM Bridge → Settings → Connections** and choose **Check connection**. It checks the current host, event connection, bot identity and app permissions. It also checks fixed sessions and a shared group workspace when configured. The check cannot verify event or card callback subscriptions. An **Unverified** result means the check could not confirm the state. For **Needs attention**, follow the hint, publish any Feishu permission changes, then check again.

The check sends no messages and cannot verify event subscriptions or app publication. If replies are missing, confirm that the published app subscribes to `im.message.receive_v1`. Send a new message from an authorized account or mention the bot in a new group topic.

For read-only diagnostics, build the optional CLI from the checkout. The first command after the build verifies host identity and credential loading. The second checks app permissions and group bots.

```sh
npm run build
node dist/cli.js doctor
node --env-file="$HOME/.config/paseo-im-bridge/bridge.env" dist/cli.js inspect-feishu
```

## Find and resume workspaces

Workspace routing is off by default. Enable it on an existing route and reload the plugin. Start with one trusted user and one test project.

For a private chat, add this field to the `personal` route with a single authorized user, an existing default agent and no additional bots. Use an ID from `paseo project ls --json`. Choose a provider and permission mode available on this host.

```json
{
  "workspaceRouting": {
    "projectIds": ["prj_REPLACE"],
    "provider": "codex",
    "modeId": "auto"
  }
}
```

You can add `"projectAliases": {"prj_REPLACE": ["Shop", "Enterprise"]}` inside `workspaceRouting`. Try `/workspaces Shop` or `/resume Shop Redis, check memory usage`. A leading alias narrows the search to the mapped projects. It never grants access. Any remaining ambiguity requires a choice. Reload after edits and request fresh choices.

For Codex hosts that offer `auto-review`, set `workspaceRouting.modeId` to `"auto-review"` to send eligible requests to Codex for review. The workspace sandbox stays in place. Some requests can still need your decision. This setting applies at creation. Change an existing agent’s mode in Paseo.

Using `"all"` instead of the array explicitly grants access to current and future projects, including permission to start agents. A private conversation gets a dedicated agent in the selected workspace. It shares files with other sessions but does not import their transcripts.

For a group task route, add `"workspaceRouting": true` alongside `tasks`. Mention the bot in a new thread. Results include only tasks you started in that group for projects still on the route. The group can see the returned titles and branches. Only the initiating user can direct the resumed thread.

| Message | Action |
| --- | --- |
| `/projects` | Count visible active workspaces by project |
| `/workspaces Redis` | Find up to eight matches by workspace, branch or project |
| `/recent` | List previously used workspaces by the latest completed turn on this route |
| `/resume Redis, check memory usage` | Continue a unique match or request a choice |
| `/choose 2` | Pick the second original candidate within ten minutes. Stay in the same group thread. |
| `/resume #12345678` | Use the short code shown in a listing |
| `/resume` | Continue the most recent completed workspace task |

In private chats, use `/resume NAME` to target a workspace. A Chinese continuation instruction without a space before the verb stays with the current agent. Existing threads keep their bindings. In a new group thread, use `/resume` followed by a full GitHub PR link to find a previous task agent. Regular messages retain their existing routes.

Lookups read metadata without starting an agent. Internal, background and archiving workspaces are excluded. Task bindings, request references and candidate IDs persist locally in SQLite. Removing permission or losing a target does not redirect the request. Disabling routing leaves existing records on disk.

## Private assistant

Enable this optional feature on a single-owner private route with no other bots or outbound senders. For a local host, replace the example `personal` route with the following route. Set a fresh route ID if you change the default agent. Use a restricted provider mode and start with one project.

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

The first ordinary message creates a dedicated Paseo workspace and agent. Reloads reuse them. Idle time requires no model calls. To select a dedicated agent yourself, use `"assistant": "existing"` and add `"agent": {"kind":"existing","agentId":"REPLACE"}`. Its existing history stays available. Use a separate workspace and never share that agent with another route or person.

The following private assistant options are independent and off by default. Set them inside `workspaceRouting`. They work with automatic routing disabled.

| Option | What it does |
| --- | --- |
| `"reviewLogin": "your-github-login"` | Send `/reviews` in a new DM to see up to ten recently updated open PRs requesting your personal review. The plugin runs a fixed read-only GitHub.com query using the host’s authenticated `gh`. It checks the returned login before showing titles and links. Team-only requests are excluded. |
| `"autoApproveTools": ["feishu_check_updates", "progress_start", "progress_ticker", "progress_finish"]` | Allow listed Codex requests once per verified tool call. Remove any entries you want to review yourself. The list cannot include shell commands, file edits or message sends. |
| `"approvalCards": true` | Show supported Codex command and MCP requests on the private progress card. Enable `card.action.trigger` as described above. Only the owner can allow once or deny. |

Cards can display commands, paths and tool arguments in Feishu. Enable them only in a trusted DM. Requests without a unique match or a complete preview, including likely credentials, stay in Paseo. Buttons expire after ten minutes and become invalid on reload. Each click is checked against the live request. These options only handle requests raised by the provider. They add no restrictions to a Full Access agent.

Set `"autoRoute": true` inside the private assistant’s `workspaceRouting` to delegate a clear request without a confirmation code. The selected workspace’s dedicated agent receives the current text and, when needed, one earlier question from the same thread. Follow-ups in that thread stay with the agent. If the destination is ambiguous, tap a task on the card within ten minutes. Only the sender can choose. A newer message in that thread invalidates the card. You can also clarify in a reply. Tool approvals remain separate.

With automatic routing, start a new question with a familiar workspace title to reach its private agent directly. The title must identify one workspace you’ve used in private or have eligible answers in.

To include past answers, add `"historyRoutes": ["team-review"]` to the same policy, using your task group’s route ID. This is off by default. The private agent can receive up to four relevant excerpts from answers to your own text questions in that project and workspace. Both routes must authorize you. Only single-message answers with a delivery receipt qualify. Removing the setting stops new excerpts. Prior prompts remain in the agent’s history.

By default, reply with the displayed code and choice, for example `/confirm 1234abcd 1`, within ten minutes. Both modes support `/resume #12345678` to target a workspace. Send `/assistant summarize the latest results` as a new message to reach the assistant while a task is running.

### Background tasks

Send `/bg Redis investigation: check retry tests` in a new DM. Use the full workspace name, a project name or alias, or a workspace code. A single match starts immediately. For multiple matches, enable `card.action.trigger` and tap one of the eight most recent matches within ten minutes.

Reply in the task thread to add instructions or stop work. New standalone messages stay separate from the background task. Send `/tasks` for active and recent requests. Background work uses the workspace’s approval settings and works with automatic routing off.

### Private memory

| Command | Saved information |
| --- | --- |
| `/prefer Answer in English` | Personal preference |
| `/remember Planning is on Mondays` | Long-term fact |
| `/project Payments: Test in staging first` | Decision by project name or alias |
| `/note Redis investigation: Retry tests passed` | Summary by workspace name |
| `/memory Payments staging` | Search visible names, aliases and notes for all keywords |
| `/memory` and `/forget <entry ID>` | List up to 20 entries per page or remove one. Follow the next-page prompt for more. |

For duplicate names, use a code from `/workspaces` with `/project #12345678 Decision` or `/note #12345678 Summary`. Send one line per entry, up to 400 characters. Keep secrets out. The private directory under `stateDir/assistants/` holds `AGENTS.md`, `USER.md`, `MEMORY.md`, `projects/` and `notes/`. Selecting an existing agent leaves its workspace files alone.

The bridge ranks workspaces and notes by relevance to the question. The assistant receives up to 120 permitted workspaces, 40 entries and 12 recent task states. Status and summary questions can include the first 320 characters of results already delivered to this owner in this chat. The bridge leaves this context out of group and project prompts. Removing a note or changing access leaves prior messages, model history and delivery records intact. Route permissions do not sandbox the provider's tools. To retire an assistant, remove its route and reload. Use a different agent and route ID for a new owner.

## Group tasks

Use the `team-review` route in the [advanced example](./config.advanced.example.json). Set `chatId`, add authorized task initiators to `userIds`, and register each repository under `tasks.projects` with its project ID from `paseo project ls --json`. Use a unique route ID when changing the destination chat or agent.

**Upgrade note.** New group posts from Paseo are disabled by default, including on existing routes with `reviewers`. To allow a workspace to start a thread, add `"proactiveWorkspaceIds": ["wks_REPLACE"]` beside `reviewers` on that group. Use the full Paseo workspace ID. List only workspaces whose agents you trust. Reopen sessions after reloading the plugin to refresh their tools.

The plugin checks the caller when accepting a post and again before delivery. Removing a workspace blocks pending new posts. Existing thread replies and attachments still require the owning agent. External CLI and MCP credentials use the separate `senders` list.

- Mention the bot with a project name or a GitHub pull request. A registered PR selects its own repository and worktree. The optional `gh` lookup uses the host's GitHub account to fetch a title.
- Use `aliases` for component names and `coordinationProject` for work spanning related repositories. If the target is unclear, reply with a project or PR link in the same thread.
- Follow up without another mention in an authorized thread. Members in `people` may join assigned tasks. Send `/stop` by itself to request a stop at the next checkpoint. Already running commands may finish.
- Share up to four images totaling 4 MiB or one supported file up to 10 MiB. Ask for a specific output from the task worktree to receive it in the thread. Outgoing files are limited to 30 MiB and require Python 3.8+ at `/usr/bin/python3`.

## Manage separate tasks

Task management requires a connected host with agent queues and session restoration. Open **Connections** and expand **Manage separate tasks** under the chat that received a `/task` request. Check each topic ID, time and session before selecting one or more agents. Choose **Archive selection** and confirm within five minutes. Refresh for the next ten.

Only idle agents with confirmed replies are eligible. The bridge skips active work, pending approvals, queued messages, uncertain deliveries and agents with unarchived children. It checks again at confirmation. Avoid starting work in the selected sessions while confirming. There is no automatic cleanup.

An archive hides the session on all devices and removes the topic from the task list. Its history, files and binding stay intact. Restore the original agent in Paseo and reply in the original topic to continue. Messages sent while archived are never resubmitted.

## Task status language

New bots use the language of the wizard at first setup for task status, permissions and retry notices. To change it, set `IM_BRIDGE_BOT_LANGUAGE=en` or `IM_BRIDGE_BOT_LANGUAGE=zh` in the host's private `bridge.env`, then run `paseo plugin reload im-bridge`. Existing installations default to Chinese. This setting does not translate agent output, task titles or experimental commands.

## Replies and progress

In individual DMs or a dedicated owner DM with authorized workspace routing, send `/task Review PR #123` as a new text message. The agent starts with fresh context in the same workspace. Codex requests read-only access and OMP uses Ask. Include the target in the task. Reply in the topic to continue, check `/status` or retrieve its latest `/result`. Ordinary messages still reach your usual agent. Nested tasks are unsupported. Changing group confirmation or other members preserves your individual DM and tasks. Removing your access or changing the shared workspace or profile ends the binding. If Bridge cannot identify an old topic, start a new message and include the context.

In a single-owner private chat, send a command on its own. Bridge answers from this chat's records even while the agent is busy. These queries do not start a model turn or change the task.

| Command | What you get |
| --- | --- |
| `/help` | Shortcuts for this chat |
| `/status` | Current work, progress when enabled, and queue count |
| `/tasks` | Active and recent requests, five per page. Follow-ups share one row with the latest request ID and the original topic ID used for archiving |
| `/queue` | Pending requests, oldest first |
| `/result` | The latest finished request's reply, if confirmed |

Start with `/help`. The help, status, task and queue cards support navigation in place. The status card offers a stop request when it can identify one running task. Confirm within 60 seconds. A changed task or a plugin reload invalidates the confirmation. The agent processes the request at a checkpoint.

Buttons require the `card.action.trigger` callback and `im:message:update` for edits. You can still type the commands without callbacks. The **Last result** button and `/result` send a separate reply.

Copy a request ID from `/tasks` to read a particular reply with `/result #1234abcd`. For a long answer, follow the next-part command at the end. If delivery of any part is uncertain, check Paseo. Bridge never fetches a substitute from the agent's conversation. Use `/stop` to request a stop.

When a dedicated private agent is busy, ask a separate question in the same chat. Use `/ask Is the migration compatible?` to make that intent explicit. A question can receive its own short reply when the agent checks for updates. Otherwise it waits for a separate turn on the same agent after the original task succeeds. Instructions that change the task and stop requests still follow the original task. If the outcome is uncertain, check Paseo before resubmitting.

A reaction acknowledges the request. Short tasks reply directly. After ten seconds, an active private request or group task gets a progress card. Private replies arrive as separate text or rich-text messages. After Feishu acknowledges every part, the private progress card shows completion and can keep public steps in a collapsed section. Group tasks still update the card with the answer. Group and workspace tasks keep their threads.

**Private chat progress** is on by default. **Group chat progress** is off. Upgrading copies an explicitly saved status-only preference to both settings. Progress can show a short public milestone, up to six checklist items, or recent tool categories. Only updates marked for Feishu are eligible as interim text. Group members can see details when enabled. Set `tasks.progress` to `false` to hide details for a specific group. Set `tasks.reactions` to `false` to disable group reactions independently.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No reply | Check the app release, event subscription, tenant, chat and sender IDs. Look for `message_ignored` in the plugin log. |
| Missing reactions or card updates | Verify reaction and message update permissions before resubmitting work. |
| Waiting to reconnect | Check host connectivity. |
| `paseo_terminal_persistence_failed` | Check storage and the affected turn in Paseo. If the second write also fails, its result is unconfirmed. Check the original task before submitting it again. |
| Workspace creation failed | Run `gh repo view` in the target checkout and check whether a worktree or agent already exists. |
| Unknown delivery | Verify the original thread and the Paseo session before retrying. A missing acknowledgment can mean the operation already succeeded. |

Only a `sent` receipt with a message ID confirms delivery. Avoid clearing the state directory. It contains duplicate protection and outstanding delivery records. Before upgrading, drain active work, back up the configuration and state, and stop any legacy bridge using the same app.
