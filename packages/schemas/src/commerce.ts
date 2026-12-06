import { z } from "zod";

/** Client systems of record (mocks) and platform services — HTTP contracts. */

export const RoleSchema = z.enum(["shopper", "associate"]);
export type Role = z.infer<typeof RoleSchema>;

export const ProductSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  brand: z.string(),
  category: z.string(),
  subcategory: z.string(),
  description: z.string(),
  price: z.number(),
  compare_at_price: z.number().nullable(),
  on_sale: z.boolean(),
  attributes: z.object({
    waterproof: z.boolean(),
    sizes: z.array(z.string()),
    color: z.string(),
    activity: z.array(z.string()),
    material: z.string(),
  }),
  tags: z.array(z.string()),
});
export type Product = z.infer<typeof ProductSchema>;

export const ProductListSchema = z.object({
  items: z.array(ProductSchema),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const ProductRelationshipsSchema = z.object({
  sku_id: z.string(),
  similar_to: z.array(z.string()),
  cross_sell: z.array(z.string()),
});
export type ProductRelationships = z.infer<typeof ProductRelationshipsSchema>;

export const LocationSchema = z.object({
  location_id: z.string(),
  name: z.string(),
  type: z.enum(["store", "dc"]),
  city: z.string(),
  lat: z.number(),
  lng: z.number(),
  bopis_enabled: z.boolean(),
  curbside_enabled: z.boolean(),
  hours: z.string(),
});
export type Location = z.infer<typeof LocationSchema>;

export const LocationAtpSchema = z.object({
  location_id: z.string(),
  location_name: z.string(),
  location_type: z.enum(["store", "dc"]),
  on_hand: z.number().int(),
  reserved: z.number().int(),
  atp: z.number().int(),
  distance_km: z.number().optional(),
});
export type LocationAtp = z.infer<typeof LocationAtpSchema>;

export const AvailabilitySchema = z.object({
  sku_id: z.string(),
  as_of: z.string(),
  locations: z.array(LocationAtpSchema),
});
export type Availability = z.infer<typeof AvailabilitySchema>;

export const HoldTypeSchema = z.enum(["soft", "firm"]);
export const CreateHoldRequestSchema = z.object({
  sku_id: z.string(),
  location_id: z.string(),
  qty: z.number().int().positive(),
  hold_type: HoldTypeSchema.default("soft"),
  customer_id: z.string().optional(),
  note: z.string().optional(),
  requested_by: z.string().optional(),
});
export type CreateHoldRequest = z.infer<typeof CreateHoldRequestSchema>;

export const HoldSchema = z.object({
  hold_id: z.string(),
  sku_id: z.string(),
  location_id: z.string(),
  qty: z.number().int(),
  hold_type: HoldTypeSchema,
  customer_id: z.string().nullable(),
  status: z.enum(["active", "released", "expired"]),
  created_at: z.string(),
  expires_at: z.string(),
});
export type Hold = z.infer<typeof HoldSchema>;

export const ConsentSchema = z.object({
  personalization: z.boolean(),
  marketing_email: z.boolean(),
  updated_at: z.string(),
});
export const CustomerSchema = z.object({
  customer_id: z.string(),
  name: z.string(),
  email: z.string(),
  loyalty: z.object({ tier: z.string(), points: z.number().int(), member_since: z.string() }),
  preferred_store_id: z.string().nullable(),
  preferences: z.object({
    categories: z.array(z.string()),
    sizes: z.record(z.string()),
    activities: z.array(z.string()),
  }),
  consent: ConsentSchema,
});
export type Customer = z.infer<typeof CustomerSchema>;

export const ChannelSchema = z.enum(["web", "pos", "bopis"]);
export const OrderLineSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  qty: z.number().int(),
  unit_price: z.number(),
  size: z.string().optional(),
});
export const OrderSchema = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  channel: ChannelSchema,
  store_id: z.string().nullable(),
  status: z.string(),
  payment_status: z.string(),
  placed_at: z.string(),
  shipped_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  fulfillment: z.record(z.unknown()),
  lines: z.array(OrderLineSchema),
  total: z.number(),
});
export type Order = z.infer<typeof OrderSchema>;

