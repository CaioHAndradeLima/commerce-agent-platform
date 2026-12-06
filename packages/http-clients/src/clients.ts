import type {
  Availability,
  CreateHoldRequest,
  CreateReturnRequest,
  Customer,
  Hold,
  Location,
  Order,
  PersonalizationContext,
  Product,
  ProductRelationships,
  RecsResponse,
  RetrieveRequest,
  RetrieveResponse,
  ReturnRequest,
  SearchRequest,
  SearchResponse,
} from "@commerce/schemas";
import { RAG_TIMEOUT_MS, requestJson } from "./http.js";

export interface ServiceUrls {
  catalog: string;
  ims: string;
  oms: string;
  customer: string;
  search: string;
  recs: string;
  personalization: string;
  rag: string;
}

const strip = (u: string) => u.replace(/\/$/, "");

export function urlsFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceUrls {
  return {
    catalog: strip(env.MOCK_CATALOG_URL ?? "http://localhost:8001"),
    ims: strip(env.MOCK_IMS_URL ?? "http://localhost:8002"),
    oms: strip(env.MOCK_OMS_URL ?? "http://localhost:8003"),
    customer: strip(env.MOCK_CUSTOMER_URL ?? "http://localhost:8004"),
    search: strip(env.SEARCH_SERVICE_URL ?? "http://localhost:8010"),
    recs: strip(env.RECS_SERVICE_URL ?? "http://localhost:8011"),
    personalization: strip(env.PERSONALIZATION_SERVICE_URL ?? "http://localhost:8012"),
    rag: strip(env.RAG_SERVICE_URL ?? "http://localhost:8013"),
  };
}

const enc = encodeURIComponent;
const qs = (params: Record<string, string | number | undefined | null>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${enc(k)}=${enc(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};

export function catalogClient(base: string) {
  return {
    listProducts: (p: { limit?: number; offset?: number; category?: string } = {}) =>
      requestJson<{ items: Product[]; total: number }>("mock-catalog", `${base}/v1/products${qs(p)}`),
    getProduct: (sku: string) => requestJson<Product>("mock-catalog", `${base}/v1/products/${enc(sku)}`),
    getProducts: (sku_ids: string[]) =>
      requestJson<{ items: Product[] }>("mock-catalog", `${base}/v1/products/batch`, { body: { sku_ids } }),
    getRelationships: (sku: string) =>
      requestJson<ProductRelationships>("mock-catalog", `${base}/v1/products/${enc(sku)}/relationships`),
  };
}

export function imsClient(base: string) {
  return {
    locations: () => requestJson<{ items: Location[] }>("mock-ims", `${base}/v1/locations`),
    availability: (sku: string, location_ids?: string[]) =>
      requestJson<Availability>("mock-ims", `${base}/v1/availability/${enc(sku)}${qs({ location_ids: location_ids?.join(",") })}`),
    availabilityBatch: (sku_ids: string[], location_ids?: string[]) =>
      requestJson<{ items: { sku_id: string; locations: Availability["locations"] }[] }>("mock-ims", `${base}/v1/availability/batch`, {
        body: { sku_ids, location_ids },
      }),
    nearby: (sku: string, location_id: string, limit?: number) =>
      requestJson<Availability & { origin_location_id: string }>(
        "mock-ims",
        `${base}/v1/availability/${enc(sku)}/nearby${qs({ location_id, limit })}`,
      ),
    createHold: (req: CreateHoldRequest) => requestJson<Hold>("mock-ims", `${base}/v1/holds`, { body: req }),
  };
}

export function omsClient(base: string) {
  return {
    getOrder: (id: string) => requestJson<Order>("mock-oms", `${base}/v1/orders/${enc(id)}`),
    listOrders: (p: { customer_id?: string; channel?: string; store_id?: string; limit?: number }) =>
      requestJson<{ items: Order[]; total: number }>("mock-oms", `${base}/v1/orders${qs(p)}`),
    createReturnRequest: (req: CreateReturnRequest) =>
      requestJson<ReturnRequest>("mock-oms", `${base}/v1/return-requests`, { body: req }),
  };
}

export function customerClient(base: string) {
  return {
    getCustomer: (id: string) => requestJson<Customer>("mock-customer", `${base}/v1/customers/${enc(id)}`),
    getConsent: (id: string) =>
      requestJson<Customer["consent"] & { customer_id: string }>("mock-customer", `${base}/v1/customers/${enc(id)}/consent`),
  };
}

export function searchClient(base: string) {
  return {
    search: (req: Partial<SearchRequest> & { query: string }) =>
      requestJson<SearchResponse>("search-service", `${base}/v1/search`, { body: req }),
  };
}

export function recsClient(base: string) {
  return {
    similar: (sku_id: string, location_id?: string, limit?: number) =>
      requestJson<RecsResponse>("recs-service", `${base}/v1/recs/similar${qs({ sku_id, location_id, limit })}`),
    crossSell: (sku_id: string, location_id?: string, limit?: number) =>
      requestJson<RecsResponse>("recs-service", `${base}/v1/recs/cross-sell${qs({ sku_id, location_id, limit })}`),
  };
}

export function personalizationClient(base: string) {
  return {
    context: (customer_id: string | null, store_id?: string) =>
      requestJson<PersonalizationContext>(
        "personalization-service",
        `${base}/v1/personalization/context${qs({ customer_id, store_id })}`,
      ),
  };
}

export function ragClient(base: string) {
  return {
    retrieve: (req: Partial<RetrieveRequest> & { query: string }) =>
      requestJson<RetrieveResponse>("rag-service", `${base}/v1/retrieve`, { body: req, timeoutMs: RAG_TIMEOUT_MS }),
    health: () => requestJson<{ status: string; index_version?: string }>("rag-service", `${base}/v1/health`),
  };
}

export function createClients(urls: ServiceUrls = urlsFromEnv()) {
  return {
    urls,
    catalog: catalogClient(urls.catalog),
    ims: imsClient(urls.ims),
    oms: omsClient(urls.oms),
    customer: customerClient(urls.customer),
    search: searchClient(urls.search),
    recs: recsClient(urls.recs),
    personalization: personalizationClient(urls.personalization),
    rag: ragClient(urls.rag),
  };
}
export type CommerceClients = ReturnType<typeof createClients>;
