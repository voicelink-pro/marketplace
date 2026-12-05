import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { as, createAuthUser, createTestDb, type TestDb } from "./harness";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/modules/accounts/viewer", () => ({ requireViewer: vi.fn() }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({
  isLocalPgliteSandboxEnabled: () => true, getSandboxSessionUserId: vi.fn(), runInAuthenticatedPgliteSandbox: vi.fn(),
}));
import { requireViewer } from "@/modules/accounts/viewer";
import { getSandboxSessionUserId, runInAuthenticatedPgliteSandbox } from "@/modules/catalog/local-pglite-sandbox";
import { getAppForAdminReview, listAppsForAdminReview } from "@/modules/company-app/queries";

describe("F07 queue and selected detail on PGlite with real RLS", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await db.exec(readFileSync(fileURLToPath(new URL("../../supabase/seed.sql", import.meta.url)), "utf8"));
    const id = await createAuthUser(db, { email: "f07-admin@example.test", displayName: "F07 Admin" });
    await as(db, "service_role", null, async (tx) => {
      await tx.query("insert into public.platform_admins(user_id, granted_by) values ($1, 'test')", [id]);
    }, { commit: true });
    vi.mocked(requireViewer).mockResolvedValue({ userId: id, isAdmin: true } as never);
    vi.mocked(getSandboxSessionUserId).mockResolvedValue(id);
    vi.mocked(runInAuthenticatedPgliteSandbox).mockImplementation((userId, work) => as(db, "authenticated", userId, work));
  });
  afterAll(async () => { await db?.close(); });

  it("loads submitted summaries separately from published and draft listings", async () => {
    const submitted = await listAppsForAdminReview();
    expect(submitted.items.map((app) => app.slug)).toEqual(["pending-review-app"]);
    expect(submitted).toMatchObject({ totalCount: 1, page: 1, totalPages: 1 });
    expect(submitted.items[0]!.submittedAt).toMatch(/^\d{4}-/);
    const published = await listAppsForAdminReview({ status: "published", page: 1 });
    expect(published.totalCount).toBe(10);
    expect(published.items.every((app) => app.status === "published")).toBe(true);
    expect((await listAppsForAdminReview({ status: "draft", page: 1 })).items.map((app) => app.slug)).toEqual(["stealth-draft-app"]);
  });

  it("recovers stale and empty pages with the correct count", async () => {
    expect(await listAppsForAdminReview({ status: "published", page: 999 })).toEqual(
      await listAppsForAdminReview({ status: "published", page: 1 }),
    );
    expect(await listAppsForAdminReview({ status: "rejected", page: 999 })).toMatchObject({ items: [], totalCount: 0, page: 1 });
  });

  it("loads only the selected app's detail and returns null for unknown IDs", async () => {
    const queue = await listAppsForAdminReview();
    const app = await getAppForAdminReview(queue.items[0]!.id);
    expect(app).toMatchObject({ id: queue.items[0]!.id, slug: "pending-review-app", status: "submitted" });
    expect(app!.plans.length).toBeGreaterThan(0);
    expect(await getAppForAdminReview("11111111-1111-4111-8111-111111111111")).toBeNull();
  });
});
