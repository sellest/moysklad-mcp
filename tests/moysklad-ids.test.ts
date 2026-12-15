import { describe, expect, it } from "vitest";
import { getProductsByIdsSchema } from "../src/tools/product-lookup.js";
import { customerProfitMarketplacesSchema } from "../src/tools/customer-profit.js";
import { analyticsQuerySchema } from "../src/analytics-query-schema.js";

// Real MoySklad identifiers are time-based UUIDs with a non-RFC variant nibble ("0a80").
// Validation must accept them; a strict RFC 9562 UUID check would reject every real ID.
const MOYSKLAD_ID = "a3dcaf60-dfc0-11ea-0a80-060d0071e733";

describe("MoySklad identifier validation", () => {
  it("accepts real MoySklad IDs in UUID parameters", () => {
    expect(getProductsByIdsSchema.safeParse({ ids: [MOYSKLAD_ID] }).success).toBe(true);
    expect(customerProfitMarketplacesSchema.safeParse({ ozon: [MOYSKLAD_ID] }).success).toBe(true);
    expect(
      analyticsQuerySchema.safeParse({
        dataset: "orders",
        filters: [{ field: "product.id", op: "eq", value: MOYSKLAD_ID }],
      }).success,
    ).toBe(true);
  });

  it("still rejects values that are not UUID-shaped", () => {
    expect(getProductsByIdsSchema.safeParse({ ids: ["0107-74"] }).success).toBe(false);
    expect(
      analyticsQuerySchema.safeParse({
        dataset: "orders",
        filters: [{ field: "product.id", op: "eq", value: "not-a-uuid" }],
      }).success,
    ).toBe(false);
  });
});
