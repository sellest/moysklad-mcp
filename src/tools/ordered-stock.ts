import { z } from "zod";
import { moyskladGet } from "../client.js";
import { assortmentFields } from "../report-lib.js";
import { checkCancelled, reportProgress } from "../report-context.js";
import { handleQueryAnalytics } from "./query-analytics.js";
import type { ToolDef } from "../types.js";

const ROOT = "https://api.moysklad.ru/api/remap/1.2/entity/";
const STOCK_WEIGHT = 5;
const BATCH = 20;
const MAX_ITEMS = 2000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export const orderedStockSchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("Order day YYYY-MM-DD in the report timezone; orders in [date 00:00, next day 00:00)."),
    levels: z
      .array(z.number().int().min(0).max(100))
      .min(1)
      .max(5)
      .default([0, 1, 2])
      .describe("Physical stock levels to tabulate separately. Default 0, 1 and 2 pieces."),
    include_unposted: z.boolean().default(false),
    include_cancelled: z.boolean().default(false),
  })
  .strict();
type Params = z.infer<typeof orderedStockSchema>;
type Row = Record<string, any>;

type Ordered = {
  key: string;
  type: "variant" | "product";
  id: string;
  product_id: string;
  article: string | null;
  product_name: string | null;
  ordered_quantity: string;
};
export type StockStatus = "reported" | "not_returned" | "request_failed";
type Stock = { stock: number | null; reserve: number | null; status: StockStatus; error: string | null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const errorCode = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return (/^([A-Z_]+):/.exec(m)?.[1] ?? m.slice(0, 120)) || "UNKNOWN";
};
/** Authentication/configuration failures must stop the report instead of degrading to per-item errors. */
const fatal = (e: unknown) => /AUTH|FORBIDDEN|401|403|Auth not configured/i.test(String((e as Error)?.message ?? e));

