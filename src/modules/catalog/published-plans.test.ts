import { createClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/public", () => ({ createPublicClient: vi.fn() }));
vi.mock("./local-pglite-sandbox", () => ({
  isLocalPgliteSandboxEnabled: vi.fn(), runInAnonPgliteSandbox: vi.fn(),
}));

import { createPublicClient } from "@/lib/supabase/public";
import { isLocalPgliteSandboxEnabled, runInAnonPgliteSandbox } from "./local-pglite-sandbox";
import { listPublishedPlanRates } from "./queries";

const rawPlan = {
  app_slug: "pulse-coach", id: "plan-1", plan_name: "Monthly", billing_interval: "month",
  price_minor: "3900", currency: "EUR", commission_bps: 2000, sort_order: 0,
};

describe.each([false, true])("published plans in batches (PGlite: %s)", (sandbox) => {
  const fetchMock = vi.fn();
  const query = vi.fn();

  function respond(rows: typeof rawPlan[], count = rows.length) {
    if (sandbox) query.mockResolvedValueOnce({ rows });
    else fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(rows), {
      headers: { "content-type": "application/json", "content-range": `0-${rows.length - 1}/${count}` },
    }));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isLocalPgliteSandboxEnabled).mockReturnValue(sandbox);
    vi.mocked(createPublicClient).mockResolvedValue(createClient<Database>(
      "http://localhost:54321", "test-publishable-key", {
        accessToken: async () => null,
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: fetchMock },
      },
    ));
    vi.mocked(runInAnonPgliteSandbox).mockImplementation((work) => work({ query } as never));
  });

  it("skips the database for empty or invalid slug lists", async () => {
    expect(await listPublishedPlanRates([])).toEqual(new Map());
    expect(await listPublishedPlanRates(["", "../secret", "a".repeat(61), "app,other"])).toEqual(new Map());
    expect(createPublicClient).not.toHaveBeenCalled();
    expect(runInAnonPgliteSandbox).not.toHaveBeenCalled();
  });

  it("deduplicates slugs, groups only returned plans and preserves integer amounts", async () => {
    respond([rawPlan, { ...rawPlan, id: "plan-2", price_minor: "9007199254740993", sort_order: 1 }]);
    const result = await listPublishedPlanRates([" PULSE-COACH ", "pulse-coach", "missing-app", "../secret"]);
    expect([...result.keys()]).toEqual(["pulse-coach"]);
    expect(result.get("pulse-coach")?.map((plan) => plan.priceMinor)).toEqual([3900n, 9007199254740993n]);
    if (sandbox) {
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]![1]).toEqual([["pulse-coach", "missing-app"]]);
      expect(query.mock.calls[0]![0]).toContain("public.catalog_plan_rates");
    } else {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(String(fetchMock.mock.calls[0]![0]));
      expect(url.pathname).toBe("/rest/v1/catalog_plan_rates");
      expect(url.searchParams.get("app_slug")).toBe("in.(pulse-coach,missing-app)");
      expect(url.searchParams.get("select")).toBe("app_slug,id,plan_name,billing_interval,price_minor,currency,commission_bps,sort_order");
      expect(url.searchParams.get("order")).toBe("app_slug.asc,sort_order.asc,plan_name.asc,id.asc");
    }
  });

  it("reads plans for all visible cards in a single request", async () => {
    const slugs = Array.from({ length: 27 }, (_, index) => `app-${index}`);
    respond(slugs.map((app_slug) => ({ ...rawPlan, app_slug })));
    const result = await listPublishedPlanRates([...slugs, ...slugs]);
    expect(result.size).toBe(27);
    expect(sandbox ? query : fetchMock).toHaveBeenCalledTimes(1);
  });

  it("propagates read failures without returning incomplete prices", async () => {
    if (sandbox) query.mockRejectedValueOnce(new Error("database unavailable"));
    else fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "42501", message: "denied" }), { status: 403 }));
    await expect(listPublishedPlanRates(["pulse-coach"])).rejects.toThrow(
      sandbox ? "database unavailable" : "Could not load catalog plans (42501)",
    );
  });

  if (!sandbox) {
    it("bounds IN lists for larger collections instead of issuing a request per app", async () => {
      const slugs = Array.from({ length: 41 }, (_, index) => `app-${index}`);
      respond(slugs.slice(0, 40).map((app_slug) => ({ ...rawPlan, app_slug })));
      respond([{ ...rawPlan, app_slug: slugs[40]! }]);
      expect((await listPublishedPlanRates(slugs)).size).toBe(41);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("fetches beyond the API row cap without losing the last plan", async () => {
      respond(Array.from({ length: 1000 }, (_, index) => ({ ...rawPlan, id: `plan-${index}` })), 1001);
      respond([{ ...rawPlan, id: "last-plan" }], 1001);
      const result = await listPublishedPlanRates(["pulse-coach"]);
      expect(result.get("pulse-coach")).toHaveLength(1001);
      const next = new URL(String(fetchMock.mock.calls[1]![0]));
      expect(next.searchParams.get("offset")).toBe("1000");
      expect(next.searchParams.get("limit")).toBe("1000");
    });

    it("uses the total to avoid an out-of-range request at exactly 1000 plans", async () => {
      respond(Array.from({ length: 1000 }, (_, index) => ({ ...rawPlan, id: `plan-${index}` })));
      expect((await listPublishedPlanRates(["pulse-coach"])).get("pulse-coach")).toHaveLength(1000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("uses the actual returned length when the server has a lower row cap", async () => {
      respond(Array.from({ length: 100 }, (_, index) => ({ ...rawPlan, id: `plan-${index}` })), 101);
      respond([{ ...rawPlan, id: "last-plan" }], 101);
      expect((await listPublishedPlanRates(["pulse-coach"])).get("pulse-coach")).toHaveLength(101);
      expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get("offset")).toBe("100");
    });

    it("discards partial data if a later page fails", async () => {
      respond(Array.from({ length: 1000 }, (_, index) => ({ ...rawPlan, id: `plan-${index}` })), 1001);
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "57014", message: "timeout" }), { status: 400 }));
      await expect(listPublishedPlanRates(["pulse-coach"])).rejects.toThrow("Could not load catalog plans (57014)");
    });
  }
});
