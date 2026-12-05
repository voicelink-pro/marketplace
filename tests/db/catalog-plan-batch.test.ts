import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { as, createTestDb, type TestDb } from "./harness";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/public", () => ({ createPublicClient: vi.fn() }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({
  isLocalPgliteSandboxEnabled: () => true, runInAnonPgliteSandbox: vi.fn(),
}));

import { runInAnonPgliteSandbox } from "@/modules/catalog/local-pglite-sandbox";
import { getPublishedAppBySlug, listCatalogApps, listPublishedPlanRates } from "@/modules/catalog/queries";
import { DEFAULT_CATALOG_FILTERS } from "@/modules/catalog/filters";

describe("F06 batch query on real PGlite with anonymous RLS", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await db.exec(readFileSync(fileURLToPath(new URL("../../supabase/seed.sql", import.meta.url)), "utf8"));
    vi.mocked(runInAnonPgliteSandbox).mockImplementation((work) => as(db, "anon", null, work));
  });
  afterAll(async () => { await db?.close(); });

  it("matches detail plans for every published seed app and excludes draft/submitted plans", async () => {
    const page = await listCatalogApps(DEFAULT_CATALOG_FILTERS, 48);
    expect(page.totalCount).toBe(10);
    const slugs = page.items.map((app) => app.slug);
    const plans = await listPublishedPlanRates([...slugs, "stealth-draft-app", "pending-review-app"]);
    expect(plans.size).toBe(10);
    expect(plans.has("stealth-draft-app")).toBe(false);
    expect(plans.has("pending-review-app")).toBe(false);
    for (const slug of slugs) {
      const detail = await getPublishedAppBySlug(slug);
      expect(plans.get(slug)).toEqual(detail!.plans);
    }
  });
});
