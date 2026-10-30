import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/modules/accounts/viewer", () => ({ requireViewer: vi.fn() }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => false }));
import { createClient } from "@/lib/supabase/server";
import { requireViewer } from "@/modules/accounts/viewer";
import { getAppForAdminReview, listAppsForAdminReview } from "./queries";

const row = {
  id: "11111111-1111-4111-8111-111111111111", name: "Pending App", slug: "pending-app",
  status: "submitted", submitted_at: "2026-10-28T00:00:00Z", created_at: "2026-10-27T00:00:00Z",
  organizations: { name: "Company" },
};

describe("bounded admin review reads", () => {
  const fetchMock = vi.fn();
  function response(rows: unknown[], count: number) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(rows), {
      headers: { "content-type": "application/json", "content-range": `0-${Math.max(0, rows.length - 1)}/${count}` },
    }));
  }
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireViewer).mockResolvedValue({ userId: row.id, isAdmin: true } as never);
    vi.mocked(createClient).mockResolvedValue(createSupabaseClient<Database>("http://localhost:54321", "test-key", {
      accessToken: async () => null, auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetchMock },
    }) as never);
  });
  it("loads one bounded summary query with an exact total and database ordering", async () => {
    response([row], 1003);
    const page = await listAppsForAdminReview({ status: "submitted", page: 2 });
    expect(page).toMatchObject({ page: 2, totalCount: 1003, totalPages: 51, pageSize: 20 });
    expect(page.items[0]).toMatchObject({ organizationName: "Company", name: "Pending App" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toBe("/rest/v1/apps");
    expect(url.searchParams.get("status")).toBe("eq.submitted");
    expect(url.searchParams.get("order")).toBe("submitted_at.asc.nullslast,id.asc");
    expect(url.searchParams.get("offset")).toBe("20");
    expect(url.searchParams.get("limit")).toBe("20");
    expect(url.searchParams.get("select")).not.toMatch(/description|terms_text|app_plans|screenshots/);
  });
  it("denies non-admin queue and detail reads before requesting any app data", async () => {
    vi.mocked(requireViewer).mockResolvedValue({ userId: row.id, isAdmin: false } as never);
    await expect(listAppsForAdminReview()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(getAppForAdminReview(row.id)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(createClient).not.toHaveBeenCalled();
  });
  it("recovers an out-of-range page while retaining the status", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "PGRST103", message: "Out of range" }), { status: 416 }));
    response([{ ...row, status: "rejected" }], 1);
    expect(await listAppsForAdminReview({ status: "rejected", page: 999 })).toMatchObject({ page: 1, totalCount: 1 });
    const url = new URL(String(fetchMock.mock.calls[1]![0]));
    expect(url.searchParams.get("status")).toBe("eq.rejected");
    expect(url.searchParams.get("offset")).toBe("0");
  });
  it("keeps an empty queue honest", async () => {
    response([], 0);
    expect(await listAppsForAdminReview()).toMatchObject({ items: [], totalCount: 0, totalPages: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("propagates data failures rather than treating them as an empty queue", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "57014", message: "timeout" }), { status: 400 }));
    await expect(listAppsForAdminReview()).rejects.toThrow("Could not load review queue (57014)");
  });
  it("rejects a malformed detail ID before database reads", async () => {
    expect(await getAppForAdminReview("../other")).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });
});
