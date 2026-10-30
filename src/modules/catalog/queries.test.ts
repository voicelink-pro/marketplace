import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CATALOG_FILTERS, parseCatalogFilters } from "./filters";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/public", () => ({ createPublicClient: vi.fn() }));
vi.mock("./local-pglite-sandbox", () => ({
  isLocalPgliteSandboxEnabled: vi.fn(),
  runInAnonPgliteSandbox: vi.fn(),
}));

import { createPublicClient } from "@/lib/supabase/public";
import { isLocalPgliteSandboxEnabled, runInAnonPgliteSandbox } from "./local-pglite-sandbox";
import { listCatalogApps } from "./queries";

const row = {
  app_id: "11111111-1111-4111-8111-111111111111",
  slug: "published-app",
  name: "Published app",
  organization_name: "Company",
  tagline: "Published offer",
  categories: ["fitness"],
  platforms: ["web"],
  languages: ["en"],
  logo_url: null,
  cover_image_url: null,
  min_commission_bps: 2000,
  max_commission_bps: 3000,
  published_at: "2026-10-28T00:00:00.000Z",
  total_count: 10,
};

describe.each([false, true])("catalog pagination (PGlite: %s)", (sandbox) => {
  const rpc = vi.fn();
  const query = vi.fn();
  const read = sandbox ? query : rpc;

  function respond(rows: typeof row[]) {
    read.mockResolvedValueOnce(sandbox ? { rows } : { data: rows, error: null });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isLocalPgliteSandboxEnabled).mockReturnValue(sandbox);
    vi.mocked(createPublicClient).mockResolvedValue({ rpc } as never);
    vi.mocked(runInAnonPgliteSandbox).mockImplementation((work) => work({ query } as never));
  });

  it("recovers the true count and first page when a stale page has no rows", async () => {
    respond([]);
    respond([row]);
    const result = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, page: 999 }, 9);
    expect(result).toMatchObject({ page: 1, totalCount: 10, totalPages: 2, pageSize: 9 });
    expect(result.items.map((app) => app.slug)).toEqual([row.slug]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps every active filter when recovering a page", async () => {
    const filters = parseCatalogFilters({
      q: "offer 100%_", category: "fitness", platform: "web", language: "en",
      commission: "20", page: "999",
    });
    respond([]);
    respond([{ ...row, total_count: 1 }]);
    const result = await listCatalogApps(filters, 6);
    expect(result).toMatchObject({ page: 1, totalCount: 1, totalPages: 1, pageSize: 6 });
    if (sandbox) {
      expect(query.mock.calls[1]![1]).toEqual(["offer 100%_", "fitness", "web", "en", 2000, 1, 6]);
    } else {
      expect(rpc).toHaveBeenLastCalledWith("list_catalog_apps", {
        p_search: "offer 100%_", p_category: "fitness", p_platform: "web",
        p_language: "en", p_min_commission_bps: 2000, p_page: 1, p_page_size: 6,
      });
    }
  });

  it("preserves a valid later page without an extra read", async () => {
    respond([row]);
    const result = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, page: 2 }, 9);
    expect(result).toMatchObject({ page: 2, totalCount: 10, totalPages: 2 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps a truly empty first page empty without retrying", async () => {
    respond([]);
    const result = await listCatalogApps(DEFAULT_CATALOG_FILTERS);
    expect(result).toMatchObject({ items: [], page: 1, totalCount: 0, totalPages: 1 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("normalizes a high page even when filters have no matches", async () => {
    respond([]);
    respond([]);
    const result = await listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, q: "no match", page: 999 });
    expect(result).toMatchObject({ items: [], page: 1, totalCount: 0, totalPages: 1 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("propagates a failed recovery read instead of reporting an empty catalog", async () => {
    respond([]);
    if (sandbox) query.mockRejectedValueOnce(new Error("database unavailable"));
    else rpc.mockResolvedValueOnce({ data: null, error: { code: "57014" } });
    await expect(listCatalogApps({ ...DEFAULT_CATALOG_FILTERS, page: 999 })).rejects.toThrow(
      sandbox ? "database unavailable" : "Could not load catalog (57014)",
    );
  });
});
