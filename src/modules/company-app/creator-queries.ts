import "server-only";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { uuidSchema } from "@/modules/accounts/schemas";
import type { SocialPlatform } from "@/modules/accounts/social";
import { requireViewer } from "@/modules/accounts/viewer";
import { isLocalPgliteSandboxEnabled, runInAuthenticatedPgliteSandbox } from "@/modules/catalog/local-pglite-sandbox";
import { COMPANY_CREATORS_PAGE_SIZE, parseCompanyCreatorsPage } from "./creators-pagination";

export type CompanyCreatorRow = {
  membershipId: string;
  creatorId: string;
  displayName: string;
  referralCode: string;
  acceptedTermsVersionNumber: number;
  joinedAt: string;
  socialLinks: { id: string; platform: SocialPlatform; url: string }[];
};

export type CompanyCreatorsPageResult = {
  items: CompanyCreatorRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

/** Checks company membership before counting or listing any program members. */
async function creatorScope(appId: string) {
  const viewer = await requireViewer("/company/creators");
  if (!uuidSchema.safeParse(appId).success) notFound();
  const sandbox = isLocalPgliteSandboxEnabled();
  const client = sandbox ? null : await createClient();
  let organizationId: string | undefined;
  if (sandbox) {
    organizationId = await runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const res = await tx.query<{ organization_id: string }>("select organization_id from public.apps where id = $1", [appId]);
      return res.rows[0]?.organization_id;
    });
  } else {
    const res = await client!.from("apps").select("organization_id").eq("id", appId).maybeSingle();
    if (res.error) throw new Error(`Could not load company application (${res.error.code})`);
    organizationId = res.data?.organization_id;
  }
  if (!organizationId || (!viewer.isAdmin && !viewer.organizations.some((org) => org.id === organizationId))) notFound();
  return { viewer, client };
}

/** Only an app ID is needed to open the creators list, without its full workspace. */
export async function getCompanyAppId(organizationId: string): Promise<string | null> {
  const viewer = await requireViewer("/company/creators");
  if (!uuidSchema.safeParse(organizationId).success ||
      (!viewer.isAdmin && !viewer.organizations.some((org) => org.id === organizationId))) notFound();
  if (isLocalPgliteSandboxEnabled()) {
    return runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const res = await tx.query<{ id: string }>(
        "select id from public.apps where organization_id = $1 order by created_at, id limit 1", [organizationId],
      );
      return res.rows[0]?.id ?? null;
    });
  }
  const client = await createClient();
  const res = await client.from("apps").select("id").eq("organization_id", organizationId).order("created_at").order("id").limit(1).maybeSingle();
  if (res.error) throw new Error(`Could not load company application (${res.error.code})`);
  return res.data?.id ?? null;
}

/** Exact KPI count. Never loads creator IDs, profiles, terms or social links. */
export async function countCompanyCreators(appId: string): Promise<number> {
  const { viewer, client } = await creatorScope(appId);
  if (!client) {
    return runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const res = await tx.query<{ count: string | number }>(
        "select count(*) as count from public.creator_program_memberships where app_id = $1", [appId],
      );
      return Number(res.rows[0]!.count);
    });
  }
  const res = await client.from("creator_program_memberships").select("id", { count: "exact", head: true }).eq("app_id", appId);
  if (res.error) throw new Error(`Could not count creators (${res.error.code})`);
  if (res.count === null) throw new Error("Could not count creators");
  return res.count;
}

type RawMember = {
  id: string; creator_id: string; accepted_terms_version_id: string; referral_code: string; joined_at: string | Date;
};
type RawSocial = { id: string; creator_id: string; platform: SocialPlatform; url: string };

