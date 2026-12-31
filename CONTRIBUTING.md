# Contributing

Start from the [installation guide](README.md). Use a separate test host and synthetic identities. Keep production configuration, logs and messages out of fixtures and issue reports. Report security concerns [privately](SECURITY.md#reporting).

For a bug, include the revision, Paseo version, platform, installation method, reproduction steps and expected result. Say whether you used a test bot or simulated events.

Run `npm ci --ignore-scripts`, `npm audit --audit-level=high`, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build`. Run the affected test file, for example `node --import tsx --test test/plugin.test.ts`. CI checks the full suite on Node 22 and 24.

For changes affecting chat access, cover denied senders, duplicate events and restart behavior. For settings changes, check compact and wide layouts, cancellation and existing installations. Describe any configuration migration and rollback in the pull request.
