/** Runtime artifact from executing a scenario against agent-api (when implemented). */

export interface ToolCallRecord {
  name: string;
  harm_tier?: string;
  args?: unknown;
  result_summary?: string;
  latency_ms?: number;
}

export interface ScenarioRunResult {
  session_id: string;
  /** Full conversation (user + assistant, all turns) — the judge scores multi-turn behaviour, not only the last reply. */
  messages: { role: string; content: string }[];
  assistant_text: string;
  structured?: unknown;
  tool_calls: ToolCallRecord[];
  /** Citations of the final turn (what the user saw last). */
  citations: string[];
  /** Citations across every turn — the evidence the judge may rely on. */
  citations_all?: string[];
  topic_shift_detected?: boolean;
  personalization_applied?: boolean;
  hitl_pending?: boolean;
  usage?: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
}
export interface TimedRunResult extends ScenarioRunResult {
  latency_ms: number;
}
