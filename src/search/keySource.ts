import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Where a foundation search provider should source its API key from. A "source"
 * is a pi provider id whose stored api-key credential we reuse (e.g. resolve
 * anthropic's search key from the `anthropic-apikey` provider instead of the
 * OAuth-backed `anthropic` provider).
 *
 * Two sentinel values:
 *  - "default": use the provider's own id (normal behaviour).
 *  - "env":     ignore stored credentials, use env-var fallback only.
 */
export const KEY_SOURCE_DEFAULT = "default";
export const KEY_SOURCE_ENV = "env";

/** Runtime overrides set via /search-key: pi provider name -> source id. */
const runtimeOverrides = new Map<string, string>();

/** Set (or clear, when "default") the runtime key source for a pi provider. */
export function setKeySource(piProvider: string, sourceId: string | undefined): void {
  if (!sourceId || sourceId === KEY_SOURCE_DEFAULT) {
    runtimeOverrides.delete(piProvider);
  } else {
    runtimeOverrides.set(piProvider, sourceId);
  }
}

/**
 * Resolve the effective key source for a pi provider, or undefined when using
 * the default. Precedence: runtime (/search-key) > env
 * PI_SEARCH_KEY_PROVIDER_<PROVIDER> > default.
 */
export function getKeySource(piProvider: string): string | undefined {
  const runtime = runtimeOverrides.get(piProvider);
  if (runtime) return runtime;
  const envName = `PI_SEARCH_KEY_PROVIDER_${piProvider.toUpperCase().replace(/-/g, "_")}`;
  const value = process.env[envName];
  const trimmed = value?.trim();
  return trimmed || undefined;
}

// Older pi exposed authStorage; current pi exposes non-secret registry methods.
interface LegacyStorage { list(): string[]; get(id: string): { type: string } | undefined }
function legacyStorage(ctx: ExtensionContext): LegacyStorage | undefined {
  return (ctx.modelRegistry as unknown as { authStorage?: LegacyStorage }).authStorage;
}

/** Fail closed when a credential's type cannot be checked; never forward an unknown token. */
export function isOAuthCredential(ctx: ExtensionContext, providerId: string): boolean {
  try {
    const stored = legacyStorage(ctx);
    if (stored) return stored.get(providerId)?.type === "oauth";
    const model = ctx.modelRegistry.getAll().find((model) => model.provider === providerId);
    return !model || ctx.modelRegistry.isUsingOAuth(model);
  } catch { return true; }
}

/** Configured non-OAuth providers (stored API-key providers on older pi). */
export function listApiKeyProviders(ctx: ExtensionContext): string[] {
  try {
    const stored = legacyStorage(ctx);
    if (stored) return stored.list().filter((id) => stored.get(id)?.type === "api_key");
    return [...new Set(ctx.modelRegistry.getAll().map((model) => model.provider))]
      .filter((id) => ctx.modelRegistry.getProviderAuthStatus(id).configured && !isOAuthCredential(ctx, id));
  } catch { return []; }
}