/** One stable page of memberships and only its related profile/terms/social data. */
export async function listCompanyCreators(appId: string, requestedPage = 1): Promise<CompanyCreatorsPageResult> {
  const { viewer, client } = await creatorScope(appId);
  let page = parseCompanyCreatorsPage(String(requestedPage));
  let totalCount: number;
  let members: RawMember[];
  let profiles: { id: string; display_name: string }[] = [];
  let terms: { id: string; version_number: number }[] = [];
  let links: RawSocial[] = [];

  if (!client) {
    const result = await runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const count = await tx.query<{ count: string | number }>("select count(*) as count from public.creator_program_memberships where app_id = $1", [appId]);
      const total = Number(count.rows[0]!.count);
      if ((page - 1) * COMPANY_CREATORS_PAGE_SIZE >= total) page = 1;
      const res = await tx.query<RawMember & { display_name: string; version_number: number }>(
        `select m.id, m.creator_id, m.accepted_terms_version_id, m.referral_code, m.joined_at, p.display_name, tv.version_number
         from public.creator_program_memberships m
         join public.profiles p on p.id = m.creator_id
         join public.app_terms_versions tv on tv.id = m.accepted_terms_version_id
         where m.app_id = $1 order by m.joined_at desc, m.id
         limit $2 offset $3`, [appId, COMPANY_CREATORS_PAGE_SIZE, (page - 1) * COMPANY_CREATORS_PAGE_SIZE],
      );
      const socials = res.rows.length ? await tx.query<RawSocial>(
        `select id, creator_id, platform, url from public.creator_social_links
         where creator_id = any($1::uuid[]) order by created_at, id`, [res.rows.map((row) => row.creator_id)],
      ) : { rows: [] };
      return { total, rows: res.rows, links: socials.rows };
    });
    totalCount = result.total; members = result.rows; links = result.links;
    profiles = result.rows.map((row) => ({ id: row.creator_id, display_name: row.display_name }));
    terms = result.rows.map((row) => ({ id: row.accepted_terms_version_id, version_number: row.version_number }));
  } else {
    const readPage = (number: number) => client.from("creator_program_memberships")
      .select("id, creator_id, accepted_terms_version_id, referral_code, joined_at", { count: "exact" })
      .eq("app_id", appId).order("joined_at", { ascending: false }).order("id")
      .range((number - 1) * COMPANY_CREATORS_PAGE_SIZE, number * COMPANY_CREATORS_PAGE_SIZE - 1);
    let res = await readPage(page);
    if (page > 1 && (res.error?.code === "PGRST103" || (!res.error && !res.data?.length))) {
      page = 1; res = await readPage(page);
    }
    if (res.error) throw new Error(`Could not load creators (${res.error.code})`);
    if (res.count === null) throw new Error("Could not count creators");
    totalCount = res.count; members = res.data ?? [];
    if (members.length) {
      const creatorIds = [...new Set(members.map((row) => row.creator_id))];
      const termsIds = [...new Set(members.map((row) => row.accepted_terms_version_id))];
      const readLinks = async () => {
        const rows: RawSocial[] = [];
        // Usually <= 200 links (20 creators x 10). Count also protects against
        // a lower server row cap or a future increase in the per-user limit.
        let offset = 0;
        for (;;) {
          const res = await client.from("creator_social_links").select("id, creator_id, platform, url", { count: "exact" })
            .in("creator_id", creatorIds).order("created_at").order("id").range(offset, offset + 999);
          if (res.error) throw new Error(`Could not load creator links (${res.error.code})`);
          if (res.count === null) throw new Error("Could not count creator links");
          rows.push(...(res.data ?? [])); offset += res.data?.length ?? 0;
          if (!res.data?.length || offset >= res.count) break;
        }
        return rows;
      };
      const [pRes, tRes, socialRows] = await Promise.all([
        client.from("profiles").select("id, display_name").in("id", creatorIds),
        client.from("app_terms_versions").select("id, version_number").in("id", termsIds),
        readLinks(),
      ]);
      const error = pRes.error ?? tRes.error;
      if (error) throw new Error(`Could not load creator details (${error.code})`);
      profiles = pRes.data ?? []; terms = tRes.data ?? []; links = socialRows;
    }
  }
  const names = new Map(profiles.map((row) => [row.id, row.display_name]));
  const versions = new Map(terms.map((row) => [row.id, row.version_number]));
  const socials = new Map<string, CompanyCreatorRow["socialLinks"]>();
  for (const link of links) {
    const entries = socials.get(link.creator_id) ?? [];
    entries.push({ id: link.id, platform: link.platform, url: link.url }); socials.set(link.creator_id, entries);
  }
  const items = members.map((row) => {
    const name = names.get(row.creator_id), version = versions.get(row.accepted_terms_version_id);
    if (name === undefined || version === undefined) throw new Error("Could not load complete creator details");
    return {
      membershipId: row.id, creatorId: row.creator_id, displayName: name, referralCode: row.referral_code,
      acceptedTermsVersionNumber: Number(version), joinedAt: row.joined_at instanceof Date ? row.joined_at.toISOString() : row.joined_at,
      socialLinks: socials.get(row.creator_id) ?? [],
    };
  });
  return { items, totalCount, page, pageSize: COMPANY_CREATORS_PAGE_SIZE, totalPages: Math.max(1, Math.ceil(totalCount / COMPANY_CREATORS_PAGE_SIZE)) };
}