function nextDay(date: string) {
  const d = new Date(date + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date)
    throw new Error("INVALID_ARGUMENT: invalid calendar date.");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** All ordered assortment identities for the day, via the same order policy as query_analytics. */
async function orderedItems(p: Params, timezone: string) {
  const items: Ordered[] = [];
  let metadata: Row | null = null,
    status = "complete";
  for (let offset: number | null = 0; offset !== null; ) {
    checkCancelled();
    const page = JSON.parse(
      await handleQueryAnalytics({
        dataset: "orders",
        operation: "query",
        date_range: { from: `${p.date}T00:00:00`, to_exclusive: `${nextDay(p.date)}T00:00:00`, timezone },
        dimensions: ["variant"],
        measures: ["ordered_quantity"],
        order_by: { field: "ordered_quantity", direction: "desc" },
        include_unposted: p.include_unposted,
        include_cancelled: p.include_cancelled,
        limit: 100,
        offset,
      }),
    );
    metadata ??= page.metadata;
    if (page.status !== "complete") status = page.status;
    for (const r of page.rows) {
      if (!UUID.test(r.variant_id ?? "") || !UUID.test(r.product_id ?? ""))
        throw new Error("INCOMPLETE_SOURCE: Ordered row without assortment identity.");
      items.push({
        key: `${r.product_id}:${r.variant_id}`,
        type: r.variant_id === r.product_id ? "product" : "variant",
        id: r.variant_id,
        product_id: r.product_id,
        article: r.article ?? null,
        product_name: r.product_name ?? null,
        ordered_quantity: r.ordered_quantity,
      });
      if (items.length > MAX_ITEMS) throw new Error("STORAGE_LIMIT: Too many ordered items for one stock report.");
    }
    offset = page.next_offset;
  }
  if (new Set(items.map((i) => i.key)).size !== items.length)
    throw new Error("INCOMPLETE_SOURCE: Duplicate ordered assortment identity.");
  return { items, metadata: metadata ?? {}, status };
}

/** Current stock for exact IDs. Rows for other identities (e.g. a parent card) are ignored, never merged. */
async function stockBatch(type: string, ids: string[]) {
  const filter = ["stockMode=all", "quantityMode=all", "archived=true", "archived=false"];
  for (const id of ids) filter.push(`${type}=${ROOT}${type}/${id}`);
  const out = new Map<string, Row>();
  for (let offset = 0; ; ) {
    const q = new URLSearchParams({
      groupBy: "variant",
      limit: "1000",
      offset: String(offset),
      filter: filter.join(";"),
    });
    const data = (await moyskladGet("/report/stock/all?" + q, STOCK_WEIGHT)) as { rows?: Row[]; meta?: Row };
    if (
      !Array.isArray(data.rows) ||
      !Number.isInteger(data.meta?.size) ||
      data.meta!.size > 5000 ||
      (!data.rows.length && offset < data.meta!.size)
    )
      throw new Error("INCOMPLETE_PAGE: Stock page incomplete or exceeds budget.");
    for (const row of data.rows) {
      const ref = assortmentFields(row);
      if (ref.assortment_type !== type || !ids.includes(ref.assortment_id ?? "")) continue;
      if (out.has(ref.assortment_id!)) throw new Error("INCOMPLETE_PAGE: Duplicate stock identity.");
      out.set(ref.assortment_id!, row);
    }
    offset += data.rows.length;
    if (offset >= data.meta!.size) break;
  }
  return out;
}

/** Batched exact-ID lookup; a failed batch falls back to one request per ID, so one bad item cannot hide the rest. */
export async function stockByIds(type: string, ids: string[], diagnostics: Row) {
  const result = new Map<string, Stock>();
  const save = (id: string, row: Row | undefined) =>
    result.set(
      id,
      row
        ? { stock: num(row.stock), reserve: num(row.reserve), status: "reported", error: null }
        : { stock: null, reserve: null, status: "not_returned", error: null },
    );
  for (let i = 0; i < ids.length; i += BATCH) {
    checkCancelled();
    const batch = ids.slice(i, i + BATCH);
    try {
      const rows = await stockBatch(type, batch);
      diagnostics.stock_requests++;
      for (const id of batch) save(id, rows.get(id));
    } catch (e) {
      if (fatal(e)) throw e;
      diagnostics.batch_fallbacks++;
      diagnostics.errors.push({ scope: `${type} batch of ${batch.length}`, error: errorCode(e) });
      for (const id of batch) {
        try {
          const rows = await stockBatch(type, [id]);
          diagnostics.stock_requests++;
          save(id, rows.get(id));
        } catch (single) {
          if (fatal(single)) throw single;
          result.set(id, { stock: null, reserve: null, status: "request_failed", error: errorCode(single) });
        }
      }
    }
    await reportProgress("fetch_stock", { processed_stock_items: batch.length });
  }
  return result;
}

/** Variant cards give the explicit size; a missing card leaves size null rather than guessing from names. */
async function variantSizes(ids: string[], diagnostics: Row) {
  const sizes = new Map<string, { size: number | null; size_raw: string | null }>();
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    try {
      const q = new URLSearchParams({
        filter: [...batch.map((id) => `id=${id}`), "archived=true", "archived=false"].join(";"),
        limit: String(BATCH),
      });
      const data = (await moyskladGet("/entity/variant?" + q)) as { rows?: Row[] };
      for (const card of data.rows ?? []) {
        if (!batch.includes(card.id)) continue;
        const f = assortmentFields(card);
        sizes.set(card.id, { size: f.size ?? null, size_raw: f.size_raw ?? null });
      }
    } catch (e) {
      if (fatal(e)) throw e;
      diagnostics.errors.push({ scope: `variant cards batch of ${batch.length}`, error: errorCode(e) });
    }
  }
  return sizes;
}

export async function handleOrderedStockLevels(params: unknown) {
  const p = orderedStockSchema.parse(params);
  const levels = [...new Set(p.levels)].sort((a, b) => a - b);
  const timezone = process.env.MOYSKLAD_REPORT_TIMEZONE ?? "Europe/Moscow";
  const started = new Date().toISOString();
  const ordered = await orderedItems(p, timezone);
  await reportProgress("fetch_stock", { expected_stock_items: ordered.items.length });
  const diagnostics: Row = { stock_requests: 0, batch_fallbacks: 0, errors: [] as Row[] };
  const ids = (type: string) => ordered.items.filter((i) => i.type === type).map((i) => i.id);
  const stock = new Map([
    ...(await stockByIds("variant", ids("variant"), diagnostics)),
    ...(await stockByIds("product", ids("product"), diagnostics)),
  ]);
  const sizes = await variantSizes(ids("variant"), diagnostics);

  const rows = ordered.items.map((i) => {
    const s = stock.get(i.id)!;
    const size = i.type === "variant" ? sizes.get(i.id) : undefined;
    return {
      article: i.article,
      product_name: i.product_name,
      size: size ? (size.size ?? size.size_raw) : null,
      size_status: i.type === "product" ? "no_modifications" : size ? "resolved" : "unavailable",
      ordered_quantity: i.ordered_quantity,
      stock: s.stock,
      reserve: s.reserve,
      free_stock: s.stock !== null && s.reserve !== null ? s.stock - s.reserve : null,
      stock_status: s.status,
      ...(s.error ? { stock_error: s.error } : {}),
      assortment_type: i.type,
      assortment_id: i.id,
      product_id: i.product_id,
    };
  });
  const sort = (a: Row, b: Row) =>
    String(a.article ?? "").localeCompare(String(b.article ?? ""), "ru") ||
    String(a.size ?? "").localeCompare(String(b.size ?? ""), "ru", { numeric: true });
  const known = rows.filter((r) => r.stock_status === "reported" && r.stock !== null);
  const unknown = rows.filter((r) => !(r.stock_status === "reported" && r.stock !== null)).sort(sort);
  const tables = levels.map((level) => ({
    physical_stock: level,
    rows: known.filter((r) => r.stock === level).sort(sort),
  }));
  const orderComplete = ordered.status === "complete";
  const complete = orderComplete && unknown.length === 0;
  const meta = ordered.metadata;
  return JSON.stringify({
    status: complete ? "complete" : "partial",
    data_complete: complete,
    date: p.date,
    timezone,
    levels,
    tables,
    unknown_stock: unknown,
    summary: {
      ordered_items: rows.length,
      stock_reported: known.length,
      stock_unknown: unknown.length,
      per_level: Object.fromEntries(tables.map((t) => [String(t.physical_stock), t.rows.length])),
    },
    diagnostics: {
      orders_status: ordered.status,
      orders_unresolved: meta.unresolved ?? null,
      orders_excluded: meta.excluded ?? null,
      order_policy: meta.order_policy ?? null,
      documents_processed: meta.documents_processed ?? null,
      positions_processed: meta.positions_processed ?? null,
      stock_method: "exact assortment IDs in batches of 20; failed batch retried per ID",
      stock_requests: diagnostics.stock_requests,
      batch_fallbacks: diagnostics.batch_fallbacks,
      errors: diagnostics.errors,
      started_at: started,
      finished_at: new Date().toISOString(),
    },
    rules: {
      ordered_quantity: "pieces ordered on the date under the order policy; orders are not shipments",
      stock: "current physical stock at report time, not end of the order date",
      free_stock: "stock minus reserve",
      unknown:
        "Items in unknown_stock have no confirmed stock and must not be reported as zero. Report them separately with stock_status.",
      identity:
        "One row per ordered modification (or product without modifications). Parent cards of modifications are never added or summed.",
      completeness:
        "If status is partial, state in the report that the stock section is incomplete and list unknown_stock or the order diagnostics.",
    },
  });
}

export const tools: ToolDef[] = [
  {
    name: "get_ordered_stock_levels",
    schema: orderedStockSchema,
    handler: handleOrderedStockLevels,
    description:
      "Daily low-stock section for ordered goods: takes every article/size ordered on date (customer orders, same policy as query_analytics) and returns current physical stock, reserve and free stock for those exact modification IDs, split into separate tables by physical stock level (default 0, 1, 2). Use this instead of get_stock pages for 'остатки 0/1/2 по заказанным за сутки'. Items whose stock could not be confirmed are listed in unknown_stock, never as zero. status=partial means the section is incomplete: say so explicitly. May return job_id: poll get_report_job every >=3 seconds. Read-only.",
  },
];
