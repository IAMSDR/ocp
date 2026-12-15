import { Model, Plugin, Provider, type Credential, type Integration } from "@opencode/plugin";
import {
  emptyModelsCache,
  getCachedEntry,
  isCacheFresh,
  readModelsCache,
  resolveCacheTtlMs,
  writeModelsCache,
  type ModelsCache,
} from "./cache.js";
import { readAuthJson, readApiKey } from "./config/auth.js";
import { envVarNamesForProvider, readEnvApiKey } from "./credentials.js";
import { readRegistry, type ProviderEntry } from "./config/registry.js";
import { fetchModels, stripTrailingSlashes, type RawModel } from "./fetch/models.js";
import { filterModels } from "./map/filters.js";
import { mapToModelInfo, OPENAI_COMPATIBLE_PACKAGE_V2 } from "./map/model.js";
import { defaultLogger, type Logger } from "./log.js";
import { dedupeModels } from "./catalog.js";

interface LoadedProvider {
  entry: ProviderEntry;
  apiKey?: string;
  baseURL: string;
  models: RawModel[];
}

type PluginContext = Plugin.Context;
type IntegrationDomain = Plugin.Context["integration"];

/**
 * Register one integration per registry provider, with key and env auth
 * methods, so that OpenCode V2 resolves credentials for the provider through
 * its credential store (or env) instead of failing with
 * "API key required for remote API access".
 */
