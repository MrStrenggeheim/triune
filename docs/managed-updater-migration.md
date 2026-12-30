# Operator cutover to Triune

This is a breaking change.
Triune provides no aliases for earlier product names, fallback runtime paths or automatic conversion of prior state.
Installing the new release does not switch existing services or external clients.

## Cutover checklist

1. Inventory scripts, scheduled jobs, service units, deployment locks, proxy routes, Docker volumes and environment files.
   Identify SDK consumers, native bridges, editor extensions and browser installations.
2. Before an authorized switch, finish running work, pause scheduled updates and stop the previous services with their own management tools.
   Back up the previous release, unit definitions, configuration, databases, attachments and credentials together.
   Protect the backup and verify that it can be restored separately.
3. Install Triune in a clean environment with separate storage.
   Use `triune`, the `triune` Python package, matching SDKs and `TRIUNE_*` settings.
   Start with fresh state under `~/.triune` by default and configure credentials and hosts again.
   If existing history is required, defer the switch until a separate transfer plan has been tested on copies.
   Check the [server login and host URL](../feature-map/login-and-host-auth.md), including any reverse proxy path.
   Verify [model credentials and routing](AGENT_YAML_SPEC.md#server-routing) and restore the [connector encryption key](../designs/CREDENTIAL_STORE.md) separately when testing a database restore.
4. Update callers and service definitions together, including API routes, protocol identifiers, browser storage keys and editor preferences.
   Reload the service manager after replacing units.
   Keep the previous installation stopped and its storage separate.
5. Check the executable with `command -v triune` and `triune --help`.
   Confirm the intended server and host connect, create a disposable chat, attach a file and verify both after restart.
   Check logs and scheduled jobs before resuming automation.

For rollback, stop Triune and its timers, preserve any new data separately and restore the previous release, units, callers and matching backup together.
Never point both installations at the same state.

## Moving from the retired integrations

This build removes the built-in Databricks integrations.
A deployment that used them must be reconfigured before users reconnect.
Back up the old installation first.
Triune does not move stored files, convert identities or reuse a credential for a different endpoint.

| Previous dependency | Replacement | Verify before switching |
| --- | --- | --- |
| Company sign-in, workspace selectors or profiles | Use [accounts, OIDC or a trusted identity proxy](../deploy/README.md#auth) and the exact HTTPS mount. | Log in from each client and check account and workspace isolation. |
| Model gateway or inferred model names | Configure a provider in `triune setup` with its exact endpoint, credentials and model IDs. | Confirm which endpoint receives requests and check model and reasoning choices. |
| Managed inference routing | Configure an [external router or local judge](AGENT_YAML_SPEC.md#server-routing) explicitly. | Verify available models and test a disabled router with `routing.provider: none`. |
| Automatic database token exchange | Provision a supported database connection and install the matching driver. | Remove `TRIUNE_LAKEBASE_INSTANCE` after provisioning and verify [restored data](#cutover-checklist). |
| Volume-backed artifacts | Copy artifacts to local or [S3-compatible storage](#s3-artifact-storage), preserving keys. | Compare counts, hashes, permissions and representative downloads. |
| Workspace sandbox, tools or functions | Register a [supported host or sandbox](../deploy/README.md#run-hosts-in-cloud-sandboxes) and configure any required MCP tools. | Test an authorized and an unauthorized action in isolation. |
| Automated diagnostic delivery | Use [local diagnostics or an explicit sender](runner-recovery-measurement.md). | Check the destination and retention of any exported data. |
| Managed desktop setup | Review [desktop upgrade behavior](../web/electron/README.md#upgrading-an-existing-desktop) and confirm the server URL. | Test the explicit laptop connection choice and launch only supported components. |

Store a separate credential for each provider destination.
Review access logs and rotate any credentials that may have been used at an unintended destination.
Re-enter old model selections before saving or applying a cloud snapshot.
Replace obsolete launcher flags and remove retired install extras from automation.

### S3 artifact storage

The standalone `triune server` command requires a local `artifact_location`.
For S3, use the [Docker entrypoint](../deploy/docker/entrypoint.py) and build the server with the `s3` extra.
Keep `artifact_location` local for scratch files.
In the container's `/data/config.yaml`, set `artifact_store_uri: s3://your-bucket/triune` to the destination prefix.

For Compose, merge the following into the [operator override](../deploy/docker/README.md#optional-compose-settings).
Keep any other required extras in the comma-separated build argument.
Supply credentials through the server environment and omit the key lines if using an AWS role.
For another S3-compatible service, also forward `AWS_ENDPOINT_URL_S3` with its HTTPS endpoint.

```yaml
services:
  triune:
    build:
      args:
        TRIUNE_EXTRAS: s3
    environment:
      AWS_DEFAULT_REGION: "${AWS_DEFAULT_REGION:?set bucket region}"
      AWS_ACCESS_KEY_ID: "${AWS_ACCESS_KEY_ID:?set access key}"
      AWS_SECRET_ACCESS_KEY: "${AWS_SECRET_ACCESS_KEY:?set secret key}"
```

Rebuild with the override and test against a copy before cutover.
Download an existing attachment, upload a disposable file, confirm its object appears under the expected prefix and download it again after restarting.

### Container access

The [Compose example](../deploy/docker/README.md) publishes to loopback by default.
For remote access, configure the intended proxy and verify which headers it sets.
In trusted-header mode, prevent direct client access to the application port and strip incoming identity headers on both HTTP and WebSocket requests.
An explicitly configured server YAML file must exist, be readable and contain a valid mapping.
A missing optional default file remains valid.
Keep first-admin setup private.

## Managed updater checks

These checks apply to the operator VPS layout in [deploy/local](../deploy/local/).
Verify the installed paths and unit definitions independently before authorizing a rollout.

- Check that `triune-server.service` and `triune-host.service` use the intended `triune` executable and the correct state directory.
- Check the local timer, service and external jobs for direct use of `/usr/local/sbin/triune-stable-update` under the deployment lock.
- For published updates, verify `triune-release-control`, `triune-release-update.service` and the updater’s `--published` invocation against the same checkout.
- In a disposable installation, exercise the preview, a successful activation and a failed start with rollback.
  Confirm the active release, database integrity and test conversation after each switch.

## MySQL message storage upgrade

Before upgrading to revision `mt1a2b3c4d5e`, verify a restorable backup, allow space for table copies and schedule downtime.
MySQL may [rebuild tables and block writes](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html) while widening message bodies, search text and saved queues to `LONGTEXT`.

For split stores, back up both databases together.
Alembic upgrades the metadata database, including the queue, and first startup upgrades the separate conversation database.
Review custom columns with defaults or extra attributes separately, since automatic widening skips them.
Retry an interrupted upgrade with the same release.
Downgrading this revision keeps the wider columns to preserve large messages.

## Deployment retention

### Retention dry run

Run the standalone planner against a JSON inventory.
The repository fixture shows the input format.

```sh
python3 deploy/local/deployment_retention.py --dry-run tests/deploy/fixtures/deployment-retention.json
```

Supply an explicit inventory time, activation result, snapshot and build metadata, and resolved deployment references.
Use the snapshot creation time and the completion time of each installed build's `release.json`.
Timestamps require a UTC offset.
Weeks start on Monday in UTC, and ties go to the lexicographically greater ID.
Use `null` for an absent rollback snapshot, previous build or pending build and empty arrays for absent pins, active processes or open acceptance.
A reference that should exist needs a matching inventory ID.
The November 12 recovery snapshot `20261112T180331Z` is always required.

Use `passed`, `failed` or `unknown` for each snapshot's read-only SQLite integrity result.
Use `covered` for history verified in the retained set, `unique` for history that requires the snapshot, and `unknown` when coverage is undetermined.
The planner keeps incomplete snapshots outside the snapshot age counts and keeps every unverified build.
Failed activation or an unresolved reference holds both sets of candidates.
A failed integrity check, unknown integrity on a retained complete snapshot, or an incomplete referenced snapshot holds snapshot candidates.

The command reads the supplied JSON file and prints `keep` or `remove-candidate` with reasons for each ID.

The canonical updater previews retention after health checks, session recovery and publication bookkeeping succeed.
Local and published activation use `/run/lock/stable-updates.lock` for the whole operation.
The activation journal and its backup copy identify the exact rollback snapshot and both release targets.
The updater records the completed activation attempt before switching `current`.
If the pairing update is interrupted, a retry checks the running candidate and finishes the same pairing before clearing `pending`.
Create `retention-pins.json` in the install directory with explicit arrays named `pinned_snapshots`, `acceptance_snapshots` and `pinned_builds`.
Publication decisions pin no builds, because only the active release can be published.
An unresolved reference, uncertain history coverage or inaccessible process view holds the batch.

### Opt in after rollout verification

The installed updater defaults to preview when `/etc/triune-retention-prune` is absent.
After the owner authorizes deletion, provision a root-owned regular file at that path containing exactly `triune-retention-prune-v1` followed by a newline.
Use mode `0600` and update or remove the marker under the deployment lock.
The root updater checks the marker again before returning each census and sends only snapshot and release IDs to the unprivileged retention worker.
Verify both activation paths and journal previews on the target host before enabling removal.
Foreign mount namespaces, ambiguous mount aliases, an incomplete process view or process churn observed during a census can block a run.

### Race and recovery policy

Before the heavy preview, the worker records directory identities and change stamps for the install, both inventories and the files that establish snapshot and build evidence.
After preview it verifies those identities and re-reads current, previous, pending, the rollback pairing and all pins.
It then requests a fresh privileged process census and rechecks the filesystem evidence before moving candidates.
Any newly observed release or snapshot reference stops the batch, while a reference that disappears never adds a candidate.

The worker atomically detaches candidates by directory descriptor into a private quarantine on the same filesystem.
It takes another privileged census with both live and quarantine paths in scope, then verifies survivors and quarantined trees before descriptor-relative removal.
The quarantine closes the normal path lookup window between census and removal.
The deployment lock coordinates updater and maintenance operations, while a process census is a point-in-time observation.
Operators must keep other writers out of the installation during pruning, including privileged changes to mounts or direct access to quarantined paths.

The updater journals each quarantine, restoration, removal and failure.
When a follow-up census is refused, the privileged supervisor reports its cause once.
On a pre-removal failure it restores intact directories without overwriting any replacement path.
A partial deletion or interruption can leave `.retention-quarantine` behind.
This blocks later pruning until an operator reviews the journal and quarantined trees under the lock.
