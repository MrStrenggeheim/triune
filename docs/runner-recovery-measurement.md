# Runner Recovery Measurement Guide
<!-- Modified for Triune. -->

Measure transport recovery separately from turn completion.
Use [DebugLogHandler](../triune/debug_logging.py) with an explicit `send` callback to collect redacted batches in your own storage.
Triune does not provision a log table or automatically ship these events.

## Contract and parameters

Select one workspace and an inclusive-start, exclusive-end UTC reporting window.
`client_time` contains epoch microseconds.
Record the source, app version and reporting cutoff alongside the results.

The rollout marker is `attributes['telemetry_schema'] =
'runner_stream_recovery.v1'`.

Deploy the server change for relay recovery telemetry and update the host
daemon for host-frame diagnostics. They are separate rollout populations.
Connected/ready markers prove server adoption; absence of host failures does
not prove that a host has the new instrumentation.

| Event | Contract |
| --- | --- |
| `runner_stream_connected` | HTTP stream accepted. Marker only; not readiness or recovery. |
| `runner_stream_ready` | This attempt consumed its first `session.heartbeat`. Initial readiness is not recovery. |
| `runner_stream_transport_lost` | Opens an outage. Attributes include `outage_id`, loss-time `runner_id`, `stream_ready`, `intentional_stop`, `grace_s`, and the marker. |
| `runner_stream_recovered` | At most one row per outage, only after a retry consumes its first heartbeat. Attributes include the same `outage_id`/`runner_id`, `recovery_attempt`, `outage_s`, `recovery_evidence = 'stream_heartbeat'`, and the marker. |
| `runner_stream_disconnected` | Give-up row for the same outage, with `decision`, `grace_s`, `outage_s`, `retries`, and the marker. |

The exact chain key is:

```text
workspace_id + source + session_id + attributes['runner_id'] + attributes['outage_id']
```

Keep `turn_id`, `hostname`, and the loss `app_version` as attribution fields,
but do not join on them alone. Do not infer a `connection_id`, join by time
proximity, or treat absent rows as successful. A retry that never reaches a
heartbeat does not recover its previous outage; a later loss gets a new ID.

## Measure outages

1. Count events with and without the schema marker and grouping keys by build and source.
   Report incomplete rows separately.
2. Deduplicate deliveries by `log_id` and group the remaining events by the chain key above.
3. Count one outage per loss with a complete key.
   Flag conflicting outcomes or repeated terminal events for review.
4. Split clean chains into recovered, disconnected and unresolved at the cutoff.
   Report unresolved counts alongside recovery duration percentiles.

## Reading the result

- **Adoption:** require marker and identity coverage by build/source before a
  pre/post claim. Keep `report_end`, filters, and the exact query revision.
- **Recovery:** use only clean `runner_stream_recovered` rows and
  `recovery_evidence = 'stream_heartbeat'`; `outage_s` is transport-recovery
  latency, not turn latency.
- **Attribution:** an outage ID proves the loss/retry/give-up chain, not host
  termination, proxy expiry, server stall, or initiating cause. Do not infer
  cause from time proximity. Match source/workspace/build cohorts exactly.
- **Host frames:** group `host_frame_handler_failed` by `frame_kind`; host-wide
  requests may legitimately have no session or turn ID. Use the adopted keys
  `request_id`, `frame_kind`, `host_id`, optional `runner_id`/`session_id`,
  `error_type`, and `elapsed_ms`.