export const CreateReturnRequestSchema = z.object({
  order_id: z.string(),
  lines: z.array(z.object({ sku_id: z.string(), qty: z.number().int().positive() })).min(1),
  reason: z.string(),
  requested_by: z.string(),
  approved_by: z.string(),
  policy_citations: z.array(z.string()).default([]),
});
export type CreateReturnRequest = z.infer<typeof CreateReturnRequestSchema>;

export const ReturnRequestSchema = CreateReturnRequestSchema.extend({
  return_id: z.string(),
  customer_id: z.string(),
  status: z.enum(["submitted", "received", "refunded", "rejected"]),
  created_at: z.string(),
});
export type ReturnRequest = z.infer<typeof ReturnRequestSchema>;

/** search-service */
export const SearchFiltersSchema = z.object({
  category: z.string().optional(),
  subcategory: z.string().optional(),
  on_sale: z.boolean().optional(),
  waterproof: z.boolean().optional(),
  size: z.string().optional(),
  max_price: z.number().optional(),
});
export const SearchBoostSchema = z.object({
  preferred_categories: z.array(z.string()).default([]),
  preferred_activities: z.array(z.string()).default([]),
});
export const SearchRequestSchema = z.object({
  query: z.string(),
  filters: SearchFiltersSchema.default({}),
  boost: SearchBoostSchema.optional(),
  limit: z.number().int().positive().max(50).default(10),
});
export type SearchRequest = z.infer<typeof SearchRequestSchema>;
export const SearchHitSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  brand: z.string(),
  category: z.string(),
  subcategory: z.string(),
  price: z.number(),
  compare_at_price: z.number().nullable(),
  on_sale: z.boolean(),
  sizes: z.array(z.string()),
  waterproof: z.boolean(),
  score: z.number(),
  boosted: z.boolean(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;
export const SearchResponseSchema = z.object({
  query: z.string(),
  results: z.array(SearchHitSchema),
  total: z.number().int(),
  boost_applied: z.boolean(),
  index_version: z.string(),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

/** recs-service */
export const RecItemSchema = z.object({
  sku_id: z.string(),
  title: z.string(),
  price: z.number(),
  reason: z.string(),
  atp_at_location: z.number().int().nullable(),
});
export type RecItem = z.infer<typeof RecItemSchema>;
export const RecsResponseSchema = z.object({
  sku_id: z.string(),
  strategy: z.enum(["similar", "cross_sell"]),
  location_id: z.string().nullable(),
  in_stock_only: z.boolean(),
  items: z.array(RecItemSchema),
});
export type RecsResponse = z.infer<typeof RecsResponseSchema>;

/** personalization-service */
export const PersonalizationContextSchema = z.object({
  customer_id: z.string().nullable(),
  personalization_allowed: z.boolean(),
  reason: z.string(),
  preferred_store_id: z.string().nullable(),
  loyalty_tier: z.string().nullable(),
  preferred_categories: z.array(z.string()),
  preferred_activities: z.array(z.string()),
  sizes: z.record(z.string()),
});
export type PersonalizationContext = z.infer<typeof PersonalizationContextSchema>;

/** rag-service §5.1 */
export const DocTypeSchema = z.enum(["policy", "sop"]);
export const RetrieveRequestSchema = z.object({
  query: z.string().min(1),
  top_k: z.number().int().positive().max(20).default(4),
  filters: z.object({ doc_type: DocTypeSchema.optional() }).default({}),
});
export type RetrieveRequest = z.infer<typeof RetrieveRequestSchema>;
export const RagChunkSchema = z.object({
  citation_id: z.string().regex(/^POL-[a-z0-9-]+#[a-z0-9-]+$/),
  text: z.string(),
  source_uri: z.string(),
  score: z.number(),
  doc_type: DocTypeSchema.optional(),
  title: z.string().optional(),
});
export type RagChunk = z.infer<typeof RagChunkSchema>;
export const RetrieveResponseSchema = z.object({
  chunks: z.array(RagChunkSchema),
  index_version: z.string(),
});
export type RetrieveResponse = z.infer<typeof RetrieveResponseSchema>;

export const HealthSchema = z.object({
  status: z.literal("ok"),
  service: z.string(),
  index_version: z.string().optional(),
});
