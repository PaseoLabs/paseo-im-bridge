# Changes

## 0.1.0-rc.1

First source preview candidate. Install from a reviewed checkout using the [guide](README.md). There is no npm release.

- Verify one Feishu account by private message. Connect a dedicated Paseo session, share an existing workspace with groups, or use both.
- Invite the bot and mention it in a new message. By default, only the owner can ask and each new group requires approval. Group topics use separate read-only Codex sessions.
- Review access, edit wizard connections and check delivery issues in Paseo. Settings follow the app language. The terminal wizard supports English and Chinese.

### Upgrading from beta.2

No configuration or database migration is required. The language switch has moved out of the plugin. Change the app language in Paseo. Existing file-managed routes retain their permissions. Follow the [upgrade](README.md#upgrade-or-uninstall) and [rollback](SECURITY.md#disconnect-or-roll-back) steps before changing revisions.

### Preview limits

One dedicated Feishu app per host. Setup drafts expire and do not survive a client or host restart. Bot status messages are in Chinese. Advanced manual routing and Lark are outside the first preview's acceptance scope.
