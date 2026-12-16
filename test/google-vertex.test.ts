import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
  buildVertexUrl,
  clearVertexTokenCache,
  decodeAdcConfig,
  googleVertexProvider,
} from "../src/search/providers/google-vertex";
import { getKeySource } from "../src/search/keySource";

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
  } catch (err) {
    restore();
    throw err;
  }
}

test("buildVertexUrl formats Express, global, multi-regional, and regional endpoints", () => {
  assert.equal(
    buildVertexUrl("gemini-2.5-flash"),
    "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    buildVertexUrl("gemini-2.5-flash", { project: "my-proj", location: "global", credentialsPath: "/tmp/adc.json" }),
    "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    buildVertexUrl("gemini-2.5-flash", { project: "my-proj", location: "us", credentialsPath: "/tmp/adc.json" }),
    "https://aiplatform.us.rep.googleapis.com/v1/projects/my-proj/locations/us/publishers/google/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    buildVertexUrl("gemini-2.5-flash", { project: "my-proj", location: "us-central1", credentialsPath: "/tmp/adc.json" }),
    "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
  );
});

test("resolveKey supports Pi provider env ADC, Express API key, and env fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-search-vertex-"));
  const adcPath = join(dir, "adc.json");
  writeFileSync(adcPath, JSON.stringify({ type: "authorized_user" }));

  try {
    await withEnv(
      {
        GOOGLE_CLOUD_API_KEY: undefined,
        GOOGLE_CLOUD_PROJECT: undefined,
        GCLOUD_PROJECT: undefined,
        GOOGLE_CLOUD_LOCATION: undefined,
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
      },
      async () => {
        // 1. Pi provider env with <authenticated> placeholder resolves ADC config.
        const adcCtx = {
          modelRegistry: {
            getAll: () => [{ provider: "google-vertex" }],
            isUsingOAuth: () => false,
            getApiKeyAndHeaders: async () => ({
              ok: true,
              apiKey: "<authenticated>",
              env: {
                GOOGLE_CLOUD_PROJECT: "proj-from-pi",
                GOOGLE_CLOUD_LOCATION: "global",
                GOOGLE_APPLICATION_CREDENTIALS: adcPath,
              },
            }),
          },
        } as any;
        const resolvedAdc = await googleVertexProvider.resolveKey(adcCtx);
        assert.ok(resolvedAdc);
        assert.deepEqual(decodeAdcConfig(resolvedAdc), {
          project: "proj-from-pi",
          location: "global",
          credentialsPath: adcPath,
        });

        // 2. Real Express API key from Pi provider takes precedence over ADC.
        const keyCtx = {
          modelRegistry: {
            getAll: () => [{ provider: "google-vertex" }],
            isUsingOAuth: () => false,
            getApiKeyAndHeaders: async () => ({
              ok: true,
              apiKey: "vertex-express-key",
            }),
          },
        } as any;
        assert.equal(await googleVertexProvider.resolveKey(keyCtx), "vertex-express-key");

        // 3. Missing config returns undefined.
        const emptyCtx = { modelRegistry: { getAll: () => [] } } as any;
        assert.equal(await googleVertexProvider.resolveKey(emptyCtx), undefined);
      },
    );

    // 4. GOOGLE_CLOUD_API_KEY env fallback.
    await withEnv({ GOOGLE_CLOUD_API_KEY: "env-vertex-key" }, async () => {
      const emptyCtx = { modelRegistry: { getAll: () => [] } } as any;
      assert.equal(await googleVertexProvider.resolveKey(emptyCtx), "env-vertex-key");
    });

    // 5. gcloud auth login credentials.db without ADC JSON file.
    const gcloudDir = mkdtempSync(join(tmpdir(), "pi-search-gcloud-"));
    try {
      writeFileSync(join(gcloudDir, "credentials.db"), "");
      await withEnv(
        {
          GOOGLE_CLOUD_API_KEY: undefined,
          GOOGLE_CLOUD_PROJECT: "gcloud-proj",
          GOOGLE_CLOUD_LOCATION: "global",
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          CLOUDSDK_CONFIG: gcloudDir,
        },
        async () => {
          const emptyCtx = { modelRegistry: { getAll: () => [] } } as any;
          const resolved = await googleVertexProvider.resolveKey(emptyCtx);
          assert.ok(resolved);
          assert.deepEqual(decodeAdcConfig(resolved), {
            project: "gcloud-proj",
            location: "global",
            gcloudConfigDir: gcloudDir,
          });
        },
      );
    } finally {
      rmSync(gcloudDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search executes Vertex Express and ADC requests and filters thought parts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-search-vertex-"));
  const adcPath = join(dir, "adc.json");
  writeFileSync(
    adcPath,
    JSON.stringify({
      type: "authorized_user",
      client_id: "cid",
      client_secret: "csec",
      refresh_token: "rtok",
      quota_project_id: "quota-proj",
    }),
  );

  const origFetch = globalThis.fetch;
  clearVertexTokenCache();
  try {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers, body: String(init?.body ?? "") });

      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "adc-access-token", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal reasoning", thought: true },
                  { text: "Grounded answer." },
                ],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: "https://example.com/a", title: "Example A" } },
                  { web: { uri: "https://example.com/a", title: "Duplicate A" } },
                  { web: { uri: "https://example.com/b", title: "Example B" } },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    // Express API key search
    const expressRes = await googleVertexProvider.search("latest pi", {}, "express-key", undefined);
    assert.equal(expressRes.provider, "google-vertex");
    assert.equal(expressRes.answer, "Grounded answer.");
    assert.deepEqual(expressRes.results, [
      { title: "Example A", url: "https://example.com/a" },
      { title: "Example B", url: "https://example.com/b" },
    ]);
    assert.equal(calls[0].headers["x-goog-api-key"], "express-key");
    const parsedBody = JSON.parse(calls[0].body);
    assert.equal(parsedBody.contents[0].role, "user");
    assert.deepEqual(parsedBody.tools, [{ google_search: {} }]);

    // ADC search (first call refreshes token, second call reuses cache)
    const adcKey = `vertex-adc:${JSON.stringify({
      project: "my-proj",
      location: "us-central1",
      credentialsPath: adcPath,
    })}`;
    await googleVertexProvider.search("q1", {}, adcKey, undefined);
    await googleVertexProvider.search("q2", {}, adcKey, undefined);

    const tokenCalls = calls.filter((c) => c.url === "https://oauth2.googleapis.com/token");
    assert.equal(tokenCalls.length, 1);
    const vertexCall = calls.find((c) => c.url.includes("us-central1-aiplatform.googleapis.com"));
    assert.ok(vertexCall);
    assert.equal(vertexCall.headers.authorization, "Bearer adc-access-token");
    assert.equal(vertexCall.headers["x-goog-user-project"], "quota-proj");
  } finally {
    globalThis.fetch = origFetch;
    clearVertexTokenCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search uses gcloud auth print-access-token when no ADC file is present and caches it", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "pi-search-gcloud-bin-"));
  const countFile = join(binDir, "count");
  const fakeGcloud = join(binDir, "gcloud");
  writeFileSync(
    fakeGcloud,
    `#!/bin/sh\necho x >> "${countFile}"\nif [ "$1" = "auth" ] && [ "$2" = "print-access-token" ]; then\n  echo "gcloud-login-token"\n  exit 0\nfi\nexit 1\n`,
  );
  chmodSync(fakeGcloud, 0o755);

  const origFetch = globalThis.fetch;
  clearVertexTokenCache();
  try {
    const authHeaders: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeaders.push(headers.authorization ?? "");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "From gcloud login." }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` }, async () => {
      const key = `vertex-adc:${JSON.stringify({ project: "my-proj", location: "global" })}`;
      const res1 = await googleVertexProvider.search("q1", {}, key, undefined);
      const res2 = await googleVertexProvider.search("q2", {}, key, undefined);
      assert.equal(res1.answer, "From gcloud login.");
      assert.equal(res2.answer, "From gcloud login.");
      assert.deepEqual(authHeaders, ["Bearer gcloud-login-token", "Bearer gcloud-login-token"]);
    });

    const { readFileSync } = await import("node:fs");
    assert.equal(readFileSync(countFile, "utf8").trim().split("\n").length, 1);
  } finally {
    globalThis.fetch = origFetch;
    clearVertexTokenCache();
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("ADC fallback to gcloud login only runs for default ADC and passes CLOUDSDK_CONFIG", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-search-fallback-"));
  const badAdcPath = join(dir, "bad-adc.json");
  const gcloudConfigDir = join(dir, "gcloud-cfg");
  writeFileSync(
    badAdcPath,
    JSON.stringify({
      type: "authorized_user",
      client_id: "cid",
      client_secret: "csec",
      refresh_token: "expired",
    }),
  );
  const fakeGcloud = join(dir, "gcloud");
  writeFileSync(
    fakeGcloud,
    `#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "print-access-token" ]; then\n  echo "fallback-token:$CLOUDSDK_CONFIG"\n  exit 0\nfi\nexit 1\n`,
  );
  chmodSync(fakeGcloud, 0o755);

  const origFetch = globalThis.fetch;
  clearVertexTokenCache();
  try {
    let seenAuth = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response("invalid_grant", { status: 400 });
      }
      seenAuth = ((init?.headers ?? {}) as Record<string, string>).authorization ?? "";
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "Recovered." }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withEnv({ PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` }, async () => {
      // Explicit GOOGLE_APPLICATION_CREDENTIALS (allowGcloudFallback omitted) must fail instead of switching identity.
      const explicitKey = `vertex-adc:${JSON.stringify({
        project: "my-proj",
        location: "global",
        credentialsPath: badAdcPath,
        gcloudConfigDir,
      })}`;
      await assert.rejects(
        () => googleVertexProvider.search("q", {}, explicitKey, undefined),
        /Google ADC token refresh HTTP 400/,
      );

      // Default ADC (allowGcloudFallback: true) falls back to gcloud auth print-access-token with CLOUDSDK_CONFIG.
      const defaultKey = `vertex-adc:${JSON.stringify({
        project: "my-proj",
        location: "global",
        credentialsPath: badAdcPath,
        gcloudConfigDir,
        allowGcloudFallback: true,
      })}`;
      const res = await googleVertexProvider.search("q", {}, defaultKey, undefined);
      assert.equal(res.answer, "Recovered.");
      assert.equal(seenAuth, `Bearer fallback-token:${gcloudConfigDir}`);
    });
  } finally {
    globalThis.fetch = origFetch;
    clearVertexTokenCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decodeAdcConfig ignores malformed values and keySource normalizes hyphens", async () => {
  assert.equal(decodeAdcConfig("vertex-adc:not-json"), undefined);
  assert.equal(decodeAdcConfig("vertex-adc:{}"), undefined);
  await withEnv({ PI_SEARCH_KEY_PROVIDER_GOOGLE_VERTEX: "custom-vertex-key" }, () => {
    assert.equal(getKeySource("google-vertex"), "custom-vertex-key");
  });
});
