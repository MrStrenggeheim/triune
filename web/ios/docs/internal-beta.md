# Internal TestFlight notes

Use the [release checklist](../RELEASE.md) to qualify the build and the server before inviting testers.
These draft fields describe the beta.
Enter the approved contact address, test accounts and server details privately in App Store Connect.

## Beta app description

Triune connects your iPhone or iPad to a Triune server you already use.
You can follow an agent’s work, open a file next to a conversation and review requests before the agent continues.
The server’s connected host runs your agents.

You need an existing account and the HTTPS address of a compatible server.
Review the server’s data-sharing notice before allowing chat.

## What to test

Use the sample workspace and test account provided for this beta.
Keep personal data and passwords out of messages, attachments and feedback.

1. Connect and sign in.
   Check the server name and the services that may receive your data.
2. Open Chats, search for a conversation and tap its title to open Views.
   On iPad, collapse and restore the sidebar.
3. Type a draft, open another chat and return.
   Check that your draft is still there.
4. Choose a model and reasoning level, then attach a sample file.
   Send one message and watch for one reply.
5. Scroll up while a reply is arriving.
   You should stay on the same line until you choose Jump to latest.
6. Select a passage and reply to it.
   In portrait, open a file below the conversation when Split Down is available.
7. Dismiss a sample approval and check that it is still pending.
   Review the target and decline the sample request.
8. Return to the app after locking the device and after switching networks.
   Look for missing drafts, duplicate messages and unexpected jumps.
9. Try larger text, dark appearance and VoiceOver.
   On iPad, repeat the editing steps with a hardware keyboard if available.

In TestFlight feedback include the device, OS version, steps, expected result and what happened.
Crop screenshots to remove private information.

## Internal release operator

- Use an [internal group](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) with manual build assignment.
- Check the exact processed version and build number, including its internal-only designation.
- Confirm the test device can reach the agreed server and that the [mobile profile](../../../docs/mobile-distribution.md#qualify-a-server) passes before inviting anyone.
- Record whether the affected screen was native or used the full web controls.
- Keep a second synthetic account available to check that drafts, prompts and notification taps cannot move between accounts.
- Expire a faulty build and verify that the previous server and client remain usable.
- Build a separate store-eligible archive before [external testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/).
  Supply the [review access notes](../../../deploy/mobile-review/reviewer-access.md) only after verifying the reviewer account.
