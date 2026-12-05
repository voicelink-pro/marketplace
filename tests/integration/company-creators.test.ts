import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createClient as createSupabaseClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";

const boundary = vi.hoisted(() => ({ client: null as unknown, requests: [] as { url: string; method: string }[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => boundary.client }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => false }));
import { countCompanyCreators, getCompanyAppId, listCompanyCreators } from "@/modules/company-app/creator-queries";

type Client = SupabaseClient<Database>;
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const base = process.env.E9_HTTP_BASE_URL;
const service = createSupabaseClient<Database>(url, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
const suffix = randomUUID().slice(0, 8);
const password = `Test-${randomUUID()}-1`;

describe("F08 creator count and pages beyond the real Data API cap", () => {
  const creatorIds: string[] = [];
  const owners: string[] = [];
  const organizations: string[] = [];
  const members: { id: string; creator_id: string; app_id: string; accepted_terms_version_id: string; referral_code: string; joined_at: string }[] = [];
  let owner: Client;
  let other: Client;
  let creator: Client;
  let ownerCookie: string;
  let otherCookie: string;
  let orgId: string;
  let appId: string;
  let otherApp: string;
  let version1: string;
  let version7: string;
  let creatorEmail: string;

  function signedClient() {
    let stored: { name: string; value: string }[] = [];
    const client = createServerClient<Database>(url, key, {
      cookies: { getAll: () => stored, setAll: (list) => { for (const cookie of list) stored = [...stored.filter((item) => item.name !== cookie.name), cookie]; } },
      global: { fetch: async (input, init) => {
        boundary.requests.push({ url: String(input), method: init?.method ?? "GET" });
        return fetch(input, init);
      } },
    });
    return { client, cookie: () => stored.map((item) => `${item.name}=${item.value}`).join("; ") };
  }
  function value<T>({ data, error }: { data: T; error: unknown }): NonNullable<T> {
    if (error) throw error;
    return data!;
  }
  async function newUser(index: number, isOwner = false) {
    const email = `f08-${suffix}-${isOwner ? "owner" : "creator"}-${index}@example.test`;
    const created = await service.auth.admin.createUser({
      email, email_confirm: true, ...((isOwner || index === 0) ? { password } : {}),
      user_metadata: { display_name: `F08 Creator ${index} ${suffix}` },
    });
    if (created.error) throw created.error;
    (isOwner ? owners : creatorIds).push(created.data.user.id);
    return { id: created.data.user.id, email };
  }
  beforeAll(async () => {
    if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("F08 bulk fixtures require local Supabase");
    const status = JSON.parse(execFileSync("pnpm", ["exec", "supabase", "status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    if (new URL(status.API_URL).port !== new URL(url).port) throw new Error("F08 requires this project's local Supabase");
    for (let index = 0; index < 2; index++) {
      const user = await newUser(index, true);
      const signed = signedClient();
      const login = await signed.client.auth.signInWithPassword({ email: user.email, password });
      if (login.error) throw login.error;
      const org = value(await signed.client.rpc("create_organization", { p_name: `F08 ${suffix} Company ${index}` }));
      organizations.push(org);
      const app = value(await signed.client.rpc("create_app", { p_organization_id: org, p_name: `F08 ${suffix} App ${index}` }));
      if (index === 0) { owner = signed.client; ownerCookie = signed.cookie(); orgId = org; appId = app; }
      else { other = signed.client; otherCookie = signed.cookie(); otherApp = app; }
    }
    const versions = value(await service.from("app_terms_versions").insert([1, 7].map((version_number) => ({
      app_id: appId, version_number, terms_text: `F08 immutable version ${version_number} recurring program terms`,
      min_commission_bps: 2000, max_commission_bps: 2000,
    }))).select("id,version_number"));
    version1 = versions.find((version) => version.version_number === 1)!.id;
    version7 = versions.find((version) => version.version_number === 7)!.id;
    for (let offset = 0; offset < 1003; offset += 10) {
      const created = await Promise.allSettled(Array.from({ length: Math.min(10, 1003 - offset) }, async (_, position) => {
        const index = offset + position;
        const user = await newUser(index);
        if (index === 0) creatorEmail = user.email;
        return { ...user, index };
      }));
      const failure = created.find((item) => item.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      const batch = created.map((item) => (item as PromiseFulfilledResult<{ id: string; index: number }>).value);
      const rows = batch.map((user) => ({
        id: randomUUID(), creator_id: user.id, app_id: appId,
        accepted_terms_version_id: user.index % 2 ? version1 : version7,
        referral_code: `F08${suffix.toUpperCase()}-${user.index.toString(36).toUpperCase().padStart(4, "0")}`,
        joined_at: new Date(Date.UTC(2001, 0, 1) + (user.index < 40 ? 2_000_000 : (1003 - user.index) * 1000)).toISOString(),
      }));
      members.push(...rows);
    }
    // Fixture-only privileged setup. Production grants intentionally do not
    // allow service_role to create creator profiles/social links/memberships.
    const json = "'" + JSON.stringify(members).replaceAll("'", "''") + "'";
    execFileSync("docker", ["exec", "-i", "supabase_db_marketplace-roch", "psql", "-U", "postgres", "-d", "postgres", "-At", "-v", "ON_ERROR_STOP=1"], {
      input: `begin;
        create temporary table f08_members on commit drop as
          select * from jsonb_to_recordset(${json}::jsonb) as m(id uuid, creator_id uuid, app_id uuid, accepted_terms_version_id uuid, referral_code text, joined_at timestamptz);
        insert into public.creator_profiles(user_id) select creator_id from f08_members;
        insert into public.creator_social_links(creator_id, platform, url)
          select creator_id, 'youtube'::public.social_platform, 'https://youtube.com/@f08-' || creator_id::text from f08_members
          union all select creator_id, 'instagram'::public.social_platform, 'https://instagram.com/f08-' || creator_id::text from f08_members;
        insert into public.creator_program_memberships(id, creator_id, app_id, accepted_terms_version_id, referral_code, joined_at)
          select id, creator_id, app_id, accepted_terms_version_id, referral_code, joined_at from f08_members;
        commit;`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    });
    members.sort((a, b) => b.joined_at.localeCompare(a.joined_at) || a.id.localeCompare(b.id));
    const signed = signedClient();
    const login = await signed.client.auth.signInWithPassword({ email: creatorEmail, password });
    if (login.error) throw login.error;
    creator = signed.client;
    boundary.client = owner;
  }, 120_000);

  afterAll(async () => {
    // Delete only this suite's disposable creators, then companies and owners.
    for (let offset = 0; offset < creatorIds.length; offset += 10) {
      const removed = await Promise.allSettled(creatorIds.slice(offset, offset + 10).map(async (id) => {
        const removed = await service.auth.admin.deleteUser(id); if (removed.error) throw removed.error;
      }));
      const failure = removed.find((item) => item.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
    for (const id of organizations) value(await service.from("organizations").delete().eq("id", id));
    for (const id of owners) { const removed = await service.auth.admin.deleteUser(id); if (removed.error) throw removed.error; }
  }, 120_000);

  it("reproduces the old truncation and returns the exact KPI with HEAD", async () => {
    boundary.client = owner;
    expect(value(await owner.from("creator_program_memberships").select("id").eq("app_id", appId))).toHaveLength(1000);
    expect(value(await owner.from("creator_social_links").select("id"))).toHaveLength(1000);
    boundary.requests.length = 0;
    expect(await countCompanyCreators(appId)).toBe(1003);
    const memberships = boundary.requests.filter((request) => new URL(request.url).pathname.endsWith("/creator_program_memberships"));
    expect(memberships).toHaveLength(1); expect(memberships[0]!.method).toBe("HEAD");
    // Viewer authorization counts the viewer's own social links with HEAD.
    // The KPI must not load program creators' social rows or any terms.
    expect(boundary.requests.some((request) => request.method !== "HEAD" && /\/rest\/v1\/(creator_social_links|app_terms_versions)\?/.test(request.url))).toBe(false);
    expect(boundary.requests.some((request) => new URL(request.url).searchParams.get("id")?.startsWith("in.("))).toBe(false);
  });

  it("returns stable pages and complete social links only for the current creators", async () => {
    boundary.client = owner; boundary.requests.length = 0;
    expect(await getCompanyAppId(orgId)).toBe(appId);
    const page = await listCompanyCreators(appId);
    expect(page).toMatchObject({ totalCount: 1003, page: 1, pageSize: 20, totalPages: 51 });
    expect(page.items.map((row) => row.membershipId)).toEqual(members.slice(0, 20).map((row) => row.id));
    for (const row of page.items) {
      expect(row.socialLinks).toHaveLength(2);
      expect(row.displayName).toContain(suffix);
      const member = members.find((member) => member.id === row.membershipId)!;
      expect(row.acceptedTermsVersionNumber).toBe(member.accepted_terms_version_id === version7 ? 7 : 1);
    }
    const links = boundary.requests.filter((request) => request.method !== "HEAD").map((request) => new URL(request.url)).filter((request) => request.pathname.endsWith("/creator_social_links"));
    expect(links).toHaveLength(1);
    expect(links[0]!.searchParams.get("creator_id")!.slice(4, -1).split(",").sort()).toEqual(page.items.map((row) => row.creatorId).sort());
  });

  it("traverses all 1003 memberships and all 2006 social links without omissions or duplicates", async () => {
    boundary.client = owner;
    const seen: string[] = [];
    let links = 0;
    for (let page = 1; page <= 51; page++) {
      const result = await listCompanyCreators(appId, page);
      expect(result.totalCount).toBe(1003);
      seen.push(...result.items.map((row) => row.membershipId));
      links += result.items.reduce((count, row) => count + row.socialLinks.length, 0);
    }
    expect(seen).toEqual(members.map((row) => row.id));
    expect(new Set(seen).size).toBe(1003); expect(links).toBe(2006);
    const first = await listCompanyCreators(appId);
    expect(await listCompanyCreators(appId, 999)).toEqual(first);
  });

  it("keeps another company and a joined creator out of company-only reads", async () => {
    boundary.client = other;
    expect(await countCompanyCreators(otherApp)).toBe(0);
    expect(await listCompanyCreators(otherApp)).toMatchObject({ items: [], totalCount: 0 });
    boundary.requests.length = 0;
    await expect(countCompanyCreators(appId)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(listCompanyCreators(appId)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(boundary.requests.some((request) => new URL(request.url).pathname.endsWith("/creator_program_memberships"))).toBe(false);
    expect(value(await other.from("creator_program_memberships").select("id").eq("app_id", appId))).toEqual([]);
    boundary.client = creator;
    await expect(countCompanyCreators(appId)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    boundary.client = createSupabaseClient<Database>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    await expect(countCompanyCreators(appId)).rejects.toThrow("NEXT_REDIRECT");
    boundary.client = owner;
  });

  it.skipIf(!base)("renders exact overview KPI, pages, current rows and a stale-page redirect", async () => {
    const contains = (html: string, text: string) => expect(html.includes(text), `Expected rendered content: ${text}`).toBe(true);
    const overview = await fetch(`${base}/company`, { headers: { cookie: ownerCookie } });
    expect(overview.status).toBe(200);
    const overviewHtml = await overview.text();
    // The response contains the overview skeleton as well as the real metric.
    // Its Suspense result can be emitted in a separate completed HTML segment.
    const metrics = [...overviewHtml.matchAll(/<dt[^>]*>(?:<a\b[^>]*>)?Creators joined(?:<\/a>)?<\/dt>[\s\S]*?<\/dd>/g)].map((match) => match[0]);
    const metricValues = metrics.flatMap((metric) => {
      const values = [metric];
      for (const match of metric.matchAll(/<template id="([^"]+)"/g)) {
        const completedId = match[1]!.replace("B:", "S:");
        const marker = `id="${completedId}"`;
        const index = overviewHtml.indexOf(marker);
        if (index >= 0) {
          const segment = overviewHtml.slice(index + marker.length);
          values.push(segment.slice(segment.indexOf(">") + 1, segment.indexOf("</div>")));
        }
      }
      return values;
    });
    expect(metricValues.some((value) => value.includes("1003")), "Completed Creators joined KPI must show 1003").toBe(true);
    const last = await fetch(`${base}/company/creators?page=51`, { headers: { cookie: ownerCookie } });
    expect(last.status).toBe(200);
    const lastHtml = await last.text();
    contains(lastHtml.replace(/<!--[\s\S]*?-->/g, ""), "1001–1003 of 1003 creators");
    for (const member of members.slice(1000)) contains(lastHtml, member.referral_code);
    expect(lastHtml.includes(members[0]!.referral_code)).toBe(false);
    contains(lastHtml, 'aria-label="Creators pagination"');
    const stale = await fetch(`${base}/company/creators?page=999`, { headers: { cookie: ownerCookie }, redirect: "manual" });
    const staleHtml = await stale.text();
    const meta = staleHtml.match(/<meta\b[^>]*http-equiv="refresh"[^>]*content="[^"]*?url=([^"]*)"/i)?.[1];
    const target = stale.headers.get("location") ?? meta;
    expect(target).toBe("/company/creators");
    expect(staleHtml.includes("No creators have joined yet")).toBe(false);
    const otherResponse = await fetch(`${base}/company/creators`, { headers: { cookie: otherCookie } });
    const otherHtml = await otherResponse.text();
    contains(otherHtml, "No creators have joined yet");
    expect(otherHtml.includes(members[0]!.referral_code)).toBe(false);
  });
});
