import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
import { ADMIN_REVIEW_PAGE_SIZE } from "@/modules/company-app/admin-review";

const boundary = vi.hoisted(() => ({ client: null as unknown, urls: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => boundary.client }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => false }));
import { getAppForAdminReview, getCompanyWorkspaceApp, listAppsForAdminReview } from "@/modules/company-app/queries";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const base = process.env.E9_HTTP_BASE_URL;
type Client = SupabaseClient<Database>;
const service = createSupabaseClient<Database>(url, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
const suffix = randomUUID().slice(0, 8);
const fixtures = Array.from({ length: 1003 }, (_, index) => ({
  id: randomUUID(), organization_id: randomUUID(), name: `F07 ${suffix} App ${index}`, slug: `f07-${suffix}-${index}`,
  status: "submitted" as const,
  submitted_at: new Date(Date.UTC(2000, 0, 1) + (index < 40 ? 0 : index * 1000)).toISOString(),
})).sort((a, b) => a.submitted_at.localeCompare(b.submitted_at) || a.id.localeCompare(b.id));

describe("F07 admin queue beyond the real Data API row cap", () => {
  const users: string[] = [];
  const createdOrganizations: string[] = [];
  let admin: Client;
  let owner: Client;
  let adminCookie = "";
  let ownerCookie = "";
  let selectedId: string;

  async function user(fakeAdmin = false) {
    const email = `f07-${randomUUID()}@example.test`, password = `Test-${randomUUID()}-1`;
    const created = await service.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { role: fakeAdmin ? "admin" : "user", isAdmin: fakeAdmin } });
    if (created.error) throw created.error;
    users.push(created.data.user.id);
    let stored: { name: string; value: string }[] = [];
    const client = createServerClient<Database>(url, key, {
      cookies: { getAll: () => stored, setAll: (list) => { for (const cookie of list) stored = [...stored.filter((item) => item.name !== cookie.name), cookie]; } },
      global: { fetch: async (input, init) => { boundary.urls.push(String(input)); return fetch(input, init); } },
    });
    const signed = await client.auth.signInWithPassword({ email, password });
    if (signed.error) throw signed.error;
    return { client, id: created.data.user.id, cookie: stored.map((item) => `${item.name}=${item.value}`).join("; ") };
  }

  beforeAll(async () => {
    if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("F07 bulk fixtures require local Supabase");
    const a = await user(), b = await user(true);
    admin = a.client; adminCookie = a.cookie; owner = b.client; ownerCookie = b.cookie;
    const grant = await service.from("platform_admins").insert({ user_id: a.id, granted_by: "F07 integration test" });
    if (grant.error) throw grant.error;
    for (let offset = 0; offset < fixtures.length; offset += 200) {
      const batch = fixtures.slice(offset, offset + 200);
      const orgs = await service.from("organizations").insert(batch.map((app) => ({ id: app.organization_id, name: `F07 ${suffix} ${app.slug}` })));
      if (orgs.error) throw orgs.error;
      createdOrganizations.push(...batch.map((app) => app.organization_id));
      const apps = await service.from("apps").insert(batch);
      if (apps.error) throw apps.error;
    }
    const member = await service.from("organization_members").insert({ organization_id: fixtures[0]!.organization_id, user_id: b.id, role: "owner" });
    if (member.error) throw member.error;
    const plan = await service.from("app_plans").insert({
      app_id: fixtures[0]!.id, name: "F07 Selected Plan", external_plan_key: `f07-private-key-${suffix}`,
      billing_interval: "month", price_minor: 3900, currency: "EUR", commission_bps: 2000,
    });
    if (plan.error) throw plan.error;
    // Editing plans intentionally invalidates a submitted revision. Restore
    // this synthetic queue fixture's status after preparing its detail data.
    const resubmitted = await service.from("apps").update({ status: "submitted", submitted_at: fixtures[0]!.submitted_at }).eq("id", fixtures[0]!.id);
    if (resubmitted.error) throw resubmitted.error;
    selectedId = fixtures[0]!.id;
    boundary.client = admin;
  });

  afterAll(async () => {
    for (let offset = 0; offset < createdOrganizations.length; offset += 100) {
      const removed = await service.from("organizations").delete().in("id", createdOrganizations.slice(offset, offset + 100));
      if (removed.error) throw removed.error;
    }
    for (const id of users) {
      const grant = await service.from("platform_admins").delete().eq("user_id", id);
      if (grant.error) throw grant.error;
      const removed = await service.auth.admin.deleteUser(id);
      if (removed.error) throw removed.error;
    }
  });

  it("loads only 20 summaries in one app request, with an exact count above 1000", async () => {
    boundary.client = admin; boundary.urls.length = 0;
    const page = await listAppsForAdminReview();
    expect(page.totalCount).toBeGreaterThanOrEqual(1003);
    expect(page.items).toHaveLength(ADMIN_REVIEW_PAGE_SIZE);
    expect(page.items.map((app) => app.id)).toEqual(fixtures.slice(0, 20).map((app) => app.id));
    const appReads = boundary.urls.map((value) => new URL(value)).filter((value) => value.pathname === "/rest/v1/apps");
    expect(appReads).toHaveLength(1);
    expect(appReads[0]!.searchParams.get("limit")).toBe("20");
    expect(boundary.urls.some((value) => /\/rest\/v1\/(app_plans|app_terms_versions|app_review_events|app_releases)\?/.test(value))).toBe(false);
  });

  it("traverses all pages with no omissions or duplicates, including results beyond row 1000", async () => {
    boundary.client = admin;
    const first = await listAppsForAdminReview();
    const seen = [...first.items];
    for (let page = 2; page <= first.totalPages; page++) {
      const next = await listAppsForAdminReview({ status: "submitted", page });
      expect(next.totalCount).toBe(first.totalCount);
      seen.push(...next.items);
    }
    expect(seen).toHaveLength(first.totalCount);
    expect(new Set(seen.map((app) => app.id)).size).toBe(seen.length);
    expect(seen.filter((app) => app.slug.startsWith(`f07-${suffix}-`)).map((app) => app.id)).toEqual(fixtures.map((app) => app.id));
  });

  it("filters other statuses in the database and recovers a stale page", async () => {
    boundary.client = admin;
    const first = await listAppsForAdminReview({ status: "draft", page: 1 });
    expect(first.items.every((app) => app.status === "draft")).toBe(true);
    expect(await listAppsForAdminReview({ status: "draft", page: 9999 })).toEqual(first);
  });

  it("loads plans and review metadata only for the selected app", async () => {
    boundary.client = admin; boundary.urls.length = 0;
    const app = await getAppForAdminReview(selectedId);
    expect(app).toMatchObject({ id: selectedId, status: "submitted" });
    expect(app!.reviewRevision).toBeGreaterThanOrEqual(1);
    expect(app!.plans).toHaveLength(1);
    expect(app!.plans[0]).toMatchObject({ externalPlanKey: `f07-private-key-${suffix}`, priceMinor: 3900n });
    const details = boundary.urls.map((value) => new URL(value)).filter((value) => /\/rest\/v1\/(apps|app_plans|app_terms_versions|app_review_events|app_releases)$/.test(value.pathname));
    expect(details).toHaveLength(6);
    for (const request of details.filter((value) => value.pathname !== "/rest/v1/apps")) expect(request.searchParams.get("app_id")).toBe(`eq.${selectedId}`);
    expect(await getAppForAdminReview(randomUUID())).toBeNull();
    boundary.client = owner;
    expect((await getCompanyWorkspaceApp(fixtures[0]!.organization_id, "Owner's company"))?.id).toBe(selectedId);
  });

  it("denies an owner with forged admin metadata before reading any app data", async () => {
    boundary.client = owner; boundary.urls.length = 0;
    await expect(listAppsForAdminReview()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(getAppForAdminReview(selectedId)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(boundary.urls.some((value) => new URL(value).pathname === "/rest/v1/apps")).toBe(false);
    const direct = await owner.from("apps").select("id");
    expect(direct.error).toBeNull();
    expect(direct.data?.map((app) => app.id)).toEqual([selectedId]);
    boundary.client = createSupabaseClient<Database>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    await expect(listAppsForAdminReview()).rejects.toThrow("NEXT_REDIRECT");
    boundary.client = admin;
  });

  it.skipIf(!base)("renders summaries, opens a detail, submits a real review and protects both routes", async () => {
    const contains = (html: string, text: string) => expect(html.includes(text), `Expected rendered content: ${text}`).toBe(true);
    const response = await fetch(`${base}/admin`, { headers: { cookie: adminCookie } });
    expect(response.status).toBe(200);
    const html = await response.text();
    contains(html, `href="/admin/apps/${selectedId}"`);
    contains(html.replace(/<!--[\s\S]*?-->/g, ""), "1–20 of");
    expect(html.includes(`f07-private-key-${suffix}`)).toBe(false);
    const detailUrl = `${base}/admin/apps/${selectedId}?status=rejected&page=3`;
    const detail = await fetch(detailUrl, { headers: { cookie: adminCookie } });
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    contains(detailHtml, `f07-private-key-${suffix}`);
    contains(detailHtml, 'href="/admin?status=rejected&amp;page=3"');
    const forms = detailHtml.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) ?? [];
    const form = forms.find((value) => /name="decision"[^>]*value="reject"/.test(value));
    expect(form).toBeDefined();
    const decode = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
    const body = new FormData();
    for (const input of form!.match(/<input\b[^>]*>/g) ?? []) {
      const name = input.match(/name="([^"]+)"/)?.[1], value = input.match(/value="([^"]*)"/)?.[1];
      if (name) body.set(decode(name), decode(value ?? ""));
    }
    expect([...body.keys()].some((name) => name.startsWith("$ACTION_"))).toBe(true);
    body.set("reason", "Please complete the listing before resubmitting.");
    const reviewed = await fetch(detailUrl, { method: "POST", headers: { cookie: adminCookie, origin: base! }, body });
    expect(reviewed.status).toBe(200);
    const saved = await service.from("apps").select("status,rejection_reason").eq("id", selectedId).single();
    expect(saved.data).toMatchObject({ status: "rejected", rejection_reason: "Please complete the listing before resubmitting." });
    const replay = await fetch(detailUrl, { method: "POST", headers: { cookie: adminCookie, origin: base! }, body });
    contains(await replay.text(), "This submission changed or was already reviewed");
    for (const path of ["/admin", `/admin/apps/${selectedId}`]) {
      const denied = await fetch(base + path, { headers: { cookie: ownerCookie }, redirect: "manual" });
      const deniedHtml = await denied.text();
      expect(deniedHtml.includes(`f07-private-key-${suffix}`)).toBe(false);
      expect(deniedHtml.includes(fixtures[0]!.name)).toBe(false);
    }
    const missing = await fetch(`${base}/admin/apps/${randomUUID()}`, { headers: { cookie: adminCookie } });
    expect(missing.status === 404 || (await missing.text()).includes("NEXT_HTTP_ERROR_FALLBACK;404")).toBe(true);
  });
});
