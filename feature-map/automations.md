# Automations

An automation runs a saved prompt with the owner's chosen agent and personal execution settings.
Run now works while the schedule is paused.

## Sub-features

- `prefill` uses project defaults until you choose an agent.
- `execution` inherits harness, account, model, reasoning, speed and permissions from the agent unless overridden.
- `review` blocks broader unattended access until you approve it.
- `schedule` controls missed runs, pause and manual runs.
- `connectors` grants selected tools access to managed accounts.

## How to get to it (user POV)

Open Automations from the sidebar, the command palette or `/tasks` on desktop or mobile.
Choose New automation or open an existing row’s menu for Edit and Run now.
In Settings → Customize → Custom agents, open the agent and choose My execution defaults to change what an automation inherits.

## Driving it with the repro environment

Preconditions: use an isolated account and test host with a scripted provider.
Enable [persistent scheduling](../omnigent/server/scheduled/README.md#switching-schedulers) before testing missed runs.
Use a task seeded paused for manual runs.

1. Open Automations and choose New automation.
2. Select a project with an agent and a working directory.
   Check that both choices appear in the form.
3. Switch projects, then clear the project.
   Untouched fields should follow the selected project and return to defaults when cleared.
4. Choose an agent explicitly and change the project again.
   The chosen agent should remain selected.
5. Check that After downtime starts at Skip missed runs.
   Allow one catch-up within an hour, save and reopen the automation to verify the choice.
6. Open Execution settings and change one field, such as reasoning.
   The other fields should stay on Inherit and follow the agent's defaults.
   Broader permissions ask for confirmation, also when only the agent's defaults became broader.
   Such an automation records a failed run until you open it, review the permissions and save.
   Editing a custom agent’s files also requires fresh approval for an elevated run, even if its name and permission mode stay the same.
   Older elevated custom tasks without a recorded revision need review once.
   Changing additional directories also requires fresh approval for an elevated run.
   Check that a restricted task still runs and that updating a built-in agent leaves approvals intact.
7. Pause the automation and choose Run now on a harmless prompt.
   Check for one new session and a paused schedule.
   A competing run should report a conflict while the first is active.

### Review a paused automation

Use `tests/e2e_ui/scheduled/test_custom_agent_reapproval.py::test_paused_custom_automation_requires_fresh_consent` with a matching built SPA, Chromium, Codex and tmux.
This test owns its server, host and provider and never arms a timer.

1. Change an elevated custom agent’s description after approving a paused automation that inherits its permissions.
2. Choose Run now and inspect the task’s run history at `GET /v1/scheduled-tasks/<id>/runs`.
   Expect `permission_confirmation_required` without a session or prompt delivery.
3. Edit the automation and save without changing its overrides.
   Cancel the permission review and verify the task still needs consent.
4. Save again, review the current mode and choose Allow and save.
   Run now should get one reply and leave the task paused.

For desktop and phone picker checks use `tests/browser_ui/chat/test_unified_targets.py`.
For host launch and resume use `tests/e2e/test_custom_agent_execution_defaults.py::test_custom_defaults_survive_runner_relaunch`.
For delegated workers and a second user reusing a shared agent use `tests/server/integration/test_custom_agent_defaults.py`.

### Managed connector accounts

1. Connect a test account in Vault and allow one tool without limiting it to a specific chat.
2. Choose a matching host and agent in New automation.
   The eligible account should be off initially.
3. Select the account and save.
   The server can use its approved tools while the browser is closed.
   Private login and key items never appear here.
4. Change the tool permissions or reconnect the account.
   Run now should record a failed start without sending the prompt.
   Edit the automation, remove the unavailable selection and review its replacement before saving.

## Gotchas

New chat defaults and Last used do not change a task’s inherited fields.
An unavailable machine link blocks a saved account choice.
The synthetic provider verifies saved speed and fallback, not paid Fast service.
Only the task owner’s settings apply when reusing another person’s agent.

A saved private login or key does not grant recurring access to an automation.
Use a managed connector account for unattended access.
