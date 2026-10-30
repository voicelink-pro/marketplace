import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./queries", () => ({ listPublishedPlanRates: vi.fn() }));
vi.mock("@/lib/log", () => ({ logUnexpected: vi.fn() }));

import { logUnexpected } from "@/lib/log";
import { AppCard } from "./components/app-card";
import { FeaturedSlide } from "./components/featured-slide";
import { loadCatalogPlanInfo } from "./plan-info";
import { listPublishedPlanRates, type CatalogAppCard, type PublishedPlanRate } from "./queries";

const plan: PublishedPlanRate = {
  id: "monthly", planName: "Monthly", billingInterval: "month", priceMinor: 1900n,
  currency: "EUR", commissionBps: 2000, sortOrder: 0,
};
const app: CatalogAppCard = {
  appId: "app-1", slug: "pulse-coach", name: "Pulse Coach", organizationName: "Pulse Labs",
  tagline: "A real published offer", categories: ["fitness"], platforms: ["web"], languages: ["en"],
  logoUrl: null, coverImageUrl: null, minCommissionBps: 2000, maxCommissionBps: 2000,
  publishedAt: "2026-10-28T00:00:00Z",
};

describe("catalog card plan details", () => {
  beforeEach(() => vi.resetAllMocks());

  it("keeps billing order and per-customer amounts unchanged after batching", async () => {
    vi.mocked(listPublishedPlanRates).mockResolvedValue(new Map([
      [app.slug, [plan, { ...plan, id: "premium", priceMinor: 3900n }, { ...plan, id: "year", billingInterval: "year", priceMinor: 12000n }]],
      ["weekly-app", [{ ...plan, billingInterval: "week", priceMinor: 999n, commissionBps: 1250 }]],
    ]));
    const info = await loadCatalogPlanInfo([app.slug, "weekly-app"]);
    expect(listPublishedPlanRates).toHaveBeenCalledTimes(1);
    expect(info.get(app.slug)).toEqual({ billing: ["month", "year"], perCustomer: "up to €7.80/mo per customer" });
    expect(info.get("weekly-app")).toEqual({ billing: ["week"], perCustomer: "€1.24/wk per customer" });
  });

  it("shows billing without inventing amounts for mixed currencies", async () => {
    vi.mocked(listPublishedPlanRates).mockResolvedValue(new Map([[app.slug, [plan, { ...plan, id: "usd", currency: "USD" }]]]));
    expect((await loadCatalogPlanInfo([app.slug])).get(app.slug)).toEqual({ billing: ["month"], perCustomer: null });
  });

  it("renders grid and featured cards with matching amounts", async () => {
    vi.mocked(listPublishedPlanRates).mockResolvedValue(new Map([[app.slug, [plan]]]));
    const planInfo = (await loadCatalogPlanInfo([app.slug])).get(app.slug);
    for (const component of [AppCard, FeaturedSlide]) {
      const html = renderToStaticMarkup(createElement(component, { app, href: `/apps/${app.slug}`, planInfo }));
      expect(html).toContain("€3.80/mo per customer");
      expect(html).toContain('aria-label="Billing"');
    }
  });

  it("keeps cards usable and omits plan details on a failed batch", async () => {
    const error = new Error("Could not load catalog plans (57014)");
    vi.mocked(listPublishedPlanRates).mockRejectedValue(error);
    const info = await loadCatalogPlanInfo([app.slug]);
    expect(info.size).toBe(0);
    expect(logUnexpected).toHaveBeenCalledExactlyOnceWith("catalog.discover.plans", error);
    for (const component of [AppCard, FeaturedSlide]) {
      const html = renderToStaticMarkup(createElement(component, { app, href: `/apps/${app.slug}`, planInfo: info.get(app.slug) }));
      expect(html).toContain("Pulse Coach");
      expect(html).toContain("20");
      expect(html).toContain(`/apps/${app.slug}`);
      expect(html).not.toContain("per customer");
      expect(html).not.toContain('aria-label="Billing"');
    }
  });
});
