// Modified for Triune.
// Worker that fronts the Triune container and proxies all HTTP (and
// WebSocket) traffic to it. Triune needs a SINGLE server instance (in-memory
// runner registry), so every request routes to one fixed container instance.
import { Container, getContainer } from "@cloudflare/containers";

export class TriuneServer extends Container {
  // Port the triune server listens on inside the container.
  defaultPort = 8000;
  // Keep the container warm so D1-backed sessions don't cold-start constantly.
  sleepAfter = "30m";

  constructor(ctx, env) {
    super(ctx, env);
    // Docker cannot infer the public Worker origin from its bind address.
    const baseUrl = env.TRIUNE_ACCOUNTS_BASE_URL;
    if (!baseUrl || !baseUrl.startsWith("https://") || !new URL(baseUrl).hostname) {
      throw new Error("Set TRIUNE_ACCOUNTS_BASE_URL to the public HTTPS URL");
    }
    this.envVars = {
      DATABASE_URL: env.DATABASE_URL,
      TRIUNE_ACCOUNTS_BASE_URL: baseUrl,
      TRIUNE_ACCOUNTS_COOKIE_SECRET: env.TRIUNE_ACCOUNTS_COOKIE_SECRET,
      TRIUNE_AUTH_ENABLED: "1",
      TRIUNE_AUTH_PROVIDER: "accounts",
      TRIUNE_ACCOUNTS_AUTO_OPEN: "0",
      HOST: "0.0.0.0",
      PORT: "8000",
      // Artifact store -> R2 over the S3 API (triune's native S3 backend).
      // TRIUNE_ARTIFACT_URI selects it; AWS_* point boto3 at R2.
      TRIUNE_ARTIFACT_URI: env.TRIUNE_ARTIFACT_URI,
      AWS_ENDPOINT_URL_S3: env.AWS_ENDPOINT_URL_S3,
      AWS_DEFAULT_REGION: "auto",
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
    };
    const password = env.TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD;
    if (password !== undefined) {
      if (!password.trim()) {
        throw new Error("TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD must not be blank");
      }
      this.envVars.TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME = "admin";
      this.envVars.TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD = password;
    }
  }
}

export default {
  async fetch(request, env) {
    // One shared instance for the whole app (single-replica requirement).
    return await getContainer(env.TRIUNE, "singleton").fetch(request);
  },
};
