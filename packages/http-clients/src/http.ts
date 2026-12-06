/** Downstream HTTP policy (README §19.5): timeouts, retries on 502/503/connect, circuit breaker. */

export const TOOL_TIMEOUT_MS = Number(process.env.TOOL_TIMEOUT_MS ?? 3000);
export const RAG_TIMEOUT_MS = Number(process.env.RAG_TIMEOUT_MS ?? 2000);
const RETRIES = 2;
const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 60_000;
const BREAKER_OPEN_MS = 30_000;

export class ToolError extends Error {
  constructor(
    public readonly service: string,
    public readonly code: "timeout" | "unavailable" | "circuit_open" | "not_found" | "bad_request" | "conflict" | "upstream_error",
    message: string,
    public readonly status?: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ToolError";
  }
  toJSON() {
    return { error: "tool_error", service: this.service, code: this.code, message: this.message, status: this.status };
  }
}

interface BreakerState {
  failures: number[];
  openUntil: number;
}
const breakers = new Map<string, BreakerState>();

function breaker(service: string): BreakerState {
  let b = breakers.get(service);
  if (!b) {
    b = { failures: [], openUntil: 0 };
    breakers.set(service, b);
  }
  return b;
}

function recordFailure(service: string) {
  const b = breaker(service);
  const t = Date.now();
  b.failures = b.failures.filter((f) => t - f < BREAKER_WINDOW_MS);
  b.failures.push(t);
  if (b.failures.length >= BREAKER_THRESHOLD) b.openUntil = t + BREAKER_OPEN_MS;
}

export function resetCircuitBreakers() {
  breakers.clear();
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function requestJson<T>(service: string, url: string, opts: RequestOptions = {}): Promise<T> {
  const b = breaker(service);
  if (b.openUntil > Date.now()) throw new ToolError(service, "circuit_open", `${service} circuit open`);
  const timeoutMs = opts.timeoutMs ?? TOOL_TIMEOUT_MS;
  let lastErr: ToolError | undefined;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(50 * attempt);
    try {
      const res = await fetch(url, {
        method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
        headers: { ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }), ...opts.headers },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      const body = text ? (JSON.parse(text) as unknown) : undefined;
      if (res.ok) {
        b.failures = [];
        return body as T;
      }
      const msg = (body as { message?: string } | undefined)?.message ?? `${service} HTTP ${res.status}`;
      if (res.status === 502 || res.status === 503) {
        lastErr = new ToolError(service, "unavailable", msg, res.status, body);
        continue;
      }
      const code = res.status === 404 ? "not_found" : res.status === 409 ? "conflict" : res.status < 500 ? "bad_request" : "upstream_error";
      if (res.status >= 500) recordFailure(service);
      throw new ToolError(service, code, msg, res.status, body);
    } catch (err) {
      if (err instanceof ToolError) {
        if (err.code === "unavailable") continue;
        throw err;
      }
      const e = err as Error;
      const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
      lastErr = new ToolError(service, timedOut ? "timeout" : "unavailable", `${service}: ${timedOut ? `timeout after ${timeoutMs}ms` : e.message}`);
      if (timedOut) break;
    }
  }
  recordFailure(service);
  throw lastErr ?? new ToolError(service, "unavailable", `${service} unavailable`);
}
