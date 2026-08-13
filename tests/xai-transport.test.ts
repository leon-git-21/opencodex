import { describe, expect, test } from "bun:test";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../src/adapters/openai-responses";
import { buildModelsRequest } from "../src/oauth";
import { providerConfigSeed } from "../src/providers/derive";
import { getProviderRegistryEntry } from "../src/providers/registry";
import {
  resolveProviderTransport,
  deriveXaiConvId,
  XAI_CONV_ID_HEADER,
  XAI_GROK_CLI_BASE_URL,
  XAI_GROK_CLIENT_VERSION,
} from "../src/providers/xai-transport";
import { restoreRoutedCustomCalls } from "../src/responses/custom-tool-compat";
import { createRoutedCustomToolRestoreBlockRewrite } from "../src/server/responses-custom-tool-repair";
import type { OcxParsedRequest, OcxProviderConfig } from "../src/types";
import { withTestTranslatorBudget } from "./helpers/translator-budget";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OMITTED = [
  "x-grok-model-override",
  "x-grok-agent-id",
  "x-grok-turn-idx",
  "x-grok-deployment-id",
  "x-grok-user-id",
  "x-grok-client-mode",
] as const;

const createResponsesPassthroughAdapter = (
  ...args: Parameters<typeof createResponsesPassthroughAdapterProduction>
) => withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

function provider(authMode: "oauth" | "key"): OcxProviderConfig {
  return {
    ...providerConfigSeed(getProviderRegistryEntry("xai")!),
    authMode,
    apiKey: authMode === "oauth" ? "oauth-token" : "xai-api-key",
  };
}

function parsed(): OcxParsedRequest {
  return {
    modelId: "grok-4.5",
    context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
    stream: true,
    options: { reasoning: "low", promptCacheKey: "codex-session-abc" },
    _rawBody: {
      model: "grok-4.5",
      input: "hi",
      stream: true,
      prompt_cache_key: "codex-session-abc",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply a patch",
          format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" },
        },
      ],
    },
  };
}

function buildRequest(authMode: "oauth" | "key") {
  const effective = resolveProviderTransport("xai", provider(authMode), "codex-session-abc");
  return {
    effective,
    request: createResponsesPassthroughAdapter(effective).buildRequest(parsed(), {
      headers: new Headers(),
    }),
  };
}

describe("xAI Responses transport selection", () => {
  test("OAuth selects the Grok subscription Responses endpoint and required headers", () => {
    const { effective, request } = buildRequest("oauth");

    expect(effective.adapter).toBe("openai-responses");
    expect(effective.baseUrl).toBe(XAI_GROK_CLI_BASE_URL);
    expect(request.url).toBe(`${XAI_GROK_CLI_BASE_URL}/responses`);
    expect(request.headers).toMatchObject({
      Authorization: "Bearer oauth-token",
      "x-grok-client-identifier": "opencodex",
      "x-grok-client-version": XAI_GROK_CLIENT_VERSION,
      "x-xai-token-auth": "xai-grok-cli",
    });
  });

  test("OAuth model discovery continues to use the subscription transport", () => {
    const request = buildModelsRequest(provider("oauth"), "oauth-token", "xai");

    expect(request.url).toBe(`${XAI_GROK_CLI_BASE_URL}/models`);
    expect(request.headers).toMatchObject({
      Authorization: "Bearer oauth-token",
      "x-grok-client-identifier": "opencodex",
      "x-grok-client-version": XAI_GROK_CLIENT_VERSION,
      "x-xai-token-auth": "xai-grok-cli",
    });
  });

  test("API key selects the public xAI Responses endpoint without subscription headers", () => {
    const { effective, request } = buildRequest("key");
    const modelsRequest = buildModelsRequest(provider("key"), "xai-api-key", "xai");

    expect(effective.adapter).toBe("openai-responses");
    expect(request.url).toBe("https://api.x.ai/v1/responses");
    expect(modelsRequest.url).toBe("https://api.x.ai/v1/models");
    expect(request.headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: "Bearer xai-api-key",
    });
    expect(request.headers["x-xai-token-auth"]).toBeUndefined();
  });

  test("custom providers and configured header overrides remain untouched", () => {
    const custom = provider("oauth");
    custom.headers = { "x-grok-client-version": "0.2.94", "x-custom": "kept" };

    expect(resolveProviderTransport("custom-xai", custom)).toBe(custom);
    expect(resolveProviderTransport("xai", custom).headers).toMatchObject({
      "x-grok-client-version": "0.2.94",
      "x-custom": "kept",
      "x-grok-client-identifier": "opencodex",
      "x-xai-token-auth": "xai-grok-cli",
    });
  });
});

describe("xAI Responses preserves Codex-native request semantics", () => {
  test("prompt_cache_key stays in the Responses body", () => {
    const body = JSON.parse(buildRequest("key").request.body) as Record<string, unknown>;
    expect(body.prompt_cache_key).toBe("codex-session-abc");
  });

  test("freeform apply_patch becomes an xAI-supported function without using Chat Completions", () => {
    const body = JSON.parse(buildRequest("key").request.body) as {
      tools: Array<Record<string, unknown>>;
    };

    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toMatchObject({
      type: "function",
      name: "apply_patch",
      parameters: {
        type: "object",
        properties: { input: { type: "string" } },
        required: ["input"],
      },
    });
  });

  test("an xAI function call is restored to the Codex custom_tool_call shape", () => {
    const restored = restoreRoutedCustomCalls(
      {
        type: "function_call",
        id: "fc_probe",
        call_id: "call_probe",
        name: "apply_patch",
        arguments: JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
      },
      new Set(["apply_patch"]),
    );

    expect(restored).toEqual({
      changed: true,
      value: {
        type: "custom_tool_call",
        id: "ctc_probe",
        call_id: "call_probe",
        name: "apply_patch",
        input: "*** Begin Patch\n*** End Patch",
      },
    });
  });

  test("streamed xAI function events are restored to custom-tool events", () => {
    const rewrite = createRoutedCustomToolRestoreBlockRewrite(new Set(["apply_patch"]));
    const added = rewrite(`event: response.output_item.added\ndata: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "function_call",
        id: "fc_probe",
        call_id: "call_probe",
        name: "apply_patch",
        arguments: "",
      },
    })}\n\n`);
    const done = rewrite(`event: response.function_call_arguments.done\ndata: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "fc_probe",
      arguments: JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
    })}\n\n`);

    expect(added.join("")).toContain('"type":"custom_tool_call"');
    expect(added.join("")).toContain('"id":"ctc_probe"');
    expect(done.join("")).toContain("response.custom_tool_call_input.done");
    expect(done.join("")).toContain('"input":"*** Begin Patch\\n*** End Patch"');
  });
});

function lower(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

async function capture(authMode: "oauth" | "key", calls = 1) {
  const seen: Headers[] = [];
  const configured = provider(authMode) as OcxProviderConfig & { fetch?: typeof globalThis.fetch };
  configured.fetch = async (_input, init) => {
    seen.push(new Headers(init?.headers));
    return new Response("{}", { status: 200 });
  };
  const effective = resolveProviderTransport("xai", configured, "codex-session-abc");
  const request = createResponsesPassthroughAdapter(effective).buildRequest(parsed(), {
    headers: new Headers(),
  });
  for (let index = 0; index < calls; index += 1) {
    await effective.fetch!(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
  }
  return { effective, seen };
}

describe("xAI outbound compatibility headers", () => {
  test("OAuth snapshot is exact on the Responses request", async () => {
    const { effective, seen } = await capture("oauth");
    expect(effective.baseUrl).toBe(XAI_GROK_CLI_BASE_URL);
    expect(lower(seen[0])).toEqual({
      authorization: "Bearer oauth-token",
      "content-type": "application/json",
      "user-agent": `opencodex-grok/${XAI_GROK_CLIENT_VERSION}`,
      "x-authenticateresponse": "authenticate-response",
      "x-grok-client-identifier": "opencodex",
      "x-grok-client-version": XAI_GROK_CLIENT_VERSION,
      "x-grok-conv-id": deriveXaiConvId("codex-session-abc"),
      "x-grok-req-id": expect.stringMatching(UUID_V4),
      "x-grok-session-id": deriveXaiConvId("codex-session-abc"),
      "x-xai-token-auth": "xai-grok-cli",
    });
    for (const name of OMITTED) expect(seen[0].has(name)).toBe(false);
  });

  test("API-key snapshot has no subscription-only headers", async () => {
    const { effective, seen } = await capture("key");
    expect(effective.baseUrl).toBe("https://api.x.ai/v1");
    expect(lower(seen[0])).toEqual({
      authorization: "Bearer xai-api-key",
      "content-type": "application/json",
      "user-agent": `opencodex-grok/${XAI_GROK_CLIENT_VERSION}`,
      "x-grok-conv-id": deriveXaiConvId("codex-session-abc"),
      "x-grok-req-id": expect.stringMatching(UUID_V4),
      "x-grok-session-id": deriveXaiConvId("codex-session-abc"),
    });
    for (const name of [
      "x-authenticateresponse",
      "x-grok-client-identifier",
      "x-grok-client-version",
      "x-xai-token-auth",
      ...OMITTED,
    ]) expect(seen[0].has(name)).toBe(false);
  });

  test("one resolved transport pins the request id and cache affinity across retries", async () => {
    const { seen } = await capture("oauth", 2);
    expect(seen).toHaveLength(2);
    expect(seen[1].get("x-grok-req-id")).toBe(seen[0].get("x-grok-req-id"));
    expect(seen[1].get(XAI_CONV_ID_HEADER)).toBe(seen[0].get(XAI_CONV_ID_HEADER));
  });

  test("mixed-case caller overrides win without duplicate headers", async () => {
    const seen: Headers[] = [];
    const configured = provider("oauth") as OcxProviderConfig & { fetch?: typeof globalThis.fetch };
    configured.headers = { "user-agent": "custom-agent", "X-Grok-Req-Id": "caller-id" };
    configured.fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers));
      return new Response("{}", { status: 200 });
    };
    const effective = resolveProviderTransport("xai", configured, "codex-session-abc");
    const request = createResponsesPassthroughAdapter(effective).buildRequest(parsed(), {
      headers: new Headers(),
    });
    await effective.fetch!(request.url, { headers: request.headers });

    expect(seen[0].get("user-agent")).toBe("custom-agent");
    expect(seen[0].get("x-grok-req-id")).toBe("caller-id");
    expect([...seen[0].keys()].filter(name => name === "user-agent")).toHaveLength(1);
    expect([...seen[0].keys()].filter(name => name === "x-grok-req-id")).toHaveLength(1);
  });
});
