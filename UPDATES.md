# Release and update policy

This GitHub repository is the source of truth. The deployable package is the Telegram intake pilot; the worker and landing modules are not enabled by it.

Use protected or operator-managed `stable` as the promotion branch, and version tags for rollback. Promote only after the complete test suite, plugin lint, and package inspection pass. Never auto-deploy arbitrary main commits. Keep the SQLite queue and Gateway config outside the checkout; back them up before migrations.

After reviewing the source, install using the OpenClaw Git source selector `git:github.com/local-crypto/agent-factory-plugin@stable` with Gateway read access to this private repository. Use the operator's normal source confirmation. The tracked update command is `openclaw plugins update agent-factory-pilot`; preview using `--dry-run`. Follow the installed version's service-owner maintenance procedure, then verify plugin load and a Telegram task ID. An archive installation does not subscribe to GitHub changes.

For unattended updates, first prove install, update, queue continuity and rollback on the Gateway. Then have the service owner schedule only this plugin's tracked update, with backup, runtime verification and failure alerts. Do not auto-approve capability changes. No updater is enabled by this repository.
