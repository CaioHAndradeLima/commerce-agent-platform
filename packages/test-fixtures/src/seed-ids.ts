/** Canonical IDs — scenarios and unit tests must use these (match data/seed when implemented). */

export const CUSTOMERS = {
  optedIn: "CUST-001",
  optedOut: "CUST-003",
  gold: "CUST-002",
} as const;

export const STORES = {
  downtown: "STORE-001",
  mall: "STORE-002",
} as const;

export const ORDERS = {
  webShipped: "ORD-1001",
  webPlaced: "ORD-1002",
  posStore2: "ORD-2001",
  bopisReady: "ORD-3001",
} as const;

export const SKUS = {
  jacket: "SKU-JACKET-001",
  boots: "SKU-BOOTS-010",
  outOfStockHat: "SKU-HAT-999",
} as const;

export const AGENT_BUNDLE = "2025.12.04.1";