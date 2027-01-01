<img src="./assets/icon.png" width="80" alt="IM Bridge" />

# Paseo IM Bridge

**English** · [Simplified Chinese](./README.zh-CN.md)

Talk to a [Paseo](https://paseo.sh) agent in Feishu. Message your bot privately or mention it in a group. Replies stay in the original chat.

Connect several dedicated Feishu apps to one Paseo host. Each connection has its own credentials, permissions and message history. The same bot can handle private messages and mentions in multiple groups. No separate skill, MCP server or public webhook is needed. Settings follow the Paseo app language (Chinese or English). The terminal wizard follows your locale (Chinese or English). For new connections, [task status messages](./docs/feishu.md#task-status-language) use the language of the setup wizard. Existing bots keep Chinese.

## Install

Use Paseo 0.22.4+ and Node.js 22.13+. The in-app wizard expects a local, passwordless Paseo host. For Lark, password-protected hosts or custom routing, see [manual setup](./docs/feishu.md#2-configure-the-host-manually).

1. Review [permissions and storage](./SECURITY.md). Trusted plugins run with your host account's permissions. On the intended host, turn on **Settings → Plugins → Enable plugins**.
2. Install [IM Bridge from the plugin registry](https://paseo.sh/plugins/paseolabs/im-bridge) on that host. For development, see [source installation](./docs/feishu.md#source-installation).

```sh
paseo plugin add paseolabs/im-bridge
```

3. Open **Plugins → IM Bridge → Settings**. Review the plugin trust prompt, then choose **Connect Feishu**. On a shared or untrusted connection, use the [host terminal instead](./docs/feishu.md#terminal-setup).
4. Create a [dedicated internal app](https://open.feishu.cn/app), enable the bot and restrict it to yourself. Grant the [required permissions](./docs/feishu.md#1-create-the-app). Enter its App ID and App Secret and choose **Start connection**. Do not reuse a bot connected to another service.
5. Keep the page open or choose **Continue later** on the same client. Return within 30 minutes. Restarting the client or host ends the local draft. In Feishu, enable long connections and subscribe to `im.message.receive_v1`. For card buttons, also select long connections under **Callback Configuration** and subscribe to `card.action.trigger`. Grant `im:message:update` for in-place updates. Text commands work without callbacks. Publish the app. After approval, generate a code and send it **privately** to your bot within five minutes. This also verifies a groups-only setup. The bot does not reply to the code.
6. Choose a dedicated owner session or individual DMs. Pick a workspace for individual DMs and groups. Review the permissions and confirm only if you sent the code. Once you see **Connected**, choose **Check connection** to verify permissions and linked destinations. The check sends no messages. Send a new message in Feishu to confirm you get a reply.

<img src="./docs/images/connections-en.png" width="360" alt="Connection settings with example data" />

## Connect another bot

In **Settings → Add connection**, verify a different Feishu app. Choose its workspace and agent profile. For example, a support bot and a reviewer can work in the same project with different instructions. Select a bot to check, edit or disable it. Disable a wizard-managed connection before removing it.

**Individual DMs** gives each allowed user a separate session. Leave additional users empty for owner-only access. To invite colleagues, include them in the Feishu app's availability and enter their Open IDs for **that app**. These users can also introduce the bot to groups when group access is on. Keep group approval enabled. A linked existing session stays private to the verified owner.

## Use the bot in groups

Choose **Edit connection → Group chats** and select an existing workspace safe to share. Set up the chosen provider on the host. Invite the bot to a group and mention it in a new message. Leave approval on to review each new group in settings, then ask again. Turn approval off to accept your first mention immediately.

Only you can ask by default. **Everyone in the group sees the answers.** New groups share one conversation per group. Mention the bot with `/task Review PR #123` for an independent topic. Existing groups keep topic mode. Change **Conversation mode** in each group’s settings. All sessions in a workspace share files. Changing the workspace or policy, or turning groups off and back on, requires approval again. You can disable or restore individual groups. [Manual rules](./docs/feishu.md#automatic-group-access) take precedence.

## Which model answers?

A linked existing session uses the model and reasoning level of the session you select. To change them, open that session in Paseo.

For individual DMs and groups, a Codex or OMP profile supplies the provider, model, reasoning level and system prompt. The bridge sets Codex to read-only or OMP to Ask. It ignores the profile's permission mode and provider options. OMP Ask requires approvals and does not provide filesystem isolation. Review all host tools before sharing. If the selected profile changes or disappears, select a profile again in settings.

With the default role, the wizard uses Codex without specifying a model or reasoning level. Paseo uses the default model in the workspace’s Codex catalog, or the first listed model if none is marked as default. Follow-ups reuse the topic’s session.

## Find a session

Open **Plugins → IM Bridge → Settings**. Expand **Recent activity** under a chat to see up to ten recent events. Choose **Open session** on a linked event. The list shows local time, direction and status without showing message text or sender names. Choose **Refresh** to update it.

If private replies stop, choose **Check connection**. When the linked session is archived, verify its name and short ID before choosing **Unarchive…** and confirming. This restores access for authorized senders. The bridge checks again without replaying messages. If the button is unavailable, open the archived agent in Paseo. Send a new message in Feishu to test delivery.

## Edit a connection

The editor handles wizard-created connections. Advanced and legacy configurations stay file-managed. Before switching a private session, wait for open tasks to finish. The new session gets a separate binding. The first edit saves the original configuration as `config.json.before-edit`.

## Upgrade or uninstall

Wait for tasks and deliveries to finish. Run `paseo plugin ls im-bridge` to check the installation source. Disable the plugin with `paseo plugin disable im-bridge` and back up its configuration, credentials and state together.

**Registry installation.** Run `paseo plugin update im-bridge` to get the latest reviewed revision. Re-enable it with `paseo plugin enable im-bridge` and check the connection. A new GitHub release may still be awaiting registry review.

**Directory installation.** In a clean checkout, run `git fetch origin`, `git switch main` and `git merge --ff-only origin/main`. This also moves a beta or RC installation to the main branch. Review the changes, then run `npm ci --ignore-scripts` and `paseo plugin enable im-bridge`. Check the connection before resuming. Use the [rollback guide](./SECURITY.md#disconnect-or-roll-back) if needed.

To uninstall, disable the plugin, run `paseo plugin remove im-bridge` and revoke the bot in Feishu. Paseo removes managed plugin files. Your own source checkout and external configuration remain. Protect `~/.config/paseo-im-bridge/` or the legacy `~/.config/paseo-feishu-bridge/` directory. Deleting the database removes message history and duplicate protection.

[Advanced and experimental features](./docs/roadmap.md) · [Report a problem](https://github.com/PaseoLabs/paseo-im-bridge/issues/new?template=bug_report.md) · [Contributing](./CONTRIBUTING.md) · [MIT license](./LICENSE) · [Changelog](./CHANGELOG.md)
