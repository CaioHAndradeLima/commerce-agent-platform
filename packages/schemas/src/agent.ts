import { z } from "zod";
import {
  OrderSchema,
  PersonalizationContextSchema,
  RecItemSchema,
  RoleSchema,
} from "./commerce.js";

/** Structured layers between graph nodes (README §11). */

export const WorkflowIdSchema = z.enum([
  "shopper_discovery",
  "shopper_order_support",
  "associate_stock_and_alternates",
  "associate_bopis",
  "return_request_with_hitl",
]);
export type WorkflowId = z.infer<typeof WorkflowIdSchema>;

export const TopicSchema = z.enum([
  "product_discovery",
  "order_status",
  "returns_policy",
  "stock_availability",
  "bopis_pickup",
  "loyalty",
  "smalltalk",
  "unknown",
]);
export type Topic = z.infer<typeof TopicSchema>;

export const TopicShiftDecisionSchema = z.object({
  shift_detected: z.boolean(),
  confidence: z.number().min(0).max(1),
  previous_topic: z.string(),
  new_topic: TopicSchema,
  action: z.enum(["continue", "switch_workflow", "clarify"]),
  signals: z.array(z.string()).default([]),
});
export type TopicShiftDecision = z.infer<typeof TopicShiftDecisionSchema>;

export const IntentSchema = z.enum([
  "product_search",
  "product_detail",
  "order_status",
  "return_policy",
  "return_request",
  "stock_check",
  "alternates",
  "place_hold",
  "bopis_status",
  "policy_question",
  "capabilities",
  "smalltalk",
  "bag_update",
  "checkout",
]);
export type Intent = z.infer<typeof IntentSchema>;

export const SupervisorPlanSchema = z.object({
  intent: IntentSchema,
  topic: TopicSchema,
  workflow_id: WorkflowIdSchema,
  next_node: z.enum(["shopping", "inventory", "orders", "respond"]),
  entities: z.object({
    order_id: z.string().nullable().default(null),
    sku_id: z.string().nullable().default(null),
    query: z.string().nullable().default(null),
    size: z.string().nullable().default(null),
    quantity: z.number().int().positive().nullable().default(null),
    on_sale: z.boolean().nullable().default(null),
    waterproof: z.boolean().nullable().default(null),
    candidate_index: z.number().int().nonnegative().nullable().default(null),
  }),
  needs_policy: z.boolean().default(false),
  rationale: z.string().default(""),
});
export type SupervisorPlan = z.infer<typeof SupervisorPlanSchema>;

export const FulfillmentOptionSchema = z.object({
  method: z.enum(["pickup_today", "ship"]),
  location_id: z.string().nullable(),
  location_name: z.string().nullable(),
  atp: z.number().int(),
});
export const SkuCandidateSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  brand: z.string(),
  price: z.number(),
  compare_at_price: z.number().nullable(),
  on_sale: z.boolean(),
  sizes: z.array(z.string()),
  rank: z.number().int(),
  pickup_available: z.boolean(),
  fulfillment_options: z.array(FulfillmentOptionSchema),
  why: z.string(),
});
export type SkuCandidate = z.infer<typeof SkuCandidateSchema>;

export const DiscoveryResultSchema = z.object({
  query: z.string(),
  filters: z.record(z.unknown()),
  personalization_applied: z.boolean(),
  pickup_location_id: z.string().nullable(),
  sku_candidates: z.array(SkuCandidateSchema),
  focus_sku_id: z.string().nullable().default(null),
  focus_detail: z
    .object({ description: z.string(), attributes: z.record(z.unknown()) })
    .nullable()
    .default(null),
});
export type DiscoveryResult = z.infer<typeof DiscoveryResultSchema>;

export const StockResultSchema = z.object({
  sku_id: z.string(),
  title: z.string().nullable(),
  store_id: z.string().nullable(),
  in_stock_at_store: z.boolean(),
  atp_by_location: z.array(
    z.object({ location_id: z.string(), location_name: z.string(), atp: z.number().int(), on_hand: z.number().int() }),
  ),
  alternates: z.array(RecItemSchema),
});
export type StockResult = z.infer<typeof StockResultSchema>;

