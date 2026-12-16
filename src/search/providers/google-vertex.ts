import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SearchProvider, SearchResult } from "../types";
import { envKey } from "../keys";
import { getKeySource, isOAuthCredential, KEY_SOURCE_ENV } from "../keySource";

const execFileAsync = promisify(execFile);

const DEFAULT_MODEL = "gemini-2.5-flash";
const ADC_PREFIX = "vertex-adc:";
const GCP_VERTEX_CREDENTIALS_MARKER = "gcp-vertex-credentials";
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const GCLOUD_TOKEN_TTL_MS = 45 * 60_000;
const GCLOUD_LOGIN_CACHE_KEY = "gcloud-login";

export interface VertexAdcConfig {
  project: string;
  location: string;
  /** Path to ADC JSON file, or omitted when using `gcloud auth login` credentials. */
  credentialsPath?: string;
  /** Explicit CLOUDSDK_CONFIG directory when configured outside process.env. */
  gcloudConfigDir?: string;
  /** Allow falling back to `gcloud auth login` when the default ADC file fails. */
  allowGcloudFallback?: boolean;
}

interface CachedToken {
  accessToken: string;
  quotaProjectId?: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

/** Clear the in-memory ADC token cache (used by tests). */
export function clearVertexTokenCache(): void {
  tokenCache.clear();
}

function isRealApiKey(value: string | undefined): value is string {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (trimmed === GCP_VERTEX_CREDENTIALS_MARKER) return false;
  if (/^<[^>]+>$/.test(trimmed)) return false;
  return true;
}

function encodeAdcConfig(config: VertexAdcConfig): string {
  return `${ADC_PREFIX}${JSON.stringify(config)}`;
}

export function decodeAdcConfig(key: string): VertexAdcConfig | undefined {
  if (!key.startsWith(ADC_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(key.slice(ADC_PREFIX.length)) as Partial<VertexAdcConfig> | null;
    if (!parsed || typeof parsed.project !== "string" || typeof parsed.location !== "string") {
      return undefined;
    }
    return {
      project: parsed.project,
      location: parsed.location,
      ...(typeof parsed.credentialsPath === "string" ? { credentialsPath: parsed.credentialsPath } : {}),
      ...(typeof parsed.gcloudConfigDir === "string" ? { gcloudConfigDir: parsed.gcloudConfigDir } : {}),
      ...(typeof parsed.allowGcloudFallback === "boolean"
        ? { allowGcloudFallback: parsed.allowGcloudFallback }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** Build the Vertex AI generateContent URL for Express mode or ADC mode. */
export function buildVertexUrl(model: string, adc?: VertexAdcConfig): string {
  const encodedModel = encodeURIComponent(model);
  if (!adc) {
    return `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodedModel}:generateContent`;
  }
  const { project, location } = adc;
  const host =
    location === "global"
      ? "aiplatform.googleapis.com"
      : location === "us" || location === "eu"
        ? `aiplatform.${location}.rep.googleapis.com`
        : `${location}-aiplatform.googleapis.com`;
  return (
    `https://${host}/v1/projects/${encodeURIComponent(project)}` +
    `/locations/${encodeURIComponent(location)}/publishers/google/models/${encodedModel}:generateContent`
  );
}

function firstTrimmed(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function getExplicitGcloudConfigDir(providerEnv?: Record<string, string>): string | undefined {
  return firstTrimmed(providerEnv?.CLOUDSDK_CONFIG, envKey("CLOUDSDK_CONFIG"));
}

function getGcloudConfigDir(providerEnv?: Record<string, string>): string {
  return getExplicitGcloudConfigDir(providerEnv) ?? join(homedir(), ".config", "gcloud");
}

async function resolveProviderAuth(
  ctx: ExtensionContext,
  sourceId: string,
): Promise<{ apiKey?: string; env?: Record<string, string> }> {
  if (isOAuthCredential(ctx, sourceId)) return {};

  try {
    const registry = ctx.modelRegistry as unknown as {
      getAll?: () => Array<{ provider: string }>;
      getApiKeyAndHeaders?: (model: { provider: string }) => Promise<
        { ok: true; apiKey?: string; env?: Record<string, string> } | { ok: false; error: string }
      >;
      getApiKeyForProvider?: (id: string) => Promise<string | undefined>;
    };

    const model = registry.getAll?.().find((m) => m.provider === sourceId);
    if (model && typeof registry.getApiKeyAndHeaders === "function") {
      const auth = await registry.getApiKeyAndHeaders(model);
      if (auth.ok) {
        return {
          apiKey: isRealApiKey(auth.apiKey) ? auth.apiKey.trim() : undefined,
          env: auth.env,
        };
      }
    }

    if (typeof registry.getApiKeyForProvider === "function") {
      const key = await registry.getApiKeyForProvider(sourceId);
      return { apiKey: isRealApiKey(key) ? key.trim() : undefined };
    }
  } catch {
    // Ignore registry errors and fall back to environment variables.
  }

  return {};
}

async function getAdcAccessToken(
  credentialsPath: string,
  signal: AbortSignal | undefined,
): Promise<{ accessToken: string; quotaProjectId?: string }> {
  const cached = tokenCache.get(credentialsPath);
  if (cached && Date.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
    return { accessToken: cached.accessToken, quotaProjectId: cached.quotaProjectId };
  }

  const raw = JSON.parse(readFileSync(credentialsPath, "utf8")) as {
    type?: string;
    client_id?: string;
    client_secret?: string;
    refresh_token?: string;
    quota_project_id?: string;
  };
  const quotaProjectId = raw.quota_project_id?.trim() || undefined;

  if (raw.type === "authorized_user" && raw.client_id && raw.client_secret && raw.refresh_token) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: raw.client_id,
      client_secret: raw.client_secret,
      refresh_token: raw.refresh_token,
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Google ADC token refresh HTTP ${res.status}: ${await res.text()}`);
    }
    const tokenData = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!tokenData.access_token) {
      throw new Error("Google ADC token refresh did not return an access token.");
    }
    const expiresInMs = (tokenData.expires_in ?? 3600) * 1000;
    tokenCache.set(credentialsPath, {
      accessToken: tokenData.access_token,
      quotaProjectId,
      expiresAt: Date.now() + expiresInMs,
    });
    return { accessToken: tokenData.access_token, quotaProjectId };
  }

  const { stdout } = await execFileAsync(
    "gcloud",
    ["auth", "application-default", "print-access-token"],
    {
      env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: credentialsPath },
      signal,
    },
  );
  const accessToken = stdout.trim();
  if (!accessToken) {
    throw new Error("gcloud did not return an Application Default Credentials access token.");
  }
  tokenCache.set(credentialsPath, {
    accessToken,
    quotaProjectId,
    expiresAt: Date.now() + GCLOUD_TOKEN_TTL_MS,
  });
  return { accessToken, quotaProjectId };
}

async function getGcloudLoginToken(
  gcloudConfigDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ accessToken: string; quotaProjectId?: string }> {
  const cacheKey = gcloudConfigDir ? `${GCLOUD_LOGIN_CACHE_KEY}:${gcloudConfigDir}` : GCLOUD_LOGIN_CACHE_KEY;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
    return { accessToken: cached.accessToken };
  }

  const execEnv = gcloudConfigDir
    ? { ...process.env, CLOUDSDK_CONFIG: gcloudConfigDir }
    : process.env;
  const { stdout } = await execFileAsync("gcloud", ["auth", "print-access-token"], {
    env: execEnv,
    signal,
  });
  const accessToken = stdout.trim();
  if (!accessToken) {
    throw new Error("gcloud auth print-access-token did not return an access token.");
  }
  tokenCache.set(cacheKey, {
    accessToken,
    expiresAt: Date.now() + GCLOUD_TOKEN_TTL_MS,
  });
  return { accessToken };
}

async function getVertexAccessToken(
  adc: VertexAdcConfig,
  signal: AbortSignal | undefined,
): Promise<{ accessToken: string; quotaProjectId?: string }> {
  if (!adc.credentialsPath) {
    return getGcloudLoginToken(adc.gcloudConfigDir, signal);
  }
  try {
    return await getAdcAccessToken(adc.credentialsPath, signal);
  } catch (adcError) {
    if (signal?.aborted || !adc.allowGcloudFallback) throw adcError;
    try {
      return await getGcloudLoginToken(adc.gcloudConfigDir, signal);
    } catch {
      throw adcError;
    }
  }
}

/**
 * Foundation-model search via Google Vertex AI Gemini with Search grounding.
 * Supports Vertex AI Express API keys, Application Default Credentials, and
 * `gcloud auth login` tokens.
 */
export const googleVertexProvider: SearchProvider = {
  id: "google-vertex",
  label: "Google Vertex AI (search grounding)",
  kind: "foundation",
  piProvider: "google-vertex",

  async resolveKey(ctx) {
    const source = getKeySource("google-vertex");
    let providerEnv: Record<string, string> | undefined;

    if (source !== KEY_SOURCE_ENV) {
      const sourceId = source ?? "google-vertex";
      const resolved = await resolveProviderAuth(ctx, sourceId);
      if (resolved.apiKey) return resolved.apiKey;
      providerEnv = resolved.env;
    }

    const explicitApiKey = firstTrimmed(
      providerEnv?.GOOGLE_CLOUD_API_KEY,
      envKey("GOOGLE_CLOUD_API_KEY"),
    );
    if (explicitApiKey) return explicitApiKey;

    const project = firstTrimmed(
      providerEnv?.GOOGLE_CLOUD_PROJECT,
      providerEnv?.GCLOUD_PROJECT,
      envKey("GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"),
    );
    const location = firstTrimmed(
      providerEnv?.GOOGLE_CLOUD_LOCATION,
      envKey("GOOGLE_CLOUD_LOCATION"),
    );
    if (!project || !location) return undefined;

    const explicitAdcPath = firstTrimmed(
      providerEnv?.GOOGLE_APPLICATION_CREDENTIALS,
      envKey("GOOGLE_APPLICATION_CREDENTIALS"),
    );
    const explicitGcloudDir = getExplicitGcloudConfigDir(providerEnv);
    const gcloudDir = getGcloudConfigDir(providerEnv);
    const adcPath = explicitAdcPath ?? join(gcloudDir, "application_default_credentials.json");

    if (existsSync(adcPath)) {
      return encodeAdcConfig({
        project,
        location,
        credentialsPath: adcPath,
        ...(explicitGcloudDir ? { gcloudConfigDir: explicitGcloudDir } : {}),
        ...(!explicitAdcPath ? { allowGcloudFallback: true } : {}),
      });
    }
    if (!explicitAdcPath && existsSync(join(gcloudDir, "credentials.db"))) {
      return encodeAdcConfig({
        project,
        location,
        ...(explicitGcloudDir ? { gcloudConfigDir: explicitGcloudDir } : {}),
      });
    }

    return undefined;
  },

  async search(query, _opts, key, signal) {
    const model = envKey("PI_SEARCH_MODEL") ?? DEFAULT_MODEL;
    const adc = decodeAdcConfig(key);
    const url = buildVertexUrl(model, adc);

    const headers: Record<string, string> = {
      "content-type": "application/json",
    };

    if (adc) {
      const { accessToken, quotaProjectId } = await getVertexAccessToken(adc, signal);
      headers.authorization = `Bearer ${accessToken}`;
      if (quotaProjectId) {
        headers["x-goog-user-project"] = quotaProjectId;
      }
    } else {
      headers["x-goog-api-key"] = key;
    }

    const res = await fetch(url, {
      method: "POST",
      signal,
      headers,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: query }] }],
        tools: [{ google_search: {} }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Vertex AI search HTTP ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        groundingMetadata?: {
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        };
      }>;
    };

    const candidate = data.candidates?.[0];
    const answer = (candidate?.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
      const uri = chunk.web?.uri;
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      results.push({ title: chunk.web?.title ?? uri, url: uri });
    }

    return {
      query,
      provider: "google-vertex",
      answer: answer || undefined,
      results,
    };
  },
};
