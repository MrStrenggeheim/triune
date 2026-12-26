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
6. Open Execution settings and change one field, such as reasoning.
   The other fields should stay on Inherit and follow the agent's defaults.
   Broader permissions ask for confirmation, also when only the agent's defaults became broader.
   Such an automation records a failed run until you open it, review the permissions and save.
   Editing a custom agent’s files also requires fresh approval for an elevated run, even if its name and permission mode stay the same.
   Older elevated custom tasks without a recorded revision need review once.
   Check that a restricted task still runs and that updating a built-in agent leaves approvals intact.
7. Pause the automation and choose Run now on a harmless prompt.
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

## Private Vault items

A saved private login or key does not grant recurring access to an automation.
Use a managed connector account for unattended access.
