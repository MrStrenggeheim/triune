# Running Triune on Databricks
<!-- Modified for Triune. -->

A production deployment guide for running Triune agents on Databricks
infrastructure. Covers the four canonical integration points:

1. **Databricks Apps** as the managed runtime for the Triune server
2. **Mosaic AI Foundation Model APIs** as the LLM provider
3. **Databricks Unity Gateway** as the governance and audit layer over LLM calls
4. **MLflow Tracing in Unity Catalog** as the long-term trace store

Triune runs standalone with any OTLP backend and any LLM
provider. This guide's for the production deployment story where
governance, audit, cost tracking, and managed scale matter.

> This guide covers self-managed Triune on Databricks Apps.

Use the [Triune fork guide](custom-fork.md) to obtain source from `MrStrenggeheim/triune` on `main` before following the local recipes below.

## Who this is for

This guide assumes you're new to both Triune and Databricks. Each
section starts with a short context paragraph, then the concrete
commands. If you already use both, skim the quick start at the top of
each section.

To connect the local Antigravity CLI (`triune agy`) to Databricks model services,
see [Native agy credentials and gateways](native-agy-gateways.md#databricks).
That route requires the workspace's native Gemini API; a model exposed only
through the OpenAI Responses API is not sufficient.

## What you get

When Triune runs on Databricks with the four integration points
wired:

- **Agent traces.** With [trace export configured](#4-mlflow-tracing-in-unity-catalog), inspect agent turns and tool calls in the linked MLflow experiment.
- **Model traffic.** Gateway controls apply to requests routed through the configured endpoint.
  Check which policies your workspace enables for that endpoint.
- **Managed runtime with workspace identity.** The Triune server
  runs on Databricks Apps with the workspace SSO as the user
  identity. No separate auth to set up.
- **Lakehouse-native state.** Conversation state, agent bundles, and
  executor snapshots persist in Lakebase Postgres and Unity Catalog
  Volumes. Lifecycle managed by the workspace.

> **A note on auth tier.** The audit + cost-tracking + guardrails
> story above assumes API-key tier with the provider. Consumer
> subscriptions like Anthropic Claude Max, OpenAI ChatGPT Plus, and
> Cursor Pro use a per-user OAuth flow that the Gateway can't proxy.
> See [Auth tier compatibility](#auth-tier-compatibility-api-key-vs-subscription--oauth)
> in the Gateway section for the details and the org-deployment
> guidance.

---

## Architecture

```mermaid
flowchart LR
    A[Triune on Databricks Apps] -->|Direct model request| C[Foundation Models]
    A -->|Gateway request| B[Serving endpoint with gateway policies]
    B --> D[External provider]
    A -->|Configured trace export| E[MLflow Tracing in Unity Catalog]
```

Use the `triune` Python package and `TRIUNE_*` settings.
Each integration point uses environment variables or configuration files.
See [LICENSE](../LICENSE) and [LICENSING.md](../LICENSING.md) for Triune's license scope and the inherited Apache baseline.

---

## Prerequisites

1. **A Databricks workspace** with the following enabled:
   - Databricks Apps
   - Unity Catalog
   - Mosaic AI Model Serving
   - MLflow Tracing in Unity Catalog for the tracing example
2. **The [Databricks CLI](https://docs.databricks.com/aws/en/dev-tools/cli/install)**
   installed and authenticated against your workspace. Either a CLI
   profile (`DATABRICKS_CONFIG_PROFILE=<profile>`) or env-based auth
   (`DATABRICKS_HOST` + `DATABRICKS_CLIENT_ID` + `DATABRICKS_CLIENT_SECRET`).
3. **Python 3.12+** and `uv` for local setup.
4. **Workspace permissions** to:
   - Create or use a Unity Catalog catalog and schema for trace
     storage
   - Create a Databricks App (or use an existing one)
   - Query at least one Mosaic AI Foundation Model serving endpoint

Verify your CLI auth before continuing:

```bash
databricks current-user me -p <your-profile>
```

This should print your user object as JSON. If it errors with
"Invalid access token", run `databricks auth login --profile <your-profile>`
and try again.

---

## Quick start

This example checks a Foundation Models endpoint from a local Triune checkout.
For traces, complete [the export setup](#4-mlflow-tracing-in-unity-catalog) in the same shell before starting Triune.

```bash
uv sync --locked --extra tracing
uv pip install openai

# Supply DATABRICKS_HOST and DATABRICKS_TOKEN through your environment.

# Point Triune at Mosaic AI Foundation Models as the LLM provider
export OPENAI_BASE_URL=$DATABRICKS_HOST/serving-endpoints
export OPENAI_API_KEY=$DATABRICKS_TOKEN

# Sanity check the model endpoint works
uv run --no-sync python -c "
from openai import OpenAI
import os
c = OpenAI(base_url=os.environ['OPENAI_BASE_URL'], api_key=os.environ['OPENAI_API_KEY'])
r = c.chat.completions.create(
    model='databricks-claude-sonnet-4',
    messages=[{'role':'user','content':'Reply with exactly: HELLO'}],
    max_tokens=5,
)
print(r.choices[0].message.content)
print(f'input={r.usage.prompt_tokens} output={r.usage.completion_tokens}')
"

# Start the local Triune server
uv run --no-sync triune server
```

Example output

```
HELLO
input=15 output=2
```

The standalone Python call checks the model endpoint.
To [verify trace delivery](#verify-trace-delivery), use an instrumented Triune turn with synthetic input.

---

## 1. Deploy on Databricks Apps

### Context

Databricks Apps is a managed runtime for HTTP applications inside the
Databricks workspace. Triune's server is an HTTP app, so it fits
natively. Apps gives you workspace SSO (the agent's user identity is
the workspace identity), Lakebase Postgres for state, Unity Catalog
Volumes for files, and access to all workspace data through the same
identity.

### Quick deploy

The `deploy/databricks/` directory in the Triune repository contains
a complete Databricks Asset Bundle for deploying the Triune server
to Apps backed by Lakebase. Use it as-is for a first deploy:

```bash
git clone --branch main https://github.com/MrStrenggeheim/triune.git
cd triune
uv sync --locked --extra databricks

# Set targets.prod.workspace.host in deploy/databricks/databricks.yml, then run
# the deploy orchestrator — it builds the wheels and runs `databricks bundle
# deploy` + `bundle run` for you:
#   uv run python deploy/databricks/deploy.py --app-name triune --profile <profile> ...
# See deploy/databricks/README.md for the full command and required flags.
```

The full deploy walkthrough (one-time Lakebase bootstrap, UC volume
creation, service principal permissions) lives in
[`deploy/databricks/README.md`](../deploy/databricks/README.md). Treat
that as canonical for the deploy details. The rest of this page covers
the integration knobs you set on top of that deploy.

### What you get on Databricks vs DIY

Self-hosting the Triune server (e.g., on a VM or in a container)
works fine. The Apps path adds:

| Capability | Self-hosted | Databricks Apps |
|---|---|---|
| Identity | You configure | Workspace SSO automatic |
| State store | You manage Postgres | Lakebase, managed |
| File / artifact store | You manage S3/GCS | UC Volumes, governed |
| Scaling | You manage | App compute, billed per usage |
| Audit logs | You wire up | UC audit, automatic |
| Secret management | You manage | Workspace secrets |

---

## 2. Mosaic AI Foundation Models as LLM provider

### Context

Mosaic AI Foundation Model APIs expose curated LLMs (Anthropic Claude,
Meta Llama, OpenAI GPT-OSS, Mistral, and others) behind a single,
pay-per-token endpoint. The endpoints speak the OpenAI Chat
Completions API, so any client that targets OpenAI also targets
Databricks Foundation Models with two env vars.

Triune's harnesses (`claude_sdk`, `openai_agents_sdk`, `pi`, and
others) talk to LLMs via OpenAI-compatible HTTP. Pointing those
harnesses at Foundation Models is the same two env vars.

### Setup

```bash
export OPENAI_BASE_URL=$DATABRICKS_HOST/serving-endpoints
export OPENAI_API_KEY=$DATABRICKS_TOKEN
```

Then any Triune agent spec that points at a `databricks-` model
(for example `databricks-claude-sonnet-4`, `databricks-meta-llama-3-1-70b-instruct`,
or `databricks-gpt-oss-20b`) resolves to a Foundation Model call.

### Example call

```bash
python -c "
from openai import OpenAI
import os
c = OpenAI(base_url=os.environ['OPENAI_BASE_URL'], api_key=os.environ['OPENAI_API_KEY'])
r = c.chat.completions.create(
    model='databricks-claude-sonnet-4',
    messages=[{'role':'user','content':'Reply with exactly two words: GATEWAY OK'}],
    max_tokens=10,
)
print(f'Response: {r.choices[0].message.content!r}')
print(f'Usage:    input={r.usage.prompt_tokens} output={r.usage.completion_tokens} total={r.usage.total_tokens}')
print(f'Model:    {r.model}')
"
```

Example output

```
Response: 'GATEWAY OK'
Usage:    input=16 output=6 total=22
Model:    global.anthropic.claude-sonnet-4-20250514-v1:0
```

Note that `model` in the response is the backing model identifier
(here, Anthropic Claude Sonnet 4 served through Bedrock). Your
endpoint name (`databricks-claude-sonnet-4`) is the stable handle
your agent spec uses.

### What you get on Databricks vs BYO API key

| Capability | BYO provider key | Foundation Models |
|---|---|---|
| Billing | Provider bills you directly | Bills as Databricks compute |
| Per-key cost tracking | Provider dashboard | Workspace cost dashboard |
| Audit logs | Provider-specific | UC audit, automatic |
| Network isolation | Provider edge | Workspace network |
| Model availability | Whatever you provision | Curated list, swap-in via endpoint config |

---

## 3. Databricks Unity Gateway as the LLM governance layer

In this example, the client sends the serving endpoint name as the model.
The endpoint configuration selects the provider and the controls that apply to this request.

```mermaid
flowchart TD
    A[Triune agent] -->|OpenAI-compatible request| B[production-openai-gateway]
    B -->|Configured route| C[External model provider]
```

### Create an External Model endpoint

This is a one-time setup per provider key. Using the Databricks CLI:

```bash
databricks serving-endpoints create --json '{
  "name": "production-openai-gateway",
  "config": {
    "served_entities": [{
      "name": "openai-production",
      "external_model": {
        "name": "gpt-4o-mini",
        "provider": "openai",
        "task": "llm/v1/chat",
        "openai_config": {
          "openai_api_key": "{{secrets/<scope>/openai-prod-key}}"
        }
      }
    }],
    "traffic_config": {
      "routes": [{"served_entity_name": "openai-production", "traffic_percentage": 100}]
    }
  },
  "ai_gateway": {
    "usage_tracking_config": {"enabled": true},
    "rate_limits": [{"calls": 1000, "key": "user", "renewal_period": "minute"}],
    "guardrails": {"input": {"pii": {"behavior": "BLOCK"}}, "output": {"pii": {"behavior": "BLOCK"}}}
  }
}' -p <your-profile>
```

The `openai_api_key` value uses a [Databricks workspace
secret](https://docs.databricks.com/aws/en/security/secrets/) so the
raw key never lives in the endpoint config.

After creation, the endpoint URL is:

```
https://<your-workspace>.cloud.databricks.com/serving-endpoints/production-openai-gateway/invocations
```

The OpenAI-style chat completions URL (what Triune uses) is:

```
https://<your-workspace>.cloud.databricks.com/serving-endpoints
```

with the endpoint name passed as the `model` parameter on the request.

### Point Triune at the Gateway endpoint

For a harness that honors the OpenAI client settings, set these variables in the process making the request.

```bash
export OPENAI_BASE_URL=$DATABRICKS_HOST/serving-endpoints
export OPENAI_API_KEY=$DATABRICKS_TOKEN
```

Then in the Triune agent spec, use the Gateway endpoint name as the
model:

```yaml
# agent.yaml
name: my-agent
executor:
  type: openai-agents-sdk
  model: production-openai-gateway   # the Gateway endpoint, not "gpt-4o-mini"
```

Check the target endpoint and its policy settings before relying on usage tracking, guardrails or rate limits.

### Example Gateway call

This example assumes an External Model endpoint named `triune-docs-test-gateway` that proxies `databricks-claude-sonnet-4` through `databricks-model-serving`.
The upstream test enabled usage tracking and limited requests to 60 calls per minute per user.

```python
from openai import OpenAI
client = OpenAI(base_url=f'{DATABRICKS_HOST}/serving-endpoints', api_key=DATABRICKS_TOKEN)
resp = client.chat.completions.create(
    model='triune-docs-test-gateway',   # the Gateway endpoint, not the backing model
    messages=[{'role':'user','content':'Reply with exactly two words: PROXY OK'}],
    max_tokens=10,
)
```

Output:

```
Response: 'PROXY OK'
Usage:    input=16 output=6 total=22
Model:    global.anthropic.claude-sonnet-4-20250514-v1:0
```

The `model` in the response is the backing model the Gateway forwarded
to (Anthropic Claude Sonnet 4 via Bedrock). The Gateway endpoint name
(`triune-docs-test-gateway`) is what Triune calls. Swapping the
backing model is a Gateway config update, zero change in the agent.

### Auth tier compatibility (API key vs subscription / OAuth)

Most coding-agent SDKs in this space support two auth flows. The
distinction matters for what Gateway can actually intercept.

**API key tier.** Per-token billing, a header on every request, a key
that lives in a workspace secret. The Gateway pattern proxies cleanly:
the proxied call uses the standard provider endpoint, the workspace
secret holds the key, every prompt and response flows through the
workspace.

**Subscription / OAuth tier.** Flat-rate consumer subscriptions
(Anthropic Claude Max, OpenAI ChatGPT Plus, Cursor Pro). The SDK
authenticates via a browser OAuth flow against the consumer
infrastructure. The resulting token is per-user, per-device, and
short-lived. Gateway can't proxy these calls because the workspace
secret can't hold a per-user OAuth token, and Gateway's outbound auth
expects an API key, not a refreshable OAuth bearer. Even if the proxy
were technically feasible, consumer subscriptions are positioned as
individual products; orgs evaluating them for team use should verify
the terms of service allow that pattern before relying on it.

| Auth tier | Works with Gateway proxy? | Workspace audit? | Central cost tracking? |
|---|---|---|---|
| API key (Anthropic API, OpenAI API, etc.) | Yes | Yes — every prompt / response in UC | Yes — Gateway `usage_tracking_config.enabled` |
| Claude Max / ChatGPT Plus / Cursor Pro (OAuth subscription) | No | Triune session metadata only; LLM calls invisible | No — billed to the individual's consumer account |

**Practical guidance for an org deployment.** Most enterprise
Anthropic / OpenAI deals are API-tier with a volume agreement and an
enterprise SLA. The Gateway story assumes that tier. If individual
developers want to keep their consumer subscriptions for personal
usage, that's fine, but those sessions sit outside the workspace
audit and cost tracking.

If centralized governance is a hard requirement, the Triune host
can enforce API-key-only by setting the provider's API-key env var
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) before invoking the SDK
subprocess and refusing to launch the SDK in OAuth mode. With
`ANTHROPIC_API_KEY` set, the Claude Agent SDK uses the API endpoint
and the workspace key, not the OAuth flow. Same pattern for the
OpenAI Agents SDK.

If mixed usage is acceptable, document the boundary explicitly:
production / customer-facing work goes through the workspace
(API tier + Gateway), individual experimentation can use consumer
subscriptions but is out of band for compliance.

### What you get on Databricks vs raw provider calls

| Capability | Raw provider call from Triune | Through Unity Gateway |
|---|---|---|
| Cost tracking per agent / user | Build it yourself | Automatic, queryable in UC |
| Rate limits per key | Provider-level, coarse | Per-key, configurable per minute / hour / day |
| PII guardrails | Build a separate filter | Built-in, BLOCK or LOG behavior |
| Audit logs | Provider-specific | UC audit, automatic, full request and response |
| Provider swap | Code change | Gateway config update |
| Fallback on provider failure | Build it yourself | Gateway route config |
| Audit and cost across many keys | Manual reconciliation | One workspace dashboard |

---

## 4. MLflow Tracing in Unity Catalog

This example sends spans directly to the MLflow OTLP receiver over HTTP.
For the Apps bundle’s platform collector, see the [deployment guide](../deploy/databricks/README.md).

```mermaid
flowchart TD
    A[Instrumented Triune process] -->|OpenTelemetry spans| B[OTLP HTTP exporter]
    B -->|Trace request| C[Databricks MLflow receiver]
    C -->|Configured table| D[Unity Catalog spans table]
    D -->|Linked experiment| E[MLflow Traces tab]
```

### Setup

Follow [Databricks’ Unity Catalog tracing guide](https://docs.databricks.com/aws/en/mlflow3/genai/tracing/trace-unity-catalog) to configure an experiment with a trace location and grant write access.
Set `DATABRICKS_HOST` to the workspace origin without a trailing slash and supply `DATABRICKS_TOKEN` through your environment.
Replace the example table with the experiment’s spans table.

```bash
export TRIUNE_TELEMETRY_ENABLED=true
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT="${DATABRICKS_HOST}/api/2.0/otel"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${DATABRICKS_TOKEN},X-Databricks-UC-Table-Name=example.docs.test_otel_spans"
export OTEL_METRICS_EXPORTER=none
export OTEL_LOGS_EXPORTER=none
```

Set these variables in each instrumented process before startup.
[Triune telemetry](../triune/runtime/telemetry.py) defaults to off.
The HTTP exporter appends `/v1/traces` to the base endpoint.
This example disables log and metric export to keep those signals off the trace endpoint.

### What the trace looks like

Here is a synthetic example of [Triune’s agent and tool spans](../triune/inner/tracing.py).

```text
agent:example
  gen_ai.operation.name = invoke_agent
  gen_ai.agent.name     = example
  └─ tool:calculator
       gen_ai.operation.name = execute_tool
       tool.name             = calculator
```

Model spans depend on the executor’s instrumentation.

### Verify trace delivery

Open the linked experiment’s **Traces** tab and locate the synthetic turn by time and agent name.
Expand the agent span and check for the expected tool call and operation names.
For the example above, look for `tool:calculator` under `agent:example`.

### Content capture and privacy

Leave `TRIUNE_OTEL_CAPTURE_CONTENT` unset to omit message bodies and tool arguments from Triune’s agent and tool spans.
Setting it to `true` can include sensitive content in `input.value` and `output.value`.

### What you get on Databricks vs DIY OTel collector

| Capability | DIY OTLP backend | MLflow Tracing in UC |
|---|---|---|
| Persistent storage | You provision | Managed, UC-governed |
| Search UI | You install Jaeger / Tempo / Grafana | MLflow Traces UI in workspace |
| Retention policy | You configure | Per UC table policy |
| RBAC | Backend-specific | UC, same as your tables |
| Cross-trace correlation | Backend-specific | Built into MLflow eval |
| Cost attribution | Build separately | Aligns with workspace cost reporting |

---

## Reference: env var summary

| Variable | Purpose | Where you set it |
|---|---|---|
| `DATABRICKS_HOST` | Workspace URL | Apps env or local shell |
| `DATABRICKS_TOKEN` | Personal access token or service principal token | Apps env (Workspace Secret) or local shell |
| `OPENAI_BASE_URL` | LLM provider endpoint, points at Foundation Models or Unity Gateway | Apps env or harness spawn-env |
| `OPENAI_API_KEY` | Auth for the above endpoint | Apps env or harness spawn-env |
| `TRIUNE_TELEMETRY_ENABLED` | Opt into Triune telemetry | Instrumented process |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` for direct MLflow export | Instrumented process |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Direct export base URL ending in `/api/2.0/otel` | Instrumented process |
| `OTEL_EXPORTER_OTLP_HEADERS` | Authorization and destination spans table | Instrumented process |
| `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER` | `none` for this trace-only example | Instrumented process |
| `TRIUNE_OTEL_CAPTURE_CONTENT` | `true` to include message bodies in traces | Apps env (default off) |

---

## Roadmap

The four sections above cover the V1 integration. The Triune +
Databricks story extends further. Planned follow-ups, each as a
separate PR:

- **Unity Catalog functions as agent tools.** A `databricks-tools`
  optional extra in Triune that exposes UC functions as
  first-class agent tools with full UC governance and audit.
- **Mosaic AI Vector Search as agent tool.** A vector search tool
  for RAG agents that uses UC-governed vector indexes.
- **Mosaic AI Agent Evaluation integration.** Sample production
  traces from Triune for the managed Mosaic AI Agent Evaluation
  pipeline.
- **Inference Tables.** Auto-logged Mosaic AI Model Serving requests
  as a second observability path alongside OTel traces.
- **Lakehouse Monitoring for agent drift.** Long-term drift
  detection on agent trace tables.

---

## Troubleshooting

### "Credential was not sent" on Foundation Models call

The OpenAI SDK needs an explicit `api_key` argument, not just the
`OPENAI_API_KEY` env var, when used with a custom `base_url`. Pass it
explicitly:

```python
client = OpenAI(base_url=os.environ['OPENAI_BASE_URL'], api_key=os.environ['DATABRICKS_TOKEN'])
```

### Traces not appearing in MLflow UI

1. Check that the process emitting spans has telemetry enabled and the tracing dependencies installed.
2. Check the [direct export settings](#4-mlflow-tracing-in-unity-catalog), table permissions and experiment link.
3. Look for exporter errors in that process’s logs.

### Apps deployment fails with "permission denied for table agents"

This typically means a shared Lakebase project. Per
[`deploy/databricks/README.md`](../deploy/databricks/README.md), use a
fresh Lakebase project per Triune app rather than sharing one.

### Gateway endpoint returns 403 "Invalid access token"

The External Model's underlying provider key (stored in workspace
secrets) has expired or rotated. Update the secret value, then update
the endpoint config via `databricks serving-endpoints update`.

---

## Provenance

[Debu Sinha](https://github.com/debu-sinha) authored the original guide at Databricks.
The [upstream repository](../NOTICE) records the tracing work in PRs #1050, #1068, #1070, #1071, #1072 and #1083.

On June 24, 2026, the upstream author tested Foundation Model and Gateway calls and retrieved a three-span synthetic trace from MLflow.
These results describe the original integration.
Verify your own Triune deployment using the [Databricks Apps bundle](../deploy/databricks/README.md) and the examples above.

Report Triune integration issues in [MrStrenggeheim/triune](https://github.com/MrStrenggeheim/triune/issues).
