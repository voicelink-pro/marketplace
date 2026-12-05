import { randomUUID } from "node:crypto";
import { createCatalogHttpSession } from "./catalog-http-session";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
import { cardPlanInfo } from "@/modules/catalog/discover";
import { DEFAULT_CATALOG_FILTERS } from "@/modules/catalog/filters";

const trace = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/public", () => ({
  createPublicClient: async () => createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
      accessToken: async () => null,
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (input, init) => {
        trace.urls.push(String(input));
        return fetch(input, init);
      } },
    },
  ),
}));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => false }));

import { getPublishedAppBySlug, listCatalogApps, listPublishedPlanRates } from "@/modules/catalog/queries";
import { loadCatalogPlanInfo } from "@/modules/catalog/plan-info";

const base = process.env.E9_HTTP_BASE_URL;
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, options);
const draftSlug = `f06-draft-${randomUUID()}`;

describe("F06 batched public catalog plans through the real Data API", () => {
  let organizationId: string | undefined;
  let httpSession: Awaited<ReturnType<typeof createCatalogHttpSession>>;

  beforeAll(async () => {
    if (base) httpSession = await createCatalogHttpSession();
    const org = await service.from("organizations").insert({ name: draftSlug }).select("id").single();
    if (org.error) throw org.error;
    organizationId = org.data.id;
    const app = await service.from("apps").insert({ organization_id: organizationId, slug: draftSlug, name: "F06 Private Draft" }).select("id").single();
    if (app.error) throw app.error;
    const plan = await service.from("app_plans").insert({
      app_id: app.data.id, name: "Private Plan", external_plan_key: draftSlug,
      billing_interval: "month", price_minor: 9999, currency: "EUR", commission_bps: 2000,
    });
    if (plan.error) throw plan.error;
  });

  afterAll(async () => {
    await httpSession?.dispose();
    if (organizationId) {
      const removed = await service.from("organizations").delete().eq("id", organizationId);
      if (removed.error) throw removed.error;
    }
  });

  it("replaces six detail requests with one plan request and preserves the published amounts", async () => {
    const page = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
    expect(page.items.length, "Local catalog seed must contain at least 3 published offers").toBeGreaterThanOrEqual(3);
    const slugs = page.items.slice(0, 3).map((app) => app.slug);
    trace.urls.length = 0;
    const details = await Promise.all(slugs.map(getPublishedAppBySlug));
    expect(trace.urls).toHaveLength(6);
    expect(details.every(Boolean)).toBe(true);
    trace.urls.length = 0;
    const batch = await listPublishedPlanRates([...slugs, ...slugs]);
    expect(trace.urls).toHaveLength(1);
    const request = new URL(trace.urls[0]!);
    expect(request.pathname).toBe("/rest/v1/catalog_plan_rates");
    expect(request.searchParams.get("select")).not.toMatch(/description|screenshots|terms_text|external_plan_key/);
    for (const detail of details) {
      const plans = batch.get(detail!.slug);
      expect(plans).toBeDefined();
      expect([...plans!].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [...detail!.plans].sort((a, b) => a.id.localeCompare(b.id)),
      );
      expect(cardPlanInfo(plans!)).toEqual(cardPlanInfo(detail!.plans));
    }
  });

  it("returns only published plans and keeps private drafts and nonexistent slugs out", async () => {
    const page = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
    const slug = page.items[0]!.slug;
    const batch = await listPublishedPlanRates([slug, draftSlug, `missing-${randomUUID()}`]);
    expect([...batch.keys()]).toEqual([slug]);
    expect(batch.get(slug)!.length).toBeGreaterThan(0);
    expect(JSON.stringify(batch.get(slug), (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("external_plan_key");
  });

  it.skipIf(!base)("renders the batched amounts on the real filtered catalog", async () => {
    const page = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
    const app = page.items[0]!;
    const info = (await loadCatalogPlanInfo([app.slug])).get(app.slug);
    expect(info).toBeDefined();
    const response = await fetch(`${base}/creator/discover?${new URLSearchParams({ q: app.name })}`, { headers: { cookie: httpSession.cookie } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(app.name);
    if (info?.perCustomer) expect(html).toContain(info.perCustomer);
    expect(html).not.toContain("data-next-error");
    expect(html).not.toContain("No apps are listed yet");
  });
});