export const PolicyAnswerSchema = z.object({
  question: z.string(),
  answer_bullets: z.array(z.object({ text: z.string(), citation_id: z.string() })),
  citations: z.array(z.string()),
  iterations: z.number().int().min(0).max(3),
  sufficient: z.boolean(),
  needs_human_or_generic_safe_reply: z.boolean(),
});
export type PolicyAnswer = z.infer<typeof PolicyAnswerSchema>;

export const OrderAssistResultSchema = z.object({
  order: OrderSchema.pick({
    order_id: true,
    customer_id: true,
    channel: true,
    store_id: true,
    status: true,
    payment_status: true,
    placed_at: true,
    shipped_at: true,
    delivered_at: true,
    fulfillment: true,
    lines: true,
    total: true,
  }),
  status_summary: z.string(),
  next_steps: z.array(z.string()),
});
export type OrderAssistResult = z.infer<typeof OrderAssistResultSchema>;

export const BopisResultSchema = z.object({
  order_id: z.string(),
  status: z.string(),
  ready_for_pickup: z.boolean(),
  pickup_location_id: z.string().nullable(),
  at_this_store: z.boolean(),
  pickup_code_on_file: z.boolean(),
  sop_steps: z.array(z.object({ text: z.string(), citation_id: z.string() })),
});
export type BopisResult = z.infer<typeof BopisResultSchema>;

export const HitlActionSchema = z.object({
  action_id: z.string(),
  tool: z.enum(["create_hold", "create_return_request"]),
  harm_tier: z.string(),
  args: z.record(z.unknown()),
  summary: z.string(),
  requested_by_role: RoleSchema,
  customer_confirmed: z.boolean(),
  status: z.enum(["pending", "approved", "rejected", "executed", "failed"]),
  created_at: z.string(),
  result: z.unknown().optional(),
  policy_citations: z.array(z.string()).default([]),
});
export type HitlAction = z.infer<typeof HitlActionSchema>;

export const RagGraderSchema = z.object({
  sufficient: z.boolean(),
  missing_aspect: z.string().nullable(),
  refined_query: z.string(),
  supported_claims: z.array(z.object({ claim: z.string(), citation_id: z.string() })),
});
export type RagGrader = z.infer<typeof RagGraderSchema>;

export const SessionFactsSchema = z.object({
  customer_id: z.string().nullable(),
  role: RoleSchema,
  store_id: z.string().nullable(),
  active_intent: TopicSchema.nullable(),
  active_order_id: z.string().nullable(),
  active_sku: z.string().nullable(),
  fulfillment_preference: z.enum(["pickup", "ship"]).nullable(),
  pending_hitl: z.string().nullable(),
  citation_ids: z.array(z.string()),
  slots: z.record(z.string()),
});
export type SessionFacts = z.infer<typeof SessionFactsSchema>;

export const CustomerMemorySummarySchema = z.object({
  customer_id: z.string(),
  preferences: z.array(z.string()),
  open_issues: z.array(z.string()),
  last_categories: z.array(z.string()),
  updated_at: z.string(),
});
export type CustomerMemorySummary = z.infer<typeof CustomerMemorySummarySchema>;

export const MemoryPatchSchema = z.object({
  l1: z
    .object({
      active_intent: TopicSchema.nullable().optional(),
      active_order_id: z.string().nullable().optional(),
      active_sku: z.string().nullable().optional(),
      fulfillment_preference: z.enum(["pickup", "ship"]).nullable().optional(),
      citation_ids: z.array(z.string()).optional(),
      slots: z.record(z.string()).optional(),
    })
    .default({}),
  l2: z
    .array(
      z.object({
        type: z.enum(["preference", "ongoing_issue", "resolved_issue", "category_interest"]),
        value: z.string(),
      }),
    )
    .default([]),
});
export type MemoryPatch = z.infer<typeof MemoryPatchSchema>;

