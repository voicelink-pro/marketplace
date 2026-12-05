import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/modules/accounts/viewer", () => ({ requireViewer: vi.fn() }));
vi.mock("@/modules/catalog/local-pglite-sandbox", () => ({ isLocalPgliteSandboxEnabled: () => false }));
import { createClient } from "@/lib/supabase/server";
import { requireViewer } from "@/modules/accounts/viewer";
import { countCompanyCreators, getCompanyAppId, listCompanyCreators } from "./creator-queries";
import { buildCompanyCreatorsHref, parseCompanyCreatorsPage } from "./creators-pagination";

const appId = "11111111-1111-4111-8111-111111111111";
const orgId = "22222222-2222-4222-8222-222222222222";
const versionId = "33333333-3333-4333-8333-333333333333";
const members = Array.from({ length: 20 }, (_, index) => ({
  id: `membership-${index}`, creator_id: `creator-${index}`, accepted_terms_version_id: versionId,
  referral_code: `APP-CODE${index}`, joined_at: "2026-10-28T00:00:00Z",
}));

describe("F08 company creator reads", () => {
  const fetchMock = vi.fn();
  const responses = new Map<string, { data: unknown; count?: number; status?: number }[]>();
  function queue(table: string, data: unknown, count?: number, status?: number) {
    responses.set(table, [...(responses.get(table) ?? []), { data, count, status }]);
  }
  function details() {
    queue("profiles", members.map((member) => ({ id: member.creator_id, display_name: member.creator_id })));
    queue("app_terms_versions", [{ id: versionId, version_number: 7 }]);
    queue("creator_social_links", members.map((member) => ({ id: `link-${member.id}`, creator_id: member.creator_id, platform: "youtube", url: "https://youtube.com/@test" })), 20);
  }
  beforeEach(() => {
    vi.resetAllMocks(); responses.clear();
    vi.mocked(requireViewer).mockResolvedValue({ userId: appId, isAdmin: false, organizations: [{ id: orgId }] } as never);
    fetchMock.mockImplementation((input, init) => {
      const table = new URL(String(input)).pathname.split("/").at(-1)!;
      const response = responses.get(table)?.shift();
      if (!response) throw new Error(`Unexpected test read: ${table}`);
      return Promise.resolve(new Response(init?.method === "HEAD" ? null : JSON.stringify(response.data), {
        status: response.status ?? 200,
        headers: { "content-type": "application/json", ...(response.count !== undefined ? { "content-range": `0-0/${response.count}` } : {}) },
      }));
    });
    vi.mocked(createClient).mockResolvedValue(createSupabaseClient<Database>("http://localhost:54321", "test-key", {
      accessToken: async () => null, auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetchMock },
    }) as never);
    queue("apps", [{ organization_id: orgId }]);
  });
  it("counts above 1000 using HEAD without loading creator details", async () => {
    queue("creator_program_memberships", null, 1003);
    expect(await countCompanyCreators(appId)).toBe(1003);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [input, init] = fetchMock.mock.calls[1]!;
    expect(init.method).toBe("HEAD");
    expect(new URL(String(input)).searchParams.get("app_id")).toBe(`eq.${appId}`);
  });
  it("loads a bounded page with details only for its creators and accepted versions", async () => {
    queue("creator_program_memberships", members, 1003); details();
    const page = await listCompanyCreators(appId, 2);
    expect(page).toMatchObject({ totalCount: 1003, page: 2, pageSize: 20, totalPages: 51 });
    expect(page.items).toHaveLength(20);
    expect(page.items[0]).toMatchObject({ acceptedTermsVersionNumber: 7, socialLinks: [{ platform: "youtube" }] });
    const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
    const membership = urls.find((url) => url.pathname.endsWith("/creator_program_memberships"))!;
    expect(membership.searchParams.get("order")).toBe("joined_at.desc,id.asc");
    expect(membership.searchParams.get("offset")).toBe("20");
    expect(membership.searchParams.get("limit")).toBe("20");
    expect(urls.find((url) => url.pathname.endsWith("/app_terms_versions"))!.searchParams.get("id")).toBe(`in.(${versionId})`);
    expect(urls.find((url) => url.pathname.endsWith("/creator_social_links"))!.searchParams.get("creator_id")).toBe(`in.(${members.map((member) => member.creator_id).join(",")})`);
  });
  it("keeps empty results empty without querying profiles or links", async () => {
    queue("creator_program_memberships", [], 0);
    expect(await listCompanyCreators(appId)).toMatchObject({ items: [], totalCount: 0, page: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("recovers stale pages without confusing them with a program without members", async () => {
    queue("creator_program_memberships", { code: "PGRST103" }, undefined, 416);
    queue("creator_program_memberships", members, 1003); details();
    expect(await listCompanyCreators(appId, 999)).toMatchObject({ totalCount: 1003, page: 1 });
  });
  it("fails closed when a count is unavailable instead of inventing zero", async () => {
    queue("creator_program_memberships", null);
    await expect(countCompanyCreators(appId)).rejects.toThrow("Could not count creators");
  });
  it("propagates membership errors instead of returning an empty page", async () => {
    queue("creator_program_memberships", { code: "57014" }, undefined, 400);
    await expect(listCompanyCreators(appId)).rejects.toThrow("Could not load creators (57014)");
  });
  it("does not invent terms v1 if an accepted historical version is missing", async () => {
    queue("creator_program_memberships", members.slice(0, 1), 1);
    queue("profiles", [{ id: members[0]!.creator_id, display_name: "Test" }]);
    queue("app_terms_versions", []); queue("creator_social_links", [], 0);
    await expect(listCompanyCreators(appId)).rejects.toThrow("Could not load complete creator details");
  });
  it("continues social reads past a lower server cap without losing links", async () => {
    queue("creator_program_memberships", members.slice(0, 1), 1);
    queue("profiles", [{ id: members[0]!.creator_id, display_name: "Test" }]);
    queue("app_terms_versions", [{ id: versionId, version_number: 7 }]);
    for (let index = 0; index < 2; index++) queue("creator_social_links", [{ id: `link-${index}`, creator_id: members[0]!.creator_id, platform: "youtube", url: "https://youtube.com/@test" }], 2);
    expect((await listCompanyCreators(appId)).items[0]!.socialLinks).toHaveLength(2);
    const reads = fetchMock.mock.calls.map(([input]) => new URL(String(input))).filter((url) => url.pathname.endsWith("/creator_social_links"));
    expect(reads[1]!.searchParams.get("offset")).toBe("1");
  });
  it("denies another company's app even if an inconsistent client response exposes its ID", async () => {
    responses.set("apps", [{ data: [{ organization_id: versionId }] }]);
    await expect(countCompanyCreators(appId)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(listCompanyCreators("invalid")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("looks up only the app ID for the list instead of loading the full workspace", async () => {
    responses.set("apps", [{ data: [{ id: appId }] }]);
    expect(await getCompanyAppId(orgId)).toBe(appId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get("select")).toBe("id");
  });
});

describe("creator pagination URLs", () => {
  it.each([undefined, "0", "-1", "1.2", "NaN", "10001"])("normalizes invalid page %s", (value) => {
    expect(parseCompanyCreatorsPage(value)).toBe(1);
  });
  it("preserves valid pages and builds local links", () => {
    expect(parseCompanyCreatorsPage(["51", "1"])).toBe(51);
    expect(buildCompanyCreatorsHref(1)).toBe("/company/creators");
    expect(buildCompanyCreatorsHref(51)).toBe("/company/creators?page=51");
  });
});
