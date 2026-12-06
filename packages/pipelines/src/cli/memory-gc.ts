#!/usr/bin/env tsx
/** memory_gc pipeline: purge expired L0/L1/L2 rows per TTL via agent-api admin endpoint (cron / EventBridge). */
const base = (process.env.AGENT_API_URL ?? "http://localhost:8020").replace(/\/$/, "");
const res = await fetch(`${base}/v1/admin/memory-gc`, {
  method: "POST",
  headers: process.env.ADMIN_TOKEN ? { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` } : {},
});
if (!res.ok) {
  console.error(`memory-gc failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.log("memory-gc audit:", await res.json());
