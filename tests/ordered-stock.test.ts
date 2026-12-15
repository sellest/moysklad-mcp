import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/client.js", () => ({ moyskladGet: vi.fn() }));
vi.mock("../src/tools/query-analytics.js", () => ({ handleQueryAnalytics: vi.fn() }));
import { moyskladGet } from "../src/client.js";
import { handleQueryAnalytics } from "../src/tools/query-analytics.js";
import { handleOrderedStockLevels } from "../src/tools/ordered-stock.js";

const get = vi.mocked(moyskladGet);
const qa = vi.mocked(handleQueryAnalytics);
const root = "https://api.moysklad.ru/api/remap/1.2/entity/";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PARENT = id(900);
const ordered = (n: number, qty = "1", product = PARENT) => ({
  product_id: product,
  article: product === PARENT ? "0107-74" : "SOLO",
  product_name: "Demo",
  variant_id: n === 0 ? product : id(n),
  ordered_quantity: qty,
});
const page = (rows: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: "complete",
    rows,
    next_offset: null,
    metadata: { unresolved: { positions: 0 }, excluded: {}, order_policy: { include_unposted: false } },
    ...extra,
  });
const stockRow = (n: number, stock: number, reserve = 0, type = "variant") => ({
  meta: { type, href: `${root}${type}/${id(n)}` },
  stock,
  reserve,
});
const card = (n: number, size: string) => ({
  id: id(n),
  meta: { type: "variant", href: root + "variant/" + id(n) },
  characteristics: [{ name: "Размер", value: size }],
});
/** Route mocked API calls by path so tests do not depend on call order. */
function api(stock: (filter: string) => unknown, cards: unknown[] = []) {
  get.mockImplementation(async (path: string) => {
    const q = new URL(path, "https://x").searchParams;
    if (path.startsWith("/report/stock/all")) return stock(q.get("filter")!);
    if (path.startsWith("/entity/variant")) return { rows: cards };
    throw new Error("unexpected " + path);
  });
}
beforeEach(() => {
  get.mockReset();
  qa.mockReset();
});

describe("get_ordered_stock_levels", () => {
  it("splits ordered sizes into 0/1/2 tables by physical stock with reserve and free stock", async () => {
    qa.mockResolvedValueOnce(page([ordered(1, "2"), ordered(2), ordered(3), ordered(4)]));
    api(
      () => ({
        meta: { size: 5 },
        rows: [
          stockRow(1, 0),
          stockRow(2, 1, 1),
          stockRow(3, 2, 0),
          stockRow(4, 20, 3),
          // A parent card row must be ignored, never merged into sizes.
          { meta: { type: "product", href: root + "product/" + PARENT }, stock: 23, reserve: 3 },
        ],
      }),
      [card(1, "36 (140-145)"), card(2, "38"), card(3, "40"), card(4, "42")],
    );
    const r = JSON.parse(await handleOrderedStockLevels({ date: "2026-12-13" }));
    expect(r.status).toBe("complete");
    expect(r.tables.map((t: any) => [t.physical_stock, t.rows.map((x: any) => x.size)])).toEqual([
      [0, [36]],
      [1, [38]],
      [2, [40]],
    ]);
    expect(r.tables[0].rows[0]).toMatchObject({ article: "0107-74", ordered_quantity: "2", stock: 0, free_stock: 0 });
    expect(r.tables[1].rows[0]).toMatchObject({ stock: 1, reserve: 1, free_stock: 0 });
    expect(r.summary).toMatchObject({ ordered_items: 4, stock_reported: 4, stock_unknown: 0 });
    const call = qa.mock.calls[0][0] as any;
    expect(call.date_range).toEqual({
      from: "2026-12-13T00:00:00",
      to_exclusive: "2026-12-14T00:00:00",
      timezone: "Europe/Moscow",
    });
    const filter = new URL(get.mock.calls[0][0], "https://x").searchParams.get("filter")!;
    expect(filter).toContain(`variant=${root}variant/${id(1)}`);
    expect(filter).not.toContain("product=");
  });

  it("never treats a missing stock row as zero", async () => {
    qa.mockResolvedValueOnce(page([ordered(1), ordered(2)]));
    api(() => ({ meta: { size: 1 }, rows: [stockRow(1, 0)] }), [card(1, "36"), card(2, "38")]);
    const r = JSON.parse(await handleOrderedStockLevels({ date: "2026-12-13" }));
    expect(r.status).toBe("partial");
    expect(r.tables[0].rows).toHaveLength(1);
    expect(r.unknown_stock).toEqual([
      expect.objectContaining({ size: 38, stock: null, free_stock: null, stock_status: "not_returned" }),
    ]);
  });

  it("falls back to per-ID requests when a batch fails and isolates the failing item", async () => {
    qa.mockResolvedValueOnce(page([ordered(1), ordered(2)]));
    api(
      (filter) => {
        const n = (filter.match(/variant=/g) ?? []).length;
        if (n > 1) throw new Error("API_TIMEOUT: API did not respond after 3 attempts; retry later.");
        if (filter.includes(id(2))) throw new Error("API_NETWORK_ERROR: API connection failed.");
        return { meta: { size: 1 }, rows: [stockRow(1, 1)] };
      },
      [card(1, "36"), card(2, "38")],
    );
    const r = JSON.parse(await handleOrderedStockLevels({ date: "2026-12-13" }));
    expect(r.status).toBe("partial");
    expect(r.tables[1].rows.map((x: any) => x.size)).toEqual([36]);
    expect(r.unknown_stock[0]).toMatchObject({
      size: 38,
      stock_status: "request_failed",
      stock_error: "API_NETWORK_ERROR",
    });
    expect(r.diagnostics.batch_fallbacks).toBe(1);
    expect(r.diagnostics.errors[0].error).toBe("API_TIMEOUT");
  });

  it("stops on authentication failure instead of returning a degraded report", async () => {
    qa.mockResolvedValueOnce(page([ordered(1)]));
    api(() => {
      throw new Error("AUTH_FAILED: MoySklad token rejected.");
    });
    await expect(handleOrderedStockLevels({ date: "2026-12-13" })).rejects.toThrow(/AUTH_FAILED/);
  });

  it("reads every ordered page, keeps products without modifications and marks unresolved orders partial", async () => {
    const SOLO = id(800);
    qa.mockResolvedValueOnce(page([ordered(1)], { next_offset: 1, status: "partial" }));
    qa.mockResolvedValueOnce(page([ordered(0, "3", SOLO)]));
    api(
      (filter) =>
        filter.includes("product=")
          ? {
              meta: { size: 1 },
              rows: [{ meta: { type: "product", href: root + "product/" + SOLO }, stock: 2, reserve: 1 }],
            }
          : { meta: { size: 1 }, rows: [stockRow(1, 0)] },
      [card(1, "36")],
    );
    const r = JSON.parse(await handleOrderedStockLevels({ date: "2026-12-13" }));
    expect((qa.mock.calls[1][0] as any).offset).toBe(1);
    expect(r.status).toBe("partial");
    expect(r.diagnostics.orders_status).toBe("partial");
    expect(r.tables[2].rows[0]).toMatchObject({
      article: "SOLO",
      size: null,
      size_status: "no_modifications",
      ordered_quantity: "3",
      free_stock: 1,
    });
  });

  it("rejects an invalid calendar date", async () => {
    await expect(handleOrderedStockLevels({ date: "2026-02-30" })).rejects.toThrow(/INVALID_ARGUMENT/);
  });
});
