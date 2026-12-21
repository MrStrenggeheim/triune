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
