# Approved Vault commands

The owner chooses one fixed read, the credential, and which chats or automation may use it.
The agent supplies a command ID and, when needed, a one-time approval ID.
The API rechecks authorization and calls a dedicated Linux worker.
The worker receives the credential once over a local socket.
The agent receives only the approved result or a fixed failure message.

| Operation | Exact target | Credential | Result |
| --- | --- | --- | --- |
| HTTPS GET | Public HTTPS host and simple path | Basic login or bearer token | Status and up to eight named JSON fields |
| GitHub summary | Owner and repository | Bearer token | Visibility, archive flag, default branch and counts |
| GitHub branches | Owner and repository | Bearer token | First 30 branch names and commit IDs |
| Git remote branches | HTTPS URL ending in `/owner/repository.git` | Basic login or bearer token | Up to 30 branch names and commit IDs |

Use Basic for a server that accepts a username and password or username and access token.
Bearer sends the API key as an HTTP bearer token.
The [GitHub summary](https://docs.github.com/en/rest/repos/repos#get-a-repository) and [branch list](https://docs.github.com/en/rest/branches/branches#list-branches) use fixed API paths on `api.github.com`.
The Git operation runs [git ls-remote](https://git-scm.com/docs/git-ls-remote) without a checkout.

## What to approve

Only approve a trusted server and a credential intended for it.
That server receives the actual credential and can process it.
Use a narrowly scoped, read-only credential.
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
It pins the selected address with [curl --resolve](https://curl.se/docs/manpage.html#--resolve) or [Git http.curloptResolve](https://git-scm.com/docs/git-config#Documentation/git-config.txt-httpcurloptResolve).

## Isolation

The existing sandbox credential proxy attaches credentials to host-bound requests from a configured sandbox.
These operations instead bind one fixed CLI invocation to the owner's approved destination.
There is no general shell or command-string parameter.

The worker uses fixed executable paths, an empty working directory context at the filesystem root and a small environment with no inherited proxy, Git or cloud credentials.
curl reads the authorization header from stdin.
Git reads it from a sealed, anonymous memory file shared only with its HTTPS helper.
The API process and worker necessarily handle the plaintext transiently.
The CLI arguments, child environment, execution logs and returned data exclude the credential.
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
Run `.venv/bin/python -m pytest -q tests/server/test_vault_commands.py` for the real Git and curl paths against a temporary HTTPS fixture.
No live credential is needed.
