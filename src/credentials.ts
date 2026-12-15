/**
 * Credential resolution for OCP providers.
 *
 * OpenCode V2 resolves credentials for plugin-registered providers through
 * *integrations* (a saved connection, then an env method), not through raw
 * `auth.json` entries. The plugin therefore:
 *
 * - registers one integration per registry provider (key + env methods), so
 *   `/connect` and `opencode auth login <id>` work for it,
 * - mirrors that resolution in the plugin for `/v1/models` discovery
 *   (active connection > env var), and
 * - migrates legacy raw `auth.json` keys (written by older `ocp-setup`)
 *   into the core credential store on first load.
 */

export function envVarBaseName(providerId: string): string {
  return providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/**
 * Env var names accepted as credentials for a provider, in priority order.
 * `OCP_<ID>_API_KEY` is the documented name; the `OPENCODE_` forms are
 * registered as well for parity with other OpenCode env conventions.
 */
export function envVarNamesForProvider(providerId: string): string[] {
  const base = envVarBaseName(providerId);
  return [...new Set([`OCP_${base}_API_KEY`, `OPENCODE_${base}_API_KEY`, `OPENCODE_${base}__API_KEY`])];
}

export function readEnvApiKey(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const name of envVarNamesForProvider(providerId)) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}