export async function registerIntegrations(
  ctx: Partial<PluginContext>,
  registry: Awaited<ReturnType<typeof readRegistry>>,
  logger: Logger,
): Promise<void> {
  const integration = ctx.integration;
  if (!integration) return;
  const entries = Object.values(registry.providers);
  if (entries.length === 0) return;
  try {
    await integration.transform((editor) => {
      for (const entry of entries) {
        editor.update(entry.id, (ref) => {
          ref.name = entry.name;
        });
        editor.method.update({
          integrationID: entry.id,
          method: { type: "key", label: "API key" },
        });
        editor.method.update({
          integrationID: entry.id,
          method: { type: "env", names: envVarNamesForProvider(entry.id) },
        });
      }
    });
  } catch (err) {
    logger.warn(`failed to register integrations: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Resolve the API key for one provider the same way OpenCode core does at
 * request time: active integration connection > env method > legacy raw
 * `auth.json` entry. A legacy key that differs from the active connection is
 * migrated into the core credential store with `connect.key` so the next
 * OpenCode start (and any later key rotation via `ocp-setup`) is picked up.
 */
export async function resolveProviderKey(
  integration: IntegrationDomain | undefined,
  entry: ProviderEntry,
  auth: Awaited<ReturnType<typeof readAuthJson>>,
  logger: Logger,
): Promise<string | undefined> {
  const ref = entry.apiKeyRef ?? entry.id;
  const legacy = readApiKey(auth, ref);
  const envKey = readEnvApiKey(entry.id);
  let connectionKey: string | undefined;
  if (integration) {
    try {
      const connection = await integration.connection.active(entry.id);
      if (connection) {
        const cred: Credential.Value | undefined = await integration.connection.resolve(connection);
        if (cred?.type === "key" && cred.key.length > 0) {
          connectionKey = cred.key;
        }
      }
    } catch (err) {
      logger.warn(
        `failed to resolve credential for "${entry.id}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (legacy && legacy !== connectionKey) {
      try {
        await integration.connect.key({ integrationID: entry.id, key: legacy });
        connectionKey = legacy;
        logger.info(`migrated API key for "${entry.id}" into OpenCode credentials`, {});
      } catch (err) {
        logger.warn(
          `failed to migrate API key for "${entry.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return connectionKey ?? envKey ?? legacy;
}

interface LoadProviderOptions {
  forceRefresh?: boolean;
  cache?: ModelsCache;
  now?: number;
  ttlMs?: number;
}

async function loadProvider(
  entry: ProviderEntry,
  apiKey: string | undefined,
  logger: Logger,
  opts: LoadProviderOptions = {},
): Promise<{ loaded?: LoadedProvider; cacheUpdated?: { id: string; baseURL: string; models: RawModel[] } }> {
  const cached = opts.cache ? getCachedEntry(opts.cache, entry.id, entry.baseURL) : undefined;
  if (!opts.forceRefresh && cached && isCacheFresh(cached, opts.now, opts.ttlMs)) {
    const filtered = dedupeModels(filterModels(cached.models, entry.models));
    logger.info(`loaded ${filtered.length} cached model(s) from "${entry.id}"`, {
      baseURL: cached.baseURL,
    });
    return { loaded: { entry, apiKey, baseURL: cached.baseURL, models: filtered } };
  }

  try {
    const result = await fetchModels(entry.baseURL, {
      apiKey,
      headers: entry.headers,
    });
    const filtered = dedupeModels(filterModels(result.models, entry.models));
    logger.info(`loaded ${filtered.length} model(s) from "${entry.id}"`, {
      baseURL: result.baseURL,
    });
    return {
      loaded: { entry, apiKey, baseURL: result.baseURL, models: filtered },
      cacheUpdated: { id: entry.id, baseURL: result.baseURL, models: result.models },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (cached && cached.models.length > 0) {
      const filtered = dedupeModels(filterModels(cached.models, entry.models));
      logger.warn(`using cached catalog for "${entry.id}" after fetch failure: ${reason}`);
      return { loaded: { entry, apiKey, baseURL: cached.baseURL, models: filtered } };
    }
    logger.warn(`skipping provider "${entry.id}": ${reason}`);
    return {};
  }
}

async function loadAll(
  registry: Awaited<ReturnType<typeof readRegistry>>,
  logger: Logger,
  opts: { forceRefresh?: boolean; ctx?: Partial<PluginContext> } = {},
): Promise<LoadedProvider[]> {
  const auth = await readAuthJson();
  const enabled = Object.values(registry.providers).filter((p) => p.enabled);
  const cache = await readModelsCache().catch(() => emptyModelsCache());
  const now = Date.now();
  const ttlMs = resolveCacheTtlMs();

  const results = await Promise.all(
    enabled.map(async (entry) => {
      const apiKey = await resolveProviderKey(opts.ctx?.integration, entry, auth, logger);
      if (entry.apiKeyRequired && !apiKey) {
        logger.warn(`provider "${entry.id}" requires an API key but none was found`, {});
      }
      return loadProvider(entry, apiKey, logger, {
        forceRefresh: opts.forceRefresh,
        cache,
        now,
        ttlMs,
      });
    }),
  );

  let dirty = false;
  for (const res of results) {
    if (!res.cacheUpdated) continue;
    const entry = enabled.find((p) => p.id === res.cacheUpdated!.id);
    if (!entry) continue;
    cache.entries[res.cacheUpdated.id] = {
      configBaseURL: stripTrailingSlashes(entry.baseURL),
      baseURL: res.cacheUpdated.baseURL,
      fetchedAt: now,
      models: res.cacheUpdated.models,
    };
    dirty = true;
  }
  if (dirty) {
    await writeModelsCache(cache).catch((err) => {
      logger.warn(`failed to write model cache: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  return results
    .map((r) => r.loaded)
    .filter((p): p is LoadedProvider => p !== undefined);
}

export const OCP_RELOAD_COMMAND = "ocp-reload";

function applyLoadedProvider(
  editor: { add: (input: { info: Provider.Info; models: readonly Model.Info[] }) => void },
  provider: LoadedProvider,
) {
  const models = provider.models.map((raw) =>
    mapToModelInfo(raw, {
      providerID: provider.entry.id,
      package: OPENAI_COMPATIBLE_PACKAGE_V2,
    }),
  );
  const providerID = Provider.ID.make(provider.entry.id);
  const headers = provider.entry.headers;
  const info: Provider.Info = {
    ...Provider.Info.empty(providerID),
    name: provider.entry.name,
    activation: "enabled",
    package: OPENAI_COMPATIBLE_PACKAGE_V2,
    integrationID: provider.entry.id as Integration.ID,
    settings: {
      baseURL: provider.baseURL,
      apiKey: provider.apiKey || "not-needed",
    },
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  };

  editor.add({ info, models });
}

export default Plugin.define({
  id: "ocp",
  async setup(ctx) {
    const logger: Logger = defaultLogger;
    const source = { loaded: [] as LoadedProvider[] };

    let registry: Awaited<ReturnType<typeof readRegistry>> | undefined;
    try {
      registry = await readRegistry();
    } catch (err) {
      logger.error(`failed to read provider registry: ${err instanceof Error ? err.message : err}`);
    }

    if (registry) {
      // Integrations must exist before any credential is migrated or a
      // provider is handed to core for chat requests.
      await registerIntegrations(ctx, registry, logger);
      try {
        source.loaded = await loadAll(registry, logger, { ctx });
      } catch (err) {
        logger.error(`failed to load providers: ${err instanceof Error ? err.message : err}`);
      }
      try {
        await ctx.integration?.reload();
      } catch {
        // Registration already applied through the transform.
      }
    }

    if (source.loaded.length === 0) {
      logger.info("no enabled providers configured; run `ocp-setup` to add one");
    }

    // Always registered (even when empty) so a later reload can add providers
    // without an OpenCode restart. The callback reads `source.loaded` on every
    // replay instead of closing over a one-time snapshot.
    await ctx.provider.transform((editor) => {
      for (const provider of source.loaded) {
        applyLoadedProvider(editor, provider);
      }
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: OCP_RELOAD_COMMAND,
        description: "Re-fetch /v1/models and reload ocp providers without restarting OpenCode",
        execute: async ({ sessionID }) => {
          try {
            const registry = await readRegistry();
            await registerIntegrations(ctx, registry, logger);
            try {
              await ctx.integration?.reload();
            } catch {
              // Registration already applied through the transform.
            }
            const fresh = await loadAll(registry, logger, { forceRefresh: true, ctx });
            source.loaded = fresh;
            await ctx.provider.reload();
            try {
              await ctx.model.reload();
            } catch {
              // Provider changes already invalidate the model result; ignore.
            }
            const total = fresh.reduce((n, p) => n + p.models.length, 0);
            const summary =
              fresh.length === 0
                ? "ocp: reload finished — no enabled providers (run `ocp-setup` to add one)"
                : `ocp: reloaded ${total} model(s) from ${fresh.length} provider(s): ${fresh
                    .map((p) => `"${p.entry.id}" (${p.models.length})`)
                    .join(", ")}`;
            logger.info(summary);
            try {
              await ctx.session.synthetic({ sessionID, text: summary });
            } catch {
              // Session feedback is best-effort; reload already succeeded.
            }
          } catch (err) {
            const message = `ocp: reload failed: ${err instanceof Error ? err.message : String(err)}`;
            logger.error(message);
            try {
              await ctx.session.synthetic({ sessionID, text: message });
            } catch {
              // Ignore feedback errors.
            }
          }
        },
      });
    });
  },
});
