import { afterEach, describe, expect, test } from "bun:test";
import { providerConfigSeed } from "../src/providers/derive";
import { getProviderRegistryEntry } from "../src/providers/registry";
import { resolveProviderTransport, XAI_GROK_CLI_BASE_URL } from "../src/providers/xai-transport";
import { routedProviderConfig } from "../src/router";
import { resolveWireProtocolOverride } from "../src/server/adapter-resolve";
import { handleResponses } from "../src/server/responses/core";
import type { OcxConfig, OcxProviderConfig } from "../src/types";

const GROK_MODELS = [
  "grok-4.6",
  "grok-4.5",
  "grok-4.3",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
  "grok-build-0.1",
  "grok-composer-2.5-fast",
] as const;

const INBOUNDS = ["responses", "chat", "anthropic"] as const;

function xaiProvider(authMode: "oauth" | "key" = "key"): OcxProviderConfig {
  return {
    ...providerConfigSeed(getProviderRegistryEntry("xai")!),
    authMode,
    apiKey: authMode === "oauth" ? "oauth-token" : "xai-api-key",
  };
}

describe("xAI is Responses-only", () => {
  test("the canonical provider and every advertised Grok model use openai-responses", () => {
    expect(getProviderRegistryEntry("xai")?.adapter).toBe("openai-responses");
    expect(xaiProvider().adapter).toBe("openai-responses");

    for (const model of GROK_MODELS) {
      for (const inbound of INBOUNDS) {
        expect(resolveWireProtocolOverride("xai", model, xaiProvider(), inbound).adapter)
          .toBe("openai-responses");
      }
    }
  });

  test("a persisted pre-upgrade chat config is canonicalized to Responses", () => {
    const stale: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      apiKey: "oauth-token",
      defaultModel: "grok-4.5",
    };

    expect(routedProviderConfig("xai", stale)).toMatchObject({
      adapter: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
    });
  });

  test("OAuth keeps the Grok subscription endpoint without changing the Responses wire", () => {
    const effective = resolveProviderTransport("xai", xaiProvider("oauth"));

    expect(effective.adapter).toBe("openai-responses");
    expect(effective.baseUrl).toBe(XAI_GROK_CLI_BASE_URL);
    expect(effective.headers).toMatchObject({
      "x-grok-client-identifier": "opencodex",
      "x-xai-token-auth": "xai-grok-cli",
    });
  });
});

describe("xAI never reaches Chat Completions", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  async function drive(inboundWire: "responses" | "chat" | "anthropic"): Promise<string[]> {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_test\",\"status\":\"completed\",\"output\":[]}}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const config = { providers: { xai: xaiProvider("key") } } as unknown as OcxConfig;
    await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "xai/grok-4.6", input: "ping", stream: true }),
      }),
      config,
      { model: "", provider: "" },
      { inboundWire },
    );
    return urls;
  }

  for (const inbound of INBOUNDS) {
    test(`${inbound} inbound reaches /responses and never /chat/completions`, async () => {
      const urls = await drive(inbound);
      expect(urls.some(url => url.includes("/responses"))).toBe(true);
      expect(urls.some(url => url.includes("/chat/completions"))).toBe(false);
    });
  }
});
