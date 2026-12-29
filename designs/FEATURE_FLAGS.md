# Release feature flags
<!-- Modified for Triune. -->

Triune uses temporary, deployment-wide switches for feature rollouts.
Authorization and user preferences apply separately.

## Configuration

Set the comma-separated `TRIUNE_FEATURES` environment variable and restart or redeploy the server.
This example enables harness installation and disables automatic import review.

```bash
TRIUNE_FEATURES=harness_install,-import_review
```

Preview and production use the same source defaults for every omitted feature.
A name enables a feature and `-name` disables it.
Explicit disables win regardless of order.
Unknown names, including unknown negative overrides, fail startup.
Remove retired keys from server and host overrides before upgrading.
Replace the former `TRIUNE_HARNESS_INSTALL_ENABLED` switch with `TRIUNE_FEATURES=harness_install` to enable installation.
The server resolves the set once at startup and publishes frontend-visible values in `GET /v1/info` under `features`.
Reload the web app after a flag change because it caches server capabilities at page boot.

`triune/server/feature_flags.py` is the source of truth for known keys and
lifecycle metadata.

## Inventory

| Key | Default | Owner | Review by | Purpose |
| --- | --- | --- | --- | --- |
| `automations_v2` | Off | Server | 0.20.0 | Shared backend/UI rollout for automation improvements: scheduling, run management, execution targets and UI. Currently selects the DB scheduler instead of per-task timers and is exposed to the frontend. Requires claimed-run fire/recovery hooks and a transactional store; coordinated restart and startup draining are required when switching schedulers. See the [scheduler integration contract](../triune/server/scheduled/README.md). |
| `usage_page` | On | Web | 0.11.0 | Shows the Usage dashboard and sidebar link while leaving `GET /v1/usage` available independently. |
| `harness_install` | Off | Onboarding | 0.11.0 | Allows the web UI to install or configure supported harnesses on a connected host. |
| `canvas` | On | Web | 0.15.0 | Shows the Canvas sidebar link and `/canvas` routes for draggable session cards. |
| `custom_agents_settings_ui` | On | Web | 0.18.0 | Shows Custom agents in the sidebar and Settings when the server also advertises `agent_install`. |
| `sidebar_grouping_ui` | On | Web | 0.19.0 | Adds Grouping, Ordering and Show options, a Shared section and expanded session details. |
| `splittable_terminal_view_ui` | On | Web | 0.22.0 | Enables shell panes in the main agent terminal for desktop session owners. |
| `import_review` | On | Onboarding | 0.18.0 | Allows requested reviews and opens review automatically for an online host with nonempty inventory that this device has yet to review. |
| `workspace_content_search` | On | Web | 0.20.0 | Enables workspace content search and replacement through the runner or host. |
| `session_orchestration` | On | Server | 0.22.0 | Enables private owner messaging and independent workers without exposing the flag in `/v1/info`. |
| `claude_osc_status` | On | Runner | 0.20.0 | Uses Claude OSC 7501 reports for working status, with legacy file/pane fallback. Set on the host/runner; applies to newly launched Claude-native terminals after restart. Not exposed in `/v1/info`. |

At the review release, each flag must be removed by making the feature
unconditional, removing the feature, or moving a genuinely permanent operator
policy into normal server configuration.

Runner features use the same defaults and overrides, resolved once at resource-registry
startup. The host forwards `TRIUNE_FEATURES` to its runners, including through
the CLI's background daemon. Changing a remote server's environment alone does
not change a separate host's runners. Restart the host and affected runners
after changing their feature set; existing terminals keep their launch
configuration. See the [native-harness feature map](../feature-map/native-harnesses.md#driving-it-with-the-repro-environment)
for Claude working-status acceptance and kill-switch verification.

## Rollout and rollback

1. Deploy an immutable image with `-feature_name` in `TRIUNE_FEATURES` to
   explicitly disable the feature, including one that defaults on.
2. Remove that disable and add `feature_name` on one deployment, consistently
   across all replicas.
3. Verify `GET /v1/info`, then reload and exercise the gated UI.
4. Expand by deployment cohort.
5. Roll back with `-feature_name` and redeploy the same image. For runner
   features, apply the override to the host/runner environment, restart those
   processes, and launch fresh terminals.

The built-in server entrypoints do not yet supply the required execution/recovery
hooks. Enabling `automations_v2` there fails startup, even if only UI changes are
needed. A deployment wrapper must provide the hooks through `create_app()`.

Before enabling `automations_v2`, deploy the schema and updated code to every server replica. Older servers cannot read `starting` runs or preserve their cleanup records when deleting tasks.

Even with the flag off, an interrupted deletion can leave a hidden task row for
cleanup. During a mixed-version deployment, older replicas can still show and
edit that row until all replicas are upgraded.

Before disabling `automations_v2`, stop new dispatch and let existing startups
finish or complete recovery, including any required resource cleanup. Disabling
the flag stops startup recovery and deleted-task sweeps; clearing scheduling
cursors does not resolve unfinished runs or remove their retained task rows.
