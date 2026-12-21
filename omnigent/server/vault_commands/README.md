# Approved Vault commands

The owner chooses an action, a credential and an approval rule.
The agent supplies a command ID, the declared runtime values and, when needed, a one-time approval ID.
The API rechecks authorization and calls a dedicated Linux worker.
The worker receives the credential once over a local socket.
The agent receives only the approved result or a fixed failure message.

| Operation | Exact target | Credential | Result |
| --- | --- | --- | --- |
| HTTPS GET | Public HTTPS host and simple path | Basic login or bearer token | Status and up to eight named JSON fields |
| GitHub summary | Owner and repository | Bearer token | Visibility, archive flag, default branch and counts |
| GitHub branches | Owner and repository | Bearer token | First 30 branch names and commit IDs |
| Git remote branches | HTTPS URL ending in `/owner/repository.git` | Basic login or bearer token | Up to 30 branch names and commit IDs |
| HTTP request | Public HTTPS URL, fixed method and optional JSON object | Basic login or bearer token | Status and up to eight named JSON fields |
| Connected CLI | Versioned operator definition and named arguments | API key | Success status and operator-selected fields |

Use Basic for a server that accepts a username and password or username and access token.
Bearer sends the API key as an HTTP bearer token.
The [GitHub summary](https://docs.github.com/en/rest/repos/repos#get-a-repository) and [branch list](https://docs.github.com/en/rest/branches/branches#list-branches) use fixed API paths on `api.github.com`.
The Git operation runs [git ls-remote](https://git-scm.com/docs/git-ls-remote) without a checkout.

## What to approve

Only approve a trusted server and a credential intended for it.
That server receives the actual credential and can process it.
Use a narrowly scoped credential with only the permissions the action needs.
HTTP GET semantics alone cannot guarantee a server performs no writes.

The agent sees returned values, which may appear in the chat or its history.
Choose non-sensitive top-level JSON field names, such as `count` or `state`.
Leave fields empty for the HTTP status alone.
Arrays, nested objects, missing fields, oversized responses, token-like strings and unsupported branch names fail closed.
Responses are untrusted data.
The worker rejects direct credential reflection and common encodings but cannot stop a malicious provider from encoding data in arbitrary derived values.

The target allows a lowercase public DNS name and simple path segments with letters, digits, dot, underscore, tilde or hyphen.
User info, literal IP addresses, custom ports, query parameters, fragments, dot segments and redirects are unsupported.
The worker requires a public IPv4 result and refuses mixed public/private DNS answers.
Built-in adapters pin the selected address with [curl --resolve](https://curl.se/docs/manpage.html#--resolve) or [Git http.curloptResolve](https://git-scm.com/docs/git-config#Documentation/git-config.txt-httpcurloptResolve).

## HTTP requests

Choose GET or DELETE without a body, or POST, PUT or PATCH with a JSON object up to 16 KiB.
The destination and method are fixed.
Only explicitly declared top-level parameters may be supplied by the agent.
The server rejects additional keys, missing values and attempts to replace fixed values.
All changes through generic HTTP require review.
Approvals bind the exact resolved inputs.
A network failure can leave the outcome unknown.
Check the destination before retrying.

## Operator catalog

Connected CLIs are opt-in.
Install a reviewed, root-owned JSON array at `/etc/triune-vault-commands.json`, readable by the API and worker, with no group or world write access.
The [sample](../../../deploy/local/vault-commands/catalog.example.json) declares GitHub issue and pull request reads and [adding a label](https://docs.github.com/en/rest/issues/labels#add-labels-to-an-issue).
The label action accepts a repository, positive issue number and simple label.
It sends exactly one JSON POST and discards the response body.
An owner may authorize a fixed, non-payment change for a particular chat or automation.
Any open argument on a change requires review each time.

Verify the installed binary and its source before pinning the SHA-256 digest.
The worker checks the digest before each execution.
Changes to the path, digest, arguments, risk, output or other definition fields invalidate the saved version.
After a trusted update the operator must review and replace the pin and users must recreate affected actions.
Never add secrets to the catalog, arguments, names, URL or body.
These values may be visible during review.

The supplied curl adapter constrains executable flags, binds every URL placeholder to one validated value and adds the transport protections described below.
It accepts literal HTTPS GET paths or the specified GitHub label POST.
Its credential channel is `bearer_stdin`.
The installed GitHub CLI 2.45.0 handles [redirects](https://github.com/cli/cli/blob/v2.45.0/api/http_client.go) without a general no-redirect option, so the sample uses curl.

For a separate native CLI, place a reviewed executable under `/opt/triune-vault-commands/bin/`.
The file and all ancestor directories must be root-owned and protected against non-owner writes.
Use an ELF program with no setuid or setgid bits.
Each argument is one literal or one complete named placeholder.
Include the fixed hostname as a literal argument exactly once.
The program receives one API key on stdin followed by a newline, or in one named credential variable ending in `_TOKEN`, `_API_KEY`, `_SECRET` or `_PASSWORD`.
Here is the structure for a hypothetical program.
Replace the digest with a reviewed value before installation.

```json
{
  "id": "record",
  "title": "Read a record",
  "program": "/opt/triune-vault-commands/bin/records",
  "sha256": "<reviewed 64-digit SHA-256 digest>",
  "host": "records.example.org",
  "argv": ["lookup", "records.example.org", "{number}"],
  "credential": "stdin",
  "risk": "read",
  "parameters": {"number": {"type": "integer"}},
  "fields": ["value"]
}
```

Declare up to eight parameters using `integer`, `boolean`, `slug`, `repository`, `choice` or `text`.
Choices require a `choices` array of one to twenty distinct slugs.
Each integer is between 1 and 2,147,483,647.
Text is limited to 512 printable characters and cannot begin with an option or file marker.

An operator-supplied program is trusted code.
The firewall restricts it to public HTTPS and DNS but cannot enforce the program's application-level destination or semantics.
Audit its credential handling, host and certificate validation, arguments, output, subprocesses, redirects and retries before authorizing it.
Do not install interpreters, shells, package runners or programs that execute project configuration.
All approved native programs share a dedicated service identity, with only one active worker at a time.

## Isolation

The existing sandbox credential proxy attaches credentials to host-bound requests from a configured sandbox.
Each action binds one structured CLI invocation to the owner's approved destination.
There is no general shell or command-string parameter.

The worker uses fixed executable paths, the filesystem root as its working directory and a small environment with no inherited proxy, Git or cloud credentials.
curl reads the authorization header from stdin.
Git reads it from a sealed, anonymous memory file shared only with its HTTPS helper.
The API process and worker necessarily handle the plaintext transiently.
The built-in CLIs never receive credentials through arguments or their environment.
Custom CLIs receive a disposable home and their explicitly configured credential channel.
The worker discards stderr and caps stdout at 1 MiB plus status framing.

## Deployment and verification

The [unit templates](../../../deploy/local/vault-commands/) target the dedicated non-login user `triune-vault-cmd`.
Install the root-owned bootstrap as `/opt/triune-vault-commands/executor.py`.
Install this Python package beside it as `vault_commands/`.
Use an isolated Python 3.12 environment with Pydantic 2 under `/opt/triune-vault-commands/venv`.
The worker requires `/usr/bin/curl`, `/usr/bin/git`, `/usr/lib/git-core/git-remote-https` and system TLS trust.

Install the UID-specific firewall file at `/etc/triune-vault-commands.nft` and load it with the supplied network service before activating the socket.
Only the local DNS stub and public HTTPS port 443 are permitted.
Keep the socket in a root-owned directory with mode 0600 on the socket itself and ownership assigned to the API account.
Set `TRIUNE_VAULT_COMMAND_SOCKET=/run/triune-commands/preview.sock` on the intended API only.
Without that socket, execution is disabled.

For verification, run the supplied `test_executor.py` under the temporary verification override and remove both from the installed service afterwards.
It checks process isolation and synthetic inputs without sending credentials to external providers.
The verification override expects the three sample definitions.
Run `heavy-job -- .venv/bin/python -m pytest -q tests/server/test_vault_commands.py tests/server/test_vault_actions.py tests/server/integration/test_vault_command_execution.py` for real Git and curl against temporary HTTPS fixtures, an independent native binary, and an approval-to-execution journey.
No live credential is needed.
