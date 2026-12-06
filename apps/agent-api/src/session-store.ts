import crypto from "node:crypto";
import type {
  HitlAction,
  Role,
  SessionFacts,
  Topic,
  ToolCallRecord,
  TurnResponse,
  UsageRecord,
  WorkflowId,
  DiscoveryResult,
  BagLine,
  CheckoutSummary,
} from "@commerce/schemas";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface SessionState {
  id: string;
  role: Role;
  customer_id: string | null;
  store_id: string | null;
  workflow_id: WorkflowId;
  agent_bundle_version: string;
  topic: Topic;
  messages: ChatMessage[];
  facts: SessionFacts;
  pending_hitl: HitlAction | null;
  last_discovery: DiscoveryResult | null;
  bag: BagLine[];
  checkout: CheckoutSummary | null;
  tool_calls: ToolCallRecord[];
  usage_records: UsageRecord[];
  session_cost_usd: number;
}

export function newSession(input: {
  role: Role;
  customer_id: string | null;
  store_id: string | null;
  workflow_id: WorkflowId;
  agent_bundle_version: string;
}): SessionState {
  return {
    id: crypto.randomUUID(),
    role: input.role,
    customer_id: input.customer_id,
    store_id: input.store_id,
    workflow_id: input.workflow_id,
    agent_bundle_version: input.agent_bundle_version,
    topic: "unknown",
    messages: [],
    facts: {
      customer_id: input.customer_id,
      role: input.role,
      store_id: input.store_id,
      active_intent: null,
      active_order_id: null,
      active_sku: null,
      fulfillment_preference: null,
      pending_hitl: null,
      citation_ids: [],
      slots: {},
    },
    pending_hitl: null,
    last_discovery: null,
    bag: [],
    checkout: null,
    tool_calls: [],
    usage_records: [],
    session_cost_usd: 0,
  };
}

export function appendTurn(session: SessionState, userText: string, response: TurnResponse): void {
  session.messages.push({ role: "user", content: userText }, { role: "assistant", content: response.message });
  session.tool_calls.push(...response.tool_calls);
  session.session_cost_usd += response.usage.cost_usd;
  if (response.structured.discovery) session.last_discovery = response.structured.discovery;
  if (response.structured.hitl) session.pending_hitl = response.structured.hitl;
  else if (!response.hitl_pending) session.pending_hitl = null;
  session.workflow_id = response.workflow_id;
  session.topic = response.structured.intent ? topicFromIntent(response.structured.intent) : session.topic;
}

function topicFromIntent(intent: string): Topic {
  const map: Record<string, Topic> = {
    product_search: "product_discovery",
    product_detail: "product_discovery",
    order_status: "order_status",
    return_policy: "returns_policy",
    return_request: "returns_policy",
    stock_check: "stock_availability",
    alternates: "stock_availability",
    place_hold: "stock_availability",
    bopis_status: "bopis_pickup",
    policy_question: "returns_policy",
    capabilities: "unknown",
    smalltalk: "smalltalk",
    bag_update: "product_discovery",
    checkout: "product_discovery",
  };
  return map[intent] ?? "unknown";
}