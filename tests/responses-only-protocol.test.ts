import { afterEach, describe, expect, test } from "bun:test";
import { PROVIDER_REGISTRY } from "../src/providers/registry";
import { startServer } from "../src/server";
import { validateConfigCandidate } from "../src/config";

describe("Responses-only protocol surface", () => {
  const servers: Array<ReturnType<typeof startServer>> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  test("the provider catalog exposes no Chat Completions upstream", () => {
    expect(PROVIDER_REGISTRY.some(provider => provider.adapter === "openai-chat")).toBe(false);
    expect(PROVIDER_REGISTRY.map(provider => provider.id)).toEqual([
      "openai",
      "cursor",
      "xai",
      "command-code",
      "anthropic",
      "anthropic-apikey",
      "kiro",
      "openai-apikey",
      "umans",
      "google",
      "google-vertex",
      "google-antigravity",
      "azure-openai",
      "volcengine-agent-plan",
      "xiaomi",
      "cloudflare-ai-gateway",
    ]);
  });

  test("the HTTP service does not expose Chat Completions", async () => {
    const server = startServer(0);
    servers.push(server);

    const response = await fetch(new URL("/v1/chat/completions", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "xai/grok-4.6", messages: [{ role: "user", content: "hi" }] }),
    });

    expect(response.status).toBe(404);
  });

  test("legacy Chat adapter configuration is rejected", () => {
    const result = validateConfigCandidate({
      providers: {
        legacy: { adapter: "openai-chat", baseUrl: "https://example.test/v1" },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("openai-responses");
  });
});
