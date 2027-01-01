# Connect a Feishu bot

[Back to Paseo IM Bridge](../README.md) · [Simplified Chinese](./feishu.zh-CN.md)

Use **Add connection** for each additional Feishu app on this host. Follow the [workspace and profile guide](../README.md#connect-another-bot). Verify every app separately. A profile belongs to Paseo, and each app has its own user IDs.

The first app keeps its original files. Additional apps use `config.json.connections/<id>/` next to the original configuration, each with its own `config.json`, `bridge.env` and `state/`. Private chat and group progress preferences apply across all connections on this host.

Start with a private chat and one dedicated agent. Once that works, add a group for project tasks or reviews. The bot receives events over a persistent connection, so you don't need a public webhook.

## 1. Create the app

For the [setup wizard](../README.md#install), request the first four scopes below. Reactions are optional. For groups also request the mention scope. Keep card callbacks off for basic use. The wizard discovers the chat, sender and tenant and writes the host files for you. Skip manual configuration and go to [verification](#3-verify-the-connection).

Choose the service domain where your organization registered the app.

| Developer console | `feishu.domain` |
| --- | --- |
| [Feishu](https://open.feishu.cn/app) | `feishu` (default) |
| [Lark](https://open.larksuite.com/app) | `lark` |

Create an internal app, enable the bot, and limit its availability to your intended users. Start the connection in IM Bridge before saving the subscription in Feishu. Select a long connection for event delivery and subscribe to `im.message.receive_v1`. For [interactive choices](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions), also select a long connection under **Callbacks** and subscribe to `card.action.trigger`. Enable the scopes for the features you use. Publish your changes and get administrator approval. If the published app already has the subscriptions and scopes it needs, send the verification code directly.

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

For development, use a separate checkout. Skip the last command if you already installed from the registry. Keep the directory in place for a directory installation.

```sh
git clone https://github.com/PaseoLabs/paseo-im-bridge.git
cd paseo-im-bridge
npm ci --ignore-scripts
paseo plugin install "$PWD"
```

## Automatic group access

Choose a workspace suitable for sharing when you connect the bot. For a connection created in Paseo, open **Edit connection** to enable groups later.

Add the bot to a group and mention it in a new message. Automatic access handles the first question. If approval is required, open **Connections**, select **Approve** for the pending group and confirm. Mention the bot again to ask your question. Ordinary mentions share one session per group. The bot handles them in order and replies inline.

Mention the bot with `/task Review PR #123` in a new message for an independent topic. Only the initiator can continue or request a stop with `/stop`. Mention the bot on follow-ups unless you enabled `im:message.group_msg`.

- Mention the bot with `/status` in the main chat to check your last ordinary question. The reply includes a reference and status and omits the question text.
- In a separate task topic, `/status` checks that task. Use `/tasks` to list your last five separate tasks. The group can see these titles.
- **Replied** requires a Feishu receipt for every part. If the outcome is uncertain, ask the bot owner to check before resubmitting. The owner can match the request reference and time under **Connections → Show issues** or **Recent activity** for that chat and open the original session when available.

Text and supported rich text work without a new worktree, file uploads or proactive posting. Disable a group in settings to stop new requests. Check existing work separately in Paseo.

For manual setup, set the top-level `groupDefaults` to an object with the verified `ownerId`, a visible project’s `workspaceId`, its absolute `cwd` and a boolean `requireConfirmation`. The default `access` is `owner`. Use `members` with an explicit `memberIds` list for trusted users. With `all`, only the owner can introduce the bot, then any human member can ask. Replies are visible to everyone. Changes to the workspace or membership require fresh approval. Explicit routes take precedence. Removing defaults disables automatic access.

### Upgrading an existing connection

The plugin only opens the current database format. To move from **0.1.1**, use the [one-time export](./upgrade-0.1.1.mjs) in a separate 0.3.0 source checkout. For a different schema, keep the existing installation disabled until you verify a conversion for that version.

1. Finish pending tasks, deliveries, reviews and feedback. Disable the plugin. [Back up the entire installation](../SECURITY.md#disconnect-or-roll-back), including the database and any WAL files. Keep the old source and a separate copy of the backup for export.
2. Prepare a copy of `config.json` with a new, unused `stateDir` such as `./state-0.3.0` under the private configuration directory. Preserve bot, tenant, host and unchanged route IDs. Remove `port`, `paseo.pluginTokenFile`, route fields `senders`, `viewerTokenFile`, `assistant` and group `workspaceRouting`. Use a fresh agent and route ID for a former assistant. For dedicated DMs, keep only [the supported workspace fields](#authorize-separate-tasks-in-an-existing-private-chat).
3. In the 0.3.0 checkout, run the export with the backup database and prepared configuration paths. The parent of the new state directory must exist. No bot or host connection is needed.

```sh
npm ci --ignore-scripts
node --import tsx docs/upgrade-0.1.1.mjs /path/to/backup/state/bridge.sqlite /path/to/prepared/config.json
```

4. If the export fails, leave the new plugin disabled. Keep the old database intact. After success, place the prepared configuration and `bridge.env` in `~/.config/paseo-im-bridge/` with mode 600. Keep the same absolute destination for `stateDir` when moving the file. Enable one instance, check the connection and review pending groups. Previously active automatic groups need fresh approval to share a conversation. Blocked groups stay blocked.

Before new traffic, roll back by restoring the previous source, configuration and original database together. After new traffic, reconcile deliveries first. Never attach an existing bot to an empty database.

## 2. Configure the host manually

On the Paseo host, copy [config.example.json](../config.example.json) into `~/.config/paseo-im-bridge/config.json`. Create `bridge.env` alongside it. Limit both files to their owner with mode `600`.

- In `config.json`, set the app ID, tenant key and service domain. Use the same app's developer console to verify the chat ID and each authorized user's Open ID. IDs from another app may differ.
- Set `paseo.serverId` from `$PASEO_HOME/server-id`, normally `~/.paseo/server-id`. Set the route's `agent.agentId` to the full ID of the dedicated Paseo agent.
- In `bridge.env`, set `FEISHU_APP_SECRET` to the app secret. If Paseo requires a password, set `paseo.passwordEnv` to the name of another variable in that file. Keep credentials out of Git.

For a different config path, set `PASEO_IM_BRIDGE_CONFIG` in the host environment.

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

## Authorize separate tasks in an existing private chat

For a single-owner route with a dedicated existing agent and no other bots, add the following field to allow `/task` in the agent’s own workspace. Use a project ID from `paseo project ls --json` and a provider and permission mode available on this host. Reload the plugin after editing. To continue a task, reply in its original topic.

```json
{
  "workspaceRouting": {
    "projectIds": ["prj_REPLACE"],
    "provider": "codex",
    "modeId": "auto"
  }
}
```

Use a short project allowlist. The value `"all"` covers current and future projects. Each task starts with fresh conversation history and shares files with the original agent. Codex requests read-only access and OMP uses Ask. Handle tool permissions in Paseo.

## Group tasks

Use the `team-review` route in the [advanced example](./config.advanced.example.json). Set `chatId`, add authorized task initiators to `userIds`, and register each repository under `tasks.projects` with its project ID from `paseo project ls --json`. Use a unique route ID when changing the destination chat or agent.

**Upgrade note.** New group posts from Paseo are disabled by default, including on existing routes with `reviewers`. To allow a workspace to start a thread, add `"proactiveWorkspaceIds": ["wks_REPLACE"]` beside `reviewers` on that group. Use the full Paseo workspace ID. List only workspaces whose agents you trust. Reopen sessions after reloading the plugin to refresh their tools.

The plugin checks the caller when accepting a post and again before delivery. Removing a workspace blocks pending new posts. Existing thread replies and attachments still require the owning agent.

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

To change a running task, send a message such as “Hold off on sending it. Only run the tests.” In a DM with one ordinary task in progress, type directly in the main chat. Messages join that task in order, even when phrased as questions. For a separate task, reply in its topic. The agent can apply the change in the same turn when it calls `feishu_check_updates` between steps. A running command may finish first. Attachments, permission waits and updates the agent cannot read or verify in time can require another turn. Ordinary group mentions queue separately.

In a single-owner private chat, send a command on its own. Bridge answers queries from chat records even while the agent is busy. Unknown commands never start a task.

| Command | What you get |
| --- | --- |
| `/help` | Shortcuts for this chat |
| `/task description` | Start a separate topic when available |
| `/stop` | Request a stop in the current conversation |
| `/status` | Current work and available progress, followed by queued and submitting requests in arrival order, five per page |
| `/tasks` | Active and recent requests, five per page. Follow-ups share one row with the latest request ID and the original topic ID used for archiving |
| `/result` | The latest finished request's reply, if confirmed |

Start with `/help`. Switch between help, current status and task history on the same card. The status card offers a stop request when it can identify one running task. Confirm within 60 seconds. A changed task or a plugin reload invalidates the confirmation. The agent processes the request at a checkpoint.

Buttons require the `card.action.trigger` callback and `im:message:update` for edits. You can still type the commands without callbacks. The **Last result** button and `/result` send a separate reply.

Copy a request ID from `/tasks` to read a particular reply with `/result #1234abcd`. For a long answer, follow the next-part command at the end. If delivery of any part is uncertain, check Paseo. Bridge never fetches a substitute from the agent's conversation. Use `/stop` to request a stop.

For a separate read-only question while a dedicated private agent is busy, use the [explicit Chinese question prefix](./feishu.zh-CN.md#私聊任务和查询) in the same chat. A question can receive its own short reply when the agent checks for updates. Otherwise it waits for a separate turn on the same agent after the original task succeeds. Instructions that change the task and stop requests still follow the original task. If the outcome is uncertain, check Paseo before resubmitting.

A reaction acknowledges the request. Short tasks reply directly. After ten seconds, an active private request or group task gets a progress card. Private replies arrive as separate text or rich-text messages. After Feishu acknowledges every part, the private progress card shows completion and can keep public steps in a collapsed section. Group tasks still update the card with the answer. Group and workspace tasks keep their threads.

**Private chat progress** is on by default. **Group chat progress** is off. Progress can show a short public milestone, up to six checklist items, or recent tool categories. Only updates marked for Feishu are eligible as interim text. Group members can see details when enabled. Set `tasks.progress` to `false` to hide details for a specific group. Set `tasks.reactions` to `false` to disable group reactions independently.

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
