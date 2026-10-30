import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { as, asUser, createAuthUser, createTestDb, type TestDb } from "./harness";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/modules/accounts/viewer", () => ({ requireViewer: vi.fn() }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => true, runInAuthenticatedPgliteSandbox: vi.fn() }));
import { requireViewer } from "@/modules/accounts/viewer";
import { runInAuthenticatedPgliteSandbox } from "@/modules/catalog/local-pglite-sandbox";
import { countCompanyCreators, getCompanyAppId, listCompanyCreators } from "@/modules/company-app/creator-queries";

describe("F08 company creators on PGlite with real RLS", () => {
  let db: TestDb;
  let owner: string;
  let org: string;
  let app: string;
  beforeAll(async () => {
    db = await createTestDb();
    owner = await createAuthUser(db, { email: "f08-owner@example.test" });
    org = await asUser(db, owner, async (tx) => (await tx.query<{ id: string }>("select public.create_organization('F08 Company') as id")).rows[0]!.id, { commit: true });
    app = await asUser(db, owner, async (tx) => (await tx.query<{ id: string }>("select public.create_app($1, 'F08 App') as id", [org])).rows[0]!.id, { commit: true });
    const versions = await as(db, "service_role", null, async (tx) => {
      return (await tx.query<{ id: string; version_number: number }>(
        `insert into public.app_terms_versions(app_id, version_number, terms_text, min_commission_bps, max_commission_bps)
         values ($1, 1, 'Original recurring commission terms', 2000, 2000), ($1, 7, 'Updated recurring commission terms', 2000, 2000)
         returning id, version_number`, [app],
      )).rows;
    }, { commit: true });
    for (let index = 0; index < 25; index++) {
      const id = await createAuthUser(db, { email: `f08-creator-${index}@example.test`, displayName: `Creator ${index}` });
      await db.transaction(async (tx) => {
        await tx.query("insert into public.creator_profiles(user_id) values ($1)", [id]);
        await tx.query(`insert into public.creator_social_links(creator_id, platform, url)
          values ($1, 'youtube', $2), ($1, 'instagram', $3)`, [id, `https://youtube.com/@f08-${index}`, `https://instagram.com/f08-${index}`]);
        await tx.query(`insert into public.creator_program_memberships(app_id, creator_id, accepted_terms_version_id, referral_code, joined_at)
          values ($1, $2, $3, $4, '2026-01-01T00:00:00Z')`, [app, id, versions[index % 2]!.id, `F08X-C${String(index).padStart(4, "0")}`]);
      });
    }
    vi.mocked(requireViewer).mockResolvedValue({ userId: owner, isAdmin: false, organizations: [{ id: org }] } as never);
    vi.mocked(runInAuthenticatedPgliteSandbox).mockImplementation((userId, work) => as(db, "authenticated", userId, work));
  });
  afterAll(async () => { await db?.close(); });
  it("returns an exact count, bounded pages and all social links", async () => {
    expect(await getCompanyAppId(org)).toBe(app);
    expect(await countCompanyCreators(app)).toBe(25);
    const first = await listCompanyCreators(app), second = await listCompanyCreators(app, 2);
    expect(first).toMatchObject({ totalCount: 25, page: 1, totalPages: 2, pageSize: 20 });
    expect(first.items).toHaveLength(20); expect(second.items).toHaveLength(5);
    const all = [...first.items, ...second.items];
    expect(new Set(all.map((row) => row.creatorId)).size).toBe(25);
    expect(all.reduce((count, row) => count + row.socialLinks.length, 0)).toBe(50);
    expect(new Set(all.map((row) => row.acceptedTermsVersionNumber))).toEqual(new Set([1, 7]));
    expect(first.items.map((row) => row.membershipId)).toEqual(first.items.map((row) => row.membershipId).sort());
  });
  it("recovers a stale page while keeping the correct count", async () => {
    expect(await listCompanyCreators(app, 999)).toEqual(await listCompanyCreators(app));
  });
  it("denies another viewer access before reading memberships", async () => {
    const outsider = await createAuthUser(db, { email: "f08-outsider@example.test" });
    vi.mocked(requireViewer).mockResolvedValue({ userId: outsider, isAdmin: false, organizations: [] } as never);
    await expect(countCompanyCreators(app)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(listCompanyCreators(app)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });
});
