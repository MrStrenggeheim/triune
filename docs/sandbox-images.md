# Sandbox host images

Set a host image before creating a sandbox with any provider in the table.
Triune uses the configured image first, then the provider's environment variable if the image is omitted.
Without either setting, provisioning fails with an error naming the variable.
Triune never selects a public registry image automatically or retries a failed image pull with a different image.

## Configure a managed launch

Replace both example addresses with your server and an image your sandbox runtime can access.

```yaml
sandbox:
  provider: boxlite
  server_url: https://server.example.invalid
  boxlite:
    image: registry.example.invalid/team/triune-host:release
```

For multiple providers, put each image block beside its `provider` inside the corresponding `sandbox.providers` list entry.
Keep `server_url` under `sandbox`.
To use an environment variable, omit the image field and set the variable on the process creating the sandbox.
For managed launches that process is the Triune server.

| Provider | Image field under `sandbox` | Environment variable |
| --- | --- | --- |
| Blaxel | `blaxel.image` | `TRIUNE_BLAXEL_HOST_IMAGE` |
| BoxLite, local or cloud | `boxlite.image` | `TRIUNE_BOXLITE_HOST_IMAGE` |
| CoreWeave | `cwsandbox.image` | `TRIUNE_CWSANDBOX_HOST_IMAGE` |
| Daytona | `daytona.image` | `TRIUNE_DAYTONA_HOST_IMAGE` |
| Islo | `islo.image` | `TRIUNE_ISLO_HOST_IMAGE` |
| Kubernetes and `agent_sandbox` | `kubernetes.image` | `TRIUNE_KUBERNETES_HOST_IMAGE` |
| Microsandbox | `microsandbox.image` | `TRIUNE_MICROSANDBOX_HOST_IMAGE` |
| Modal | `modal.image` | `TRIUNE_MODAL_HOST_IMAGE` |
| OpenShell | `openshell.image` | `TRIUNE_OPENSHELL_HOST_IMAGE` |

Use an image with `triune host` installed.
The [Dockerfile](../deploy/docker/Dockerfile) includes a `host` build target.
Use a fully qualified registry reference for registry pulls and pin a digest where supported.
Blaxel requires a Blaxel image ID with its `sandbox-api` binary installed.
Kubernetes Agent Sandbox warm pools use the same image setting as Kubernetes.

E2B uses a template in your own account, with `triune-host` as its default name.
Set `sandbox.e2b.template` or `TRIUNE_E2B_TEMPLATE` to choose another template.
Databricks and Gensee supply their own runtimes.
