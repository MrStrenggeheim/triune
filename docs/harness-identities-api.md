# Harness identity API

A Triune user can label machine logins and named profiles across personal hosts for one harness, either `codex-native` or `claude-native`.
Every login stays on its execution host under its harness.
To name a machine login at sign-in, send `"account_id": null` with the chosen identity name.
This saves metadata only and creates no runtime binding.
Unlinked profiles remain usable.

## Identity metadata

All successful requests below return HTTP 200 with the authenticated user's full list in the current workspace.
An empty list is `{"identities":[]}`.

```json
{
  "identities": [{
    "id": "11111111111111111111111111111111",
    "name": "Team",
    "harness": "codex-native",
    "preferred": true,
    "profiles": [{
      "host_id": "44444444444444444444444444444444",
      "account_id": null
    }, {
      "host_id": "22222222222222222222222222222222",
      "account_id": "33333333333333333333333333333333"
    }]
  }]
}
```

| Request | Body | Effect |
| --- | --- | --- |
| `GET /v1/harness-identities` | None | Read saved metadata even when hosts are offline. |
| `POST /v1/harness-identities` | `{host_id,harness,account_id,name}` | Create a distinct identity for a machine login or named profile. |
| `POST /v1/harness-identities/{id}/profiles` | `{host_id,account_id}` | Link another host's profile for the same harness. |
| `PATCH /v1/harness-identities/{id}` | `{name?,preferred?}` | Rename, set the sole preference for this harness, or clear this identity's preference with `false`. |
| `DELETE /v1/harness-identities/{id}/profiles/{host_id}` | None | Unlink offline or online and drop the identity on its last link. |

Names use 1–64 trimmed characters and may repeat.
Use IDs to match profiles and identities.
Both POST requests require an explicit `account_id` and a connected, capable personal host owned by the caller.
Omitting the field returns 422.
A string must identify a named profile in the live inventory.
Explicit null identifies the machine login without querying inventory or checking sign-in.
Only one identity may label that machine login per host and harness.
Each identity accepts one profile per host, and each host profile belongs to at most one identity per harness.
On HTTP 409, refresh before retrying a conflicting operation.
Unlinking leaves local files and existing chat selections unchanged.

Preferences guide new drafts only.
If the preferred profile is unavailable, show the problem and require an explicit choice before launch.
An absent link or a failed check never authorizes switching to the machine login.

## Local profiles

Use `/v1/hosts/{host_id}/harnesses/{harness}/accounts` to list or create named profiles.
An inventory entry includes `id`, `name`, and nullable `signed_in` where null means unknown.
Use the [profile sign-in terminal](../feature-map/harness-accounts.md#api-observations) on the selected host.

Send an empty POST to `/v1/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}/check` to verify sign-in.
Success returns `{"signed_in":true}`.
Failures omit host diagnostics.
DELETE on the same path without `/check` removes the local profile and returns 204.
Unlink first or removal returns 409.
