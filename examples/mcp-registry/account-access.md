# Choose access for a managed connector

The server operator defines the upstream, OAuth client and maximum set of tools.
Each user connects one account per service and chooses which of those tools Triune may run.
This applies to managed OAuth and bearer accounts.
Saved addresses, public services and shared sandbox credentials use separate authorization paths.

## Set up the service

1. Follow the [credential store instructions](README.md) to enable Vault Transit or AWS KMS.
2. Set `OMNIGENT_MCP_OAUTH_STATE_SECRET` to a separate random secret of at least 32 characters.
3. Configure the service in the YAML file named by `OMNIGENT_MCP_REGISTRY`.
4. Register the exact public callback URL with the provider and restart the server.

For [Google Slides](https://developers.google.com/workspace/slides/api/guides/configure-mcp-server), use a web OAuth client for an AI-powered agent.
Register `https://triune.example.org/v1/connections/mcp-google-slides/callback` after substituting your actual public base URL, including any path prefix.
Keep the client secret in the server environment.
The [self-mode endpoint](https://developers.google.com/workspace/guides/mcp-server-tools) exposes the four Slides tools without requiring client-side form elicitation.
Provider policies may still reject a call.

```yaml
public_url: https://triune.example.org
services:
  - id: google-slides
    title: Google Slides
    url: https://slidesmcp.googleapis.com/mcp/v1self
    auth: oauth
    oauth:
      authorize_url: https://accounts.google.com/o/oauth2/v2/auth
      token_url: https://oauth2.googleapis.com/token
      client_id: REPLACE_WITH_CLIENT_ID
      client_secret_env: TRIUNE_SLIDES_CLIENT_SECRET
      scopes: [https://www.googleapis.com/auth/presentations]
    tools:
      - read_presentation
      - read_slide_page
      - read_slide_page_thumbnail
      - update_presentation
```

Google grants access at the OAuth scope level.
Triune further limits this account to a single presentation ID on the managed gateway.
For read-only deployments, request `https://www.googleapis.com/auth/presentations.readonly` and omit `update_presentation`.
The server requests offline access and renews expiring tokens on use when the provider supplies a refresh token.

Other registry entries can specify `resource_scope: {argument: projectId, label: Project ID}`.
Only use this for providers where every allowed tool takes the same authoritative top-level string ID.
Triune requires exact matches and rejects alternate spellings.
This restriction governs the target argument, not references inside a tool payload.

## Authorize and test

1. Open Settings → Customize → Connectors and connect the account.
2. Choose tools, enter the required target ID if shown, then select Save access.
3. Optionally enter chat, agent or host IDs to restrict use further.
4. Select the service in a chat and read a disposable test resource.
5. Try a different target and verify that Triune rejects it.
6. Permit the update tool and make a reversible change in the authorized test resource.
7. Revoke all tools and verify the same chat cannot issue another update.

Test connection checks discovery, which can succeed with no tools authorized for execution.
All selected ID filters must match the server's conversation record, including the host ID for a managed sandbox.
Users must reconnect legacy OAuth or bearer accounts to choose access after upgrading.
Reconnecting clears tool permissions, and newly listed tools require explicit selection.
Revocation blocks subsequent calls, including from active chats.
Disconnect removes the stored credential from Triune.
Use the provider's account settings to revoke its OAuth grant as well.