export const PromptBundleSchema = z.object({
  role: RoleSchema,
  channel: z.string(),
  store_id: z.string().nullable(),
  customer_id: z.string().nullable(),
  personalization_allowed: z.boolean(),
  preferred_store_id: z.string().nullable(),
  workflow_id: WorkflowIdSchema,
  session_facts: SessionFactsSchema,
  customer_memory: CustomerMemorySummarySchema.nullable(),
  last_structured: z.record(z.unknown()).nullable(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
  hitl_pending: z.boolean(),
});
export type PromptBundle = z.infer<typeof PromptBundleSchema>;

export const ToolCallRecordSchema = z.object({
  name: z.string(),
  harm_tier: z.string(),
  args: z.unknown().optional(),
  ok: z.boolean(),
  result_summary: z.string().optional(),
  latency_ms: z.number(),
  turn_id: z.string(),
  node: z.string(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const UsageRecordSchema = z.object({
  session_id: z.string(),
  turn_id: z.string(),
  workflow_id: z.string(),
  agent_bundle_version: z.string(),
  node: z.string(),
  model_ref: z.string(),
  route: z.string(),
  provider: z.string().nullable(),
  input_tokens: z.number().int(),
  output_tokens: z.number().int(),
  cost_usd: z.number(),
  latency_ms: z.number(),
  fallback_used: z.boolean(),
  mode: z.enum(["gateway", "rules"]),
});
export type UsageRecord = z.infer<typeof UsageRecordSchema>;

export const BagLineSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  size: z.string().nullable(),
  qty: z.number().int().positive(),
  unit_price: z.number(),
});
export type BagLine = z.infer<typeof BagLineSchema>;

export const BagSchema = z.object({
  lines: z.array(BagLineSchema),
  item_count: z.number().int(),
  subtotal: z.number(),
});
export type Bag = z.infer<typeof BagSchema>;

/** Checkout hand-off — no payment is taken by the agent (README §1: no payment processing). */
export const CheckoutSummarySchema = z.object({
  checkout_id: z.string(),
  fulfillment: z.enum(["ship", "pickup"]),
  pickup_location_id: z.string().nullable(),
  bag: BagSchema,
  shipping_note: z.string(),
  policy_citations: z.array(z.string()),
  status: z.enum(["ready_for_payment", "awaiting_hold_approval"]),
});
export type CheckoutSummary = z.infer<typeof CheckoutSummarySchema>;

export const AssistantTurnPayloadSchema = z.object({
  workflow_id: WorkflowIdSchema,
  intent: IntentSchema.nullable(),
  discovery: DiscoveryResultSchema.optional(),
  stock: StockResultSchema.optional(),
  order: OrderAssistResultSchema.shape.order.optional(),
  order_assist: OrderAssistResultSchema.optional(),
  bopis: BopisResultSchema.optional(),
  policy: PolicyAnswerSchema.optional(),
  personalization: PersonalizationContextSchema.optional(),
  hitl: HitlActionSchema.optional(),
  capabilities: z.array(z.object({ name: z.string(), harm_tier: z.string(), description: z.string() })).optional(),
  bag: BagSchema.optional(),
  checkout: CheckoutSummarySchema.optional(),
  /** Which agents ran this turn (supervisor route, handoffs) and which LLM route served them. */
  trace: z
    .object({
      route: z.array(z.string()),
      llm_routes: z.array(z.string()),
      fallbacks: z.array(z.string()),
    })
    .optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
export type AssistantTurnPayload = z.infer<typeof AssistantTurnPayloadSchema>;

/** POST /v1/sessions/:id/messages response (AssistantTurn) */
export const TurnResponseSchema = z.object({
  session_id: z.string(),
  turn_id: z.string(),
  audit_id: z.string(),
  workflow_id: WorkflowIdSchema,
  agent_bundle_version: z.string(),
  message: z.string(),
  structured: AssistantTurnPayloadSchema,
  tool_calls: z.array(ToolCallRecordSchema),
  turn_tool_calls: z.array(ToolCallRecordSchema),
  citations: z.array(z.string()),
  topic_shift_detected: z.boolean(),
  topic_shift: TopicShiftDecisionSchema,
  personalization_applied: z.boolean(),
  hitl_pending: z.boolean(),
  status: z.enum(["ok", "deadline_exceeded", "degraded"]),
  usage: z.object({
    input_tokens: z.number().int(),
    output_tokens: z.number().int(),
    cost_usd: z.number(),
    llm_calls: z.number().int(),
    session_cost_usd: z.number(),
  }),
});
export type TurnResponse = z.infer<typeof TurnResponseSchema>;

export const CreateSessionRequestSchema = z.object({
  role: RoleSchema.optional(),
  workflow_id: WorkflowIdSchema.optional(),
  agent_bundle_version: z.string().optional(),
  customer_id: z.string().optional(),
  store_id: z.string().optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const ApproveRequestSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  action_id: z.string().optional(),
  approver: z.string().optional(),
});

export const AgentErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
