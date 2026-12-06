import { ChatOpenAI } from "@langchain/openai";
import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { z } from "zod";
import {
  gatewayProvidersFromEnv,
  loadModelProfiles,
  routeChain,
  type GatewayProviders,
  type ModelProfile,
} from "@commerce/agent-config";

/** Rough $/1M tokens per cost_class — telemetry + session budget only (§19.4), not billing. */
const PRICE: Record<string, { in: number; out: number }> = {
  low: { in: 0.15, out: 0.6 },
  high: { in: 2.5, out: 10 },
};

export interface LlmUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  llm_calls: number;
  /** Routes that actually served a call, in order. */
  routes: string[];
  /** "route: error" for every attempt that failed and was skipped. */
  fallbacks: string[];
}

export function newUsage(): LlmUsage {
  return { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0, routes: [], fallbacks: [] };
}

export class AllRoutesFailedError extends Error {
  constructor(
    readonly profile: string,
    readonly attempts: string[],
  ) {
    super(`all LLM routes failed for profile ${profile}: ${attempts.join(" | ") || "no routes configured"}`);
  }
}

export interface LlmGateway {
  /** Chat call with optional tools; tries each route in the profile's key-aware fallback chain. */
  chat(profile: string, messages: BaseMessage[], usage: LlmUsage, opts?: { tools?: StructuredToolInterface[]; signal?: AbortSignal }): Promise<AIMessage>;
  /** Structured output (tool-calling method) validated by zod; same fallback chain. */
  structured<T extends z.ZodTypeAny>(profile: string, schema: T, name: string, messages: BaseMessage[], usage: LlmUsage, signal?: AbortSignal): Promise<z.infer<T>>;
  /** True when at least one route is usable for the profile. */
  available(profile: string): boolean;
}

export function createLlmGateway(env: NodeJS.ProcessEnv = process.env): LlmGateway {
  const profiles = loadModelProfiles();
  const providers: GatewayProviders = gatewayProvidersFromEnv(env);
  const baseURL = `${(env.LITELLM_BASE_URL ?? "http://localhost:4000").replace(/\/$/, "")}/v1`;
  const apiKey = env.LITELLM_API_KEY ?? "local-dev-master-key";
  const forced = env.AGENT_MODEL_ROUTES?.split(",").map((s) => s.trim()).filter(Boolean);
  const models = new Map<string, ChatOpenAI>();

  function chain(profileName: string): { route: string; profile: ModelProfile }[] {
    const p = profiles[profileName] ?? profiles.fast!;
    if (forced?.length) return forced.map((route) => ({ route, profile: p }));
    return routeChain(profileName in profiles ? profileName : "fast", profiles, providers);
  }

  function model(route: string, p: ModelProfile): ChatOpenAI {
    const key = `${route}:${p.name}`;
    let m = models.get(key);
    if (!m) {
      m = new ChatOpenAI({
        model: route,
        apiKey,
        configuration: { baseURL },
        temperature: p.temperature,
        maxTokens: p.max_tokens,
        timeout: p.timeout_ms,
        maxRetries: 1, // one quick retry per route; then we fall through to the next route
      });
      models.set(key, m);
    }
    return m;
  }

  function account(usage: LlmUsage, route: string, p: ModelProfile, msg: AIMessage | undefined) {
    const u = msg?.usage_metadata;
    const inT = u?.input_tokens ?? 0;
    const outT = u?.output_tokens ?? 0;
    const price = PRICE[p.cost_class] ?? PRICE.low!;
    usage.input_tokens += inT;
    usage.output_tokens += outT;
    usage.cost_usd += (inT * price.in + outT * price.out) / 1_000_000;
    usage.llm_calls += 1;
    usage.routes.push(route);
  }

  async function withRoutes<R>(
    profileName: string,
    usage: LlmUsage,
    signal: AbortSignal | undefined,
    call: (m: ChatOpenAI, route: string, p: ModelProfile) => Promise<R>,
  ): Promise<R> {
    const attempts: string[] = [];
    for (const { route, profile } of chain(profileName)) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      try {
        return await call(model(route, profile), route, profile);
      } catch (err) {
        if (signal?.aborted) throw err;
        const msg = `${route}: ${err instanceof Error ? err.message.slice(0, 160) : "error"}`;
        attempts.push(msg);
        usage.fallbacks.push(msg);
      }
    }
    throw new AllRoutesFailedError(profileName, attempts);
  }

  return {
    available: (profile) => chain(profile).length > 0,

    chat(profile, messages, usage, opts = {}) {
      return withRoutes(profile, usage, opts.signal, async (m, route, p) => {
        const runnable = opts.tools?.length ? m.bindTools(opts.tools) : m;
        const res = (await runnable.invoke(messages, { signal: opts.signal })) as AIMessage;
        account(usage, route, p, res);
        return res;
      });
    },

    structured(profile, schema, name, messages, usage, signal) {
      return withRoutes(profile, usage, signal, async (m, route, p) => {
        const runnable = m.withStructuredOutput(schema, { name, includeRaw: true });
        const res = (await runnable.invoke(messages, { signal })) as { raw: AIMessage; parsed: unknown };
        account(usage, route, p, res.raw);
        if (res.parsed == null) throw new Error(`${name}: model returned no parseable ${name}`);
        return schema.parse(res.parsed);
      });
    },
  };
}

/** Gemini/Anthropic may return content as blocks; flatten to text. */
export function textOf(msg: { content: unknown }): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => (typeof b === "string" ? b : b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : ""))
      .join("");
  }
  return "";
}
