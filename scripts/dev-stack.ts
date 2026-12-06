/**
 * Local development without Docker: every service in watch mode on its README §2 port.
 * Usage: pnpm dev:stack   (stop the Docker stack first — ports are shared)
 * rag-service uses Qdrant on :6333 if reachable, otherwise an in-memory index.
 */
import { spawn, type ChildProcess } from "node:child_process";

interface Svc {
  name: string;
  port: number;
  health: string;
}

const tiers: Svc[][] = [
  [
    { name: "mock-catalog", port: 8001, health: "/v1/health" },
    { name: "mock-ims", port: 8002, health: "/v1/health" },
    { name: "mock-oms", port: 8003, health: "/v1/health" },
    { name: "mock-customer", port: 8004, health: "/v1/health" },
  ],
  [
    { name: "search-service", port: 8010, health: "/v1/health" },
    { name: "recs-service", port: 8011, health: "/v1/health" },
    { name: "personalization-service", port: 8012, health: "/v1/health" },
    { name: "rag-service", port: 8013, health: "/v1/health" },
  ],
  [{ name: "agent-api", port: 8020, health: "/v1/healthz" }],
  [
    { name: "mcp-server", port: 8030, health: "/v1/healthz" },
    { name: "web", port: 3000, health: "/" },
  ],
];

const COLORS = [31, 32, 33, 34, 35, 36, 91, 92, 93, 94, 95];
const children: ChildProcess[] = [];

function start(svc: Svc, color: number) {
  const child = spawn("pnpm", ["--filter", `@commerce/${svc.name}`, "dev"], {
    env: { AGENT_LLM_MODE: "rules", ...process.env, PORT: String(svc.port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tag = `\x1b[${color}m${svc.name.padEnd(24)}\x1b[0m`;
  const pipe = (buf: Buffer) => {
    for (const line of buf.toString().split("\n")) if (line.trim()) process.stdout.write(`${tag} ${line}\n`);
  };
  child.stdout!.on("data", pipe);
  child.stderr!.on("data", pipe);
  child.on("exit", (code) => process.stdout.write(`${tag} exited (${code})\n`));
  children.push(child);
}

async function waitHealthy(svc: Svc, timeoutMs = 60_000) {
  const url = `http://127.0.0.1:${svc.port}${svc.health}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${svc.name} not healthy at ${url} after ${timeoutMs / 1000}s`);
}

function shutdown(code = 0) {
  for (const c of children) c.kill("SIGTERM");
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

let i = 0;
try {
  for (const tier of tiers) {
    for (const svc of tier) start(svc, COLORS[i++ % COLORS.length]!);
    await Promise.all(tier.map((s) => waitHealthy(s)));
  }
} catch (err) {
  console.error(`\n${(err as Error).message}`);
  shutdown(1);
}

console.log(`
Local stack ready (rules mode, hot reload):
  Web        http://localhost:3000
  agent-api  http://localhost:8020/v1/healthz
  MCP        http://localhost:8030/v1/tools
Ctrl+C to stop.
`);