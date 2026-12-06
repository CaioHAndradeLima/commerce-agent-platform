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
  messages: { role: string; content: string }[];
  assistant_text: string;
  structured?: unknown;
  tool_calls: ToolCallRecord[];
  citations: string[];
  topic_shift_detected?: boolean;
  personalization_applied?: boolean;
  hitl_pending?: boolean;
  usage?: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
}