import { randomUUID } from "node:crypto";
import { createCatalogHttpSession } from "./catalog-http-session";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
import { COMMISSION_FILTER_OPTIONS } from "@/modules/catalog/constants";
import { DEFAULT_CATALOG_FILTERS, parseCatalogFilters } from "@/modules/catalog/filters";

vi.mock("server-only", () => ({}));
// Replace only Next's request-context boundary; execute production queries
// against the actual Data API with the public key and no user session.
vi.mock("@/lib/supabase/public", () => ({
  createPublicClient: async () => createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  ),
}));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({
  isLocalPgliteSandboxEnabled: () => false,
}));

import { listCatalogApps } from "@/modules/catalog/queries";
import { createPublicClient } from "@/lib/supabase/public";

const base = process.env.E9_HTTP_BASE_URL;

async function matchingFilters() {
  const first = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
  expect(first.items.length, "The local catalog seed must contain published offers").toBeGreaterThan(0);
  const app = first.items[0]!;
  const commission = COMMISSION_FILTER_OPTIONS.find((option) => option.minBps <= app.maxCommissionBps);
  return parseCatalogFilters({
    q: app.name, category: app.categories[0], platform: app.platforms[0],
    language: app.languages[0], commission: commission?.value,
  });
}

describe("F05 catalog pagination through the real Data API", () => {
  let httpSession: Awaited<ReturnType<typeof createCatalogHttpSession>>;
  beforeAll(async () => { if (base) httpSession = await createCatalogHttpSession(); });
  afterAll(async () => { await httpSession?.dispose(); });
  it("recovers the full public total and page 1 for a stale URL", async () => {
    const client = await createPublicClient();
    const count = await client.from("catalog_listings").select("app_id", { count: "exact", head: true });
    expect(count.error).toBeNull();
    expect(count.count).toBeGreaterThan(0);
    const first = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
    const stale = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, page: 10_000 });
    expect(stale).toEqual(first);
    expect(stale.totalCount).toBe(count.count);
  });

  it("recovers only the matching offers with all filters retained", async () => {
    const filters = await matchingFilters();
    const first = await listCatalogApps(filters);
    expect(first.totalCount).toBeGreaterThan(0);
    const stale = await listCatalogApps({ ...filters, page: 999 });
    expect(stale).toEqual(first);
  });

  it("preserves a valid later page and its total", async () => {
    const first = await listCatalogApps(DEFAULT_CATALOG_FILTERS, 1);
    expect(first.totalCount).toBeGreaterThan(1);
    const second = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, page: 2 }, 1);
    expect(second.page).toBe(2);
    expect(second.totalCount).toBe(first.totalCount);
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.appId).not.toBe(first.items[0]!.appId);
  });

  it("reports zero for a genuinely unmatched search, including literal wildcards", async () => {
    const result = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, q: `${randomUUID()}%_`, page: 999 });
    expect(result).toMatchObject({ items: [], page: 1, totalCount: 0, totalPages: 1 });
  });

  it.skipIf(!base)("redirects stale HTTP URLs with filters preserved in Discover, then renders the right state", async () => {
    const filters = await matchingFilters();
    const filtered = new URLSearchParams({
      q: filters.q, category: filters.category!, platform: filters.platform!, language: filters.language!,
      ...(filters.commission ? { commission: filters.commission } : {}),
    });
    const cases = [
      { params: new URLSearchParams(), empty: false },
      { params: filtered, empty: false },
      { params: new URLSearchParams({ q: randomUUID() }), empty: true },
    ];
    for (const { params, empty } of cases) {
      const stale = new URLSearchParams(params);
      stale.set("page", "999");
      const response = await fetch(`${base}/creator/discover?${stale}`, { headers: { cookie: httpSession.cookie }, redirect: "manual" });
      const html = await response.text();
      // Next may stream the shell before CatalogContent resolves; then redirect
      // is emitted as a refresh meta tag rather than an HTTP Location header.
      const meta = html.match(/<meta\b[^>]*http-equiv="refresh"[^>]*content="[^"]*?url=([^"]*)"/i)?.[1];
      const target = response.headers.get("location") ?? meta?.replaceAll("&amp;", "&");
      expect(target, "Expected a Location header or streamed redirect").toBeDefined();
      const destination = new URL(target!, base);
      expect(destination.origin).toBe(new URL(base!).origin);
      expect(destination.pathname).toBe("/creator/discover");
      expect(Object.fromEntries(destination.searchParams)).toEqual(Object.fromEntries(params));
      expect(html).not.toContain("No apps are listed yet");
      const final = await fetch(destination, { headers: { cookie: httpSession.cookie } });
      expect(final.status).toBe(200);
      const finalHtml = await final.text();
      expect(finalHtml).not.toContain("No apps are listed yet");
      expect(finalHtml).not.toContain("NEXT_REDIRECT");
      expect(finalHtml).not.toContain("data-next-error");
      if (empty) expect(finalHtml).toContain("No apps match these filters");
      else expect(finalHtml).toContain('aria-labelledby="all-apps-heading"');
    }
  });
});
