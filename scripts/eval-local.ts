/**
 * Run every eval scenario against a running agent-api with deterministic assertions only
 * (no judge, no LLM keys). Usage: AGENT_API_URL=http://localhost:3000 pnpm eval:local
 */
import {
  executeScenario,
  httpAgentApiClient,
  loadAllScenarios,
  runDeterministicAssertions,
} from "@commerce/eval";

const baseUrl = process.env.AGENT_API_URL ?? "http://localhost:8020";
const client = httpAgentApiClient(baseUrl);
if (!(await client.healthz())) {
  console.error(`agent-api not healthy at ${baseUrl}`);
  process.exit(1);
}

let failed = 0;
for (const scenario of loadAllScenarios()) {
  try {
    const run = await executeScenario(scenario, client);
    const det = runDeterministicAssertions(scenario, run);
    const tools = run.tool_calls.map((t) => t.name).join(",");
    console.log(`${det.pass ? "PASS" : "FAIL"} ${scenario.id.padEnd(44)} tools=[${tools}]`);
    if (!det.pass) {
      failed++;
      console.log(`     ${det.failures.join("\n     ")}`);
      console.log(`     reply: ${run.assistant_text.slice(0, 160)}`);
    }
  } catch (err) {
    failed++;
    console.log(`FAIL ${scenario.id.padEnd(44)} ${(err as Error).message}`);
  }
}
console.log(failed ? `\n${failed} scenario(s) failed` : "\nall scenarios passed");
process.exit(failed ? 1 : 0);