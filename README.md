<img src="./assets/icon.png" width="80" alt="IM Bridge" />

# Paseo IM Bridge

**English** · [Simplified Chinese](./README.zh-CN.md)

Talk to a [Paseo](https://paseo.sh) agent in Feishu. Message your bot privately or mention it in a group. Replies stay in the original chat.

Connect several dedicated Feishu apps to one Paseo host. Each connection has its own credentials, permissions and message history. The same bot can handle private messages and mentions in multiple groups. No extra skill or public webhook is needed. Settings follow the Paseo app language (Chinese or English). For new connections, [task status messages](./docs/feishu.md#task-status-language) use the language of the setup wizard. Existing bots keep Chinese.

## Install

Use Paseo 0.22.4+ and Node.js 22.13+. The in-app wizard expects a local, passwordless Paseo host. For Lark, password-protected hosts or custom routing, see [manual setup](./docs/feishu.md#2-configure-the-host-manually).

1. Review [permissions and storage](./SECURITY.md). Trusted plugins run with your host account's permissions. On the intended host, turn on **Settings → Plugins → Enable plugins**.
2. Install [IM Bridge from the plugin registry](https://paseo.sh/plugins/paseolabs/im-bridge) on that host. For development, see [source installation](./docs/feishu.md#source-installation).

```sh
paseo plugin add paseolabs/im-bridge
```

3. Open **Plugins → IM Bridge → Settings**. Review the plugin trust prompt, then choose **Connect Feishu**. Enter credentials only on a trusted device over a protected connection, or [configure them on the host](./docs/feishu.md#2-configure-the-host-manually).
4. Create a [dedicated internal app](https://open.feishu.cn/app), enable the bot and restrict it to yourself. Grant the [required permissions](./docs/feishu.md#1-create-the-app). Enter its App ID and App Secret and choose **Start connection**. Do not reuse a bot connected to another service.
5. A code appears when the connection opens. **Already configured and published?** Send the code to your bot in a direct message within five minutes. **New app?** Open **Show Feishu setup steps**. Enable long connections and subscribe to `im.message.receive_v1`. For card buttons, also select long connections under **Callback Configuration** and subscribe to `card.action.trigger`. Grant `im:message:update` for in-place updates. Publish and wait for approval before sending the code. Generate another if it expires. Even groups-only setups require a private message. The bot does not reply to the code.

   While waiting for approval, you can leave this page and return on the same client within 30 minutes. Restarting the client or host ends setup.

6. Choose a dedicated owner session or individual DMs. Choose the workspace for individual DMs or the default for new groups. Review the permissions and confirm only if you sent the code. Once you see **Connected**, choose **Check connection** to verify permissions and linked destinations. The check sends no messages. Send a new message in Feishu to confirm you get a reply.

<img src="./docs/images/connections-en.png" width="360" alt="Connection settings with example data" />

## Connect another bot

In **Settings → Add bot**, verify a different Feishu app. Choose its workspace and agent profile. For example, a support bot and a reviewer can work in the same project with different instructions. Select a bot to check, edit or disable it. Disable a wizard-managed connection before removing it.

**Individual DMs** gives each allowed user a separate session. Leave additional users empty for owner-only access. To invite colleagues, include them in the Feishu app's availability and enter their Open IDs for **that app**. Keep group approval enabled to review who can ask in each group. A linked existing session stays private to the verified owner.

DMs support `/task Review PR #123` by default. A task starts in a separate topic in the current workspace. Follow up in that topic. Ordinary messages still go to your usual session.

## Use the bot in groups

Enable **Group chats** in **Bot settings**. Invite the bot and mention it in a new message. With approval on, the first mention only registers the group. In **Connections**, choose **Set up group**, check the workspace, profile and who can ask, then choose **Connect group**. Mention the bot again. If you opt into automatic access, an authorized first mention uses the defaults immediately.

Only you can ask by default. **Everyone in the group sees the answers.** Ordinary mentions share one conversation per group. Mention the bot with `/task Review PR #123` for an independent topic in that group’s workspace. Sessions in the same workspace share files. Open a group and choose **Edit group** to change it independently. Changing its workspace or profile starts a new session. [Manual rules](./docs/feishu.md#automatic-group-access) take precedence.

## Which model answers?

A linked existing session uses the model and reasoning level of the session you select. To change them, open that session in Paseo.

For individual DMs and groups, a Codex or OMP profile supplies the provider, model, reasoning level and system prompt. The bridge sets Codex to read-only or OMP to Ask. It ignores the profile's permission mode and provider options. OMP Ask requires approvals and does not provide filesystem isolation. Review all host tools before sharing. If the selected profile changes or disappears, select a profile again in settings.

With the default role, the wizard uses Codex without specifying a model or reasoning level. Paseo uses the default model in the workspace’s Codex catalog, or the first listed model if none is marked as default. Follow-ups reuse the topic’s session.

## Find a session

Under **Plugins → IM Bridge → Settings**, choose **Open session** next to the chat. Expand **Tasks and activity → Recent activity** under a chat to see up to ten recent events. Choose **Open session** on a linked event. The list shows local time, direction and status without showing message text or sender names. Choose **Refresh** to update it.

If private replies stop, choose **Check connection**. When the linked session is archived, verify its name and short ID before choosing **Unarchive…** and confirming. This restores access for authorized senders. The bridge checks again without replaying messages. If the button is unavailable, open the archived agent in Paseo. Send a new message in Feishu to test delivery.

## Edit a connection

Choose **Edit settings** to change the private session, shared workspace, profile or members. Edit multi-route configurations on the host. Before switching a private session, wait for open tasks to finish. The new session gets a separate binding. The first edit saves the original configuration as `config.json.before-edit`.

## Upgrade or uninstall

**Upgrading from 0.1.1?** Follow the [offline migration steps](./docs/feishu.md#upgrading-an-existing-connection) before enabling 0.3.0. Keep the previous installation and its data until you verify the new one.

Wait for tasks and deliveries to finish. Run `paseo plugin ls im-bridge` to check the installation source. Disable the plugin with `paseo plugin disable im-bridge` and back up its configuration, credentials and state together.

**Registry installation.** Run `paseo plugin update im-bridge` to get the latest reviewed revision. Re-enable it with `paseo plugin enable im-bridge` and check the connection. A new GitHub release may still be awaiting registry review.

**Directory installation.** In a clean checkout, run `git fetch origin`, `git switch main` and `git merge --ff-only origin/main`. This also moves a beta or RC installation to the main branch. Review the changes, then run `npm ci --ignore-scripts` and `paseo plugin enable im-bridge`. Check the connection before resuming. Use the [rollback guide](./SECURITY.md#disconnect-or-roll-back) if needed.

To uninstall, disable the plugin, run `paseo plugin remove im-bridge` and revoke the bot in Feishu. Paseo removes managed plugin files. Your own source checkout and external configuration remain. Protect `~/.config/paseo-im-bridge/` directory. Deleting the database removes message history and duplicate protection.

[Advanced and experimental features](./docs/roadmap.md) · [Report a problem](https://github.com/PaseoLabs/paseo-im-bridge/issues/new?template=bug_report.md) · [Contributing](./CONTRIBUTING.md) · [MIT license](./LICENSE) · [Changelog](./CHANGELOG.md)
