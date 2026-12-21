# Automations

Use an isolated account and a test host on desktop and mobile.
Enable [persistent scheduling](../omnigent/server/scheduled/README.md#switching-schedulers) before testing missed runs.

1. Open Automations and choose New automation.
2. Select a project with an agent and a working directory.
   Check that both choices appear in the form.
3. Switch projects, then clear the project.
   Untouched fields should follow the selected project and return to defaults when cleared.
4. Choose an agent explicitly and change the project again.
   The chosen agent should remain selected.
5. Check that After downtime starts at Skip missed runs.
   Allow one catch-up within an hour, save and reopen the automation to verify the choice.
6. Pause the automation and choose Run now on a harmless prompt.
   Check for one new session and a paused schedule.
   A competing run should report a conflict while the first is active.

## Managed connector accounts

1. Connect a test account in Vault and allow one tool without limiting it to a specific chat.
2. Choose a matching host and agent in New automation.
   The eligible account should be off initially.
3. Select the account and save.
   The server can use its approved tools while the browser is closed.
   Private login and key items never appear here.
4. Change the tool permissions or reconnect the account.
   Run now should record a failed start without sending the prompt.
   Edit the automation, remove the unavailable selection and review its replacement before saving.

## Vault commands

1. In Vault, unlock a disposable test item and grant one [fixed operation](../omnigent/server/vault_commands/README.md) to a saved automation.
2. Ask the automation to use `sys_vault_commands` and call `sys_vault_run` with the returned ID.
   Run now and a scheduled start use the same permission check.
3. Check that the selected operation appears only in the active run.
   Opening another chat or continuing a completed run grants no access.
4. Rename the automation and verify the binding still works.
   Change its prompt, timing, agent, model, tools or workspace and verify the owner must review the binding again.
5. Revoke the command in Vault.
   Future calls must stop before contacting the destination.
