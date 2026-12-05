import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { z } from "zod";
import { toMinorBigInt } from "@/lib/money";
import type { Database } from "@/lib/supabase/database.types";
import { createClient } from "@/lib/supabase/server";
import { uuidSchema } from "@/modules/accounts/schemas";
import { requireViewer } from "@/modules/accounts/viewer";
import {
  ADMIN_REVIEW_PAGE_SIZE,
  DEFAULT_ADMIN_REVIEW_FILTERS,
  parseAdminReviewFilters,
  type AdminReviewFilters,
} from "./admin-review";
import {
  APP_CATEGORIES,
  APP_PLATFORMS,
  type AppCategory,
  type AppPlatform,
  type BillingInterval,
} from "@/modules/catalog/constants";
import {
  getSandboxSessionUserId,
  isLocalPgliteSandboxEnabled,
  runInAuthenticatedPgliteSandbox,
} from "@/modules/catalog/local-pglite-sandbox";
import type { AppScreenshot } from "@/modules/catalog/queries";

export type AppStatus = Database["public"]["Enums"]["app_status"];

export type WorkingAppPlan = {
  id: string;
  appId: string;
  name: string;
  externalPlanKey: string;
  billingInterval: BillingInterval;
  priceMinor: bigint;
  currency: string;
  commissionBps: number;
  sortOrder: number;
  isActive: boolean;
};

export type TermsVersionSummary = {
  id: string;
  versionNumber: number;
  termsText: string;
  attributionWindowDays: number;
  minCommissionBps: number;
  maxCommissionBps: number;
  publishedAt: string;
};

export type ReviewEventView = {
  id: string;
  eventType: "submitted" | "approved" | "rejected";
  environment: "demo" | "live";
  note: string | null;
  createdAt: string;
};

export type CompanyWorkspaceApp = {
  id: string;
  organizationId: string;
  organizationName: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  categories: AppCategory[];
  platforms: AppPlatform[];
  languages: string[];
  websiteUrl: string | null;
  iosStoreUrl: string | null;
  androidStoreUrl: string | null;
  logoUrl: string | null;
  coverImageUrl: string | null;
  screenshots: AppScreenshot[];
  videoUrl: string | null;
  termsText: string;
  attributionWindowDays: number;
  status: AppStatus;
  reviewRevision: number;
  publishEnvironment: "demo" | "live";
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  publishedAt: string | null;
  createdAt: string;
  hasLivePublishedRelease: boolean;
  publishedReleaseNumber: number | null;
  plans: WorkingAppPlan[];
  termsVersions: TermsVersionSummary[];
  reviewEvents: ReviewEventView[];
};

export { countCompanyCreators, getCompanyAppId, listCompanyCreators } from "./creator-queries";
export type { CompanyCreatorRow, CompanyCreatorsPageResult } from "./creator-queries";

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((part) => part.replace(/^"|"$/g, "").trim());
    }
  }
  return [];
}

function parseCategories(raw: unknown): AppCategory[] {
  return parseStringArray(raw).filter((item): item is AppCategory =>
    (APP_CATEGORIES as readonly string[]).includes(item),
  );
}

function parsePlatforms(raw: unknown): AppPlatform[] {
  return parseStringArray(raw).filter((item): item is AppPlatform =>
    (APP_PLATFORMS as readonly string[]).includes(item),
  );
}

function parseScreenshots(raw: unknown): AppScreenshot[] {
  const parsed =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return [];
          }
        })()
      : raw;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (
      entry &&
      typeof entry === "object" &&
      "url" in entry &&
      "alt" in entry &&
      typeof entry.url === "string" &&
      typeof entry.alt === "string"
    ) {
      return [{ url: entry.url, alt: entry.alt }];
    }
    return [];
  });
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") return val;
  return String(val);
}

type RawAppRow = {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  categories: unknown;
  platforms: unknown;
  languages: unknown;
  website_url: string | null;
  ios_store_url: string | null;
  android_store_url: string | null;
  logo_url: string | null;
  cover_image_url: string | null;
  screenshots: unknown;
  video_url: string | null;
  terms_text: string;
  attribution_window_days: number;
  status: AppStatus;
  review_revision: number;
  publish_environment: "demo" | "live";
  submitted_at: unknown;
  reviewed_at: unknown;
  rejection_reason: string | null;
  published_at: unknown;
  created_at: unknown;
};

type RawPlanRow = {
  id: string;
  app_id: string;
  name: string;
  external_plan_key: string;
  billing_interval: BillingInterval;
  price_minor: bigint | number | string;
  currency: string;
  commission_bps: number;
  sort_order: number;
  is_active: boolean;
};

type RawTermsRow = {
  id: string;
  version_number: number;
  terms_text: string;
  attribution_window_days: number;
  min_commission_bps: number;
  max_commission_bps: number;
  published_at: unknown;
};

type RawReviewEventRow = {
  id: string;
  event_type: "submitted" | "approved" | "rejected";
  environment: "demo" | "live";
  note: string | null;
  created_at: unknown;
};

async function loadCompanyWorkspaceApp(
  organizationId: string,
  organizationName: string,
  appId?: string,
): Promise<CompanyWorkspaceApp | null> {
  let appRow: RawAppRow | null = null;
  let planRows: RawPlanRow[] = [];
  let termsRows: RawTermsRow[] = [];
  let eventRows: RawReviewEventRow[] = [];
  let publishedReleaseNumber: number | null = null;

  if (isLocalPgliteSandboxEnabled()) {
    const userId = await getSandboxSessionUserId();
    if (!userId) return null;

    const res = await runInAuthenticatedPgliteSandbox(userId, async (tx) => {
      const appRes = await tx.query<RawAppRow>(
        `select id, organization_id, slug, name, tagline, description,
                categories, platforms, languages,
                website_url, ios_store_url, android_store_url,
                logo_url, cover_image_url, screenshots, video_url,
                terms_text, attribution_window_days, status, review_revision, publish_environment,
                submitted_at, reviewed_at, rejection_reason, published_at, created_at
         from public.apps
         where organization_id = $1 and ($2::uuid is null or id = $2)
         order by created_at
         limit 1`,
        [organizationId, appId ?? null],
      );
      const found = appRes.rows[0] ?? null;
      if (!found) {
        return {
          appRow: null,
          planRows: [] as RawPlanRow[],
          termsRows: [] as RawTermsRow[],
          eventRows: [] as RawReviewEventRow[],
          publishedReleaseNumber: null as number | null,
        };
      }

      const pRes = await tx.query<RawPlanRow>(
        `select id, app_id, name, external_plan_key, billing_interval, price_minor, currency, commission_bps, sort_order, is_active
         from public.app_plans
         where app_id = $1
         order by sort_order, created_at`,
        [found.id],
      );

      const tvRes = await tx.query<RawTermsRow>(
        `select id, version_number, terms_text, attribution_window_days, min_commission_bps, max_commission_bps, published_at
         from public.app_terms_versions
         where app_id = $1
         order by version_number desc`,
        [found.id],
      );

      const evRes = await tx.query<RawReviewEventRow>(
        `select id, event_type, environment, note, created_at
         from public.app_review_events
         where app_id = $1
         order by created_at desc
         limit 10`,
        [found.id],
      );

      const relRes = await tx.query<{ release_number: number }>(
        `select release_number
         from public.app_releases
         where app_id = $1 and is_current_published = true
         limit 1`,
        [found.id],
      );

      return {
        appRow: found,
        planRows: pRes.rows,
        termsRows: tvRes.rows,
        eventRows: evRes.rows,
        publishedReleaseNumber: relRes.rows[0]?.release_number ?? null,
      };
    });

    appRow = res.appRow;
    planRows = res.planRows;
    termsRows = res.termsRows;
    eventRows = res.eventRows;
    publishedReleaseNumber = res.publishedReleaseNumber;
  } else {
    const supabase = await createClient();
    let appQuery = supabase
      .from("apps")
      .select(
        "id, organization_id, slug, name, tagline, description, categories, platforms, languages, website_url, ios_store_url, android_store_url, logo_url, cover_image_url, screenshots, video_url, terms_text, attribution_window_days, status, review_revision, publish_environment, submitted_at, reviewed_at, rejection_reason, published_at, created_at",
      )
      .eq("organization_id", organizationId)
      .order("created_at")
      .limit(1);
    if (appId) appQuery = appQuery.eq("id", appId);
    const { data: found, error: appErr } = await appQuery.maybeSingle();

    if (appErr) throw new Error(`Could not load app (${appErr.code})`);
    if (!found) return null;
    appRow = { ...found, publish_environment: z.enum(["demo", "live"]).parse(found.publish_environment) };

    const [pRes, tvRes, evRes, relRes] = await Promise.all([
      supabase
        .from("app_plans")
        .select(
          "id, app_id, name, external_plan_key, billing_interval, price_minor, currency, commission_bps, sort_order, is_active",
        )
        .eq("app_id", found.id)
        .order("sort_order")
        .order("created_at"),
      supabase
        .from("app_terms_versions")
        .select(
          "id, version_number, terms_text, attribution_window_days, min_commission_bps, max_commission_bps, published_at",
        )
        .eq("app_id", found.id)
        .order("version_number", { ascending: false }),
      supabase
        .from("app_review_events")
        .select("id, event_type, environment, note, created_at")
        .eq("app_id", found.id)
        .order("created_at", { ascending: false })
        .limit(10),
      supabase
        .from("app_releases")
        .select("release_number")
        .eq("app_id", found.id)
        .eq("is_current_published", true)
        .maybeSingle(),
    ]);

    if (pRes.error) throw new Error(`Could not load plans (${pRes.error.code})`);
    if (tvRes.error) throw new Error(`Could not load terms versions (${tvRes.error.code})`);
    if (evRes.error) throw new Error(`Could not load review events (${evRes.error.code})`);
    if (relRes.error) throw new Error(`Could not load release (${relRes.error.code})`);

    planRows = pRes.data ?? [];
    termsRows = tvRes.data ?? [];
    eventRows = (evRes.data ?? []).map(row => ({ ...row,
      event_type: z.enum(["submitted", "approved", "rejected"]).parse(row.event_type),
      environment: z.enum(["demo", "live"]).parse(row.environment),
    }));
    publishedReleaseNumber = relRes.data?.release_number ?? null;
  }

  if (!appRow) return null;

  return {
    id: appRow.id,
    organizationId: appRow.organization_id,
    organizationName,
    slug: appRow.slug,
    name: appRow.name,
    tagline: appRow.tagline,
    description: appRow.description,
    categories: parseCategories(appRow.categories),
    platforms: parsePlatforms(appRow.platforms),
    languages: parseStringArray(appRow.languages),
    websiteUrl: appRow.website_url,
    iosStoreUrl: appRow.ios_store_url,
    androidStoreUrl: appRow.android_store_url,
    logoUrl: appRow.logo_url,
    coverImageUrl: appRow.cover_image_url,
    screenshots: parseScreenshots(appRow.screenshots),
    videoUrl: appRow.video_url,
    termsText: appRow.terms_text,
    attributionWindowDays: Number(appRow.attribution_window_days),
    status: appRow.status,
    reviewRevision: Number(appRow.review_revision),
    publishEnvironment: appRow.publish_environment,
    submittedAt: toIsoOrNull(appRow.submitted_at),
    reviewedAt: toIsoOrNull(appRow.reviewed_at),
    rejectionReason: appRow.rejection_reason,
    publishedAt: toIsoOrNull(appRow.published_at),
    createdAt: toIsoOrNull(appRow.created_at) ?? "",
    hasLivePublishedRelease: publishedReleaseNumber !== null,
    publishedReleaseNumber,
    plans: planRows.map((plan) => ({
      id: plan.id,
      appId: plan.app_id,
      name: plan.name,
      externalPlanKey: plan.external_plan_key,
      billingInterval: plan.billing_interval,
      priceMinor: toMinorBigInt(plan.price_minor),
      currency: plan.currency,
      commissionBps: Number(plan.commission_bps),
      sortOrder: Number(plan.sort_order),
      isActive: Boolean(plan.is_active),
    })),
    termsVersions: termsRows.map((tv) => ({
      id: tv.id,
      versionNumber: Number(tv.version_number),
      termsText: tv.terms_text,
      attributionWindowDays: Number(tv.attribution_window_days),
      minCommissionBps: Number(tv.min_commission_bps),
      maxCommissionBps: Number(tv.max_commission_bps),
      publishedAt: toIsoOrNull(tv.published_at) ?? "",
    })),
    reviewEvents: eventRows.map((ev) => ({
      id: ev.id,
      eventType: ev.event_type,
      environment: ev.environment,
      note: ev.note,
      createdAt: toIsoOrNull(ev.created_at) ?? "",
    })),
  };
}

export type AdminReviewSummary = {
  id: string;
  organizationName: string;
  name: string;
  slug: string;
  status: AppStatus;
  submittedAt: string | null;
  createdAt: string;
};

export type AdminReviewPageResult = {
  items: AdminReviewSummary[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

async function requireReviewAdmin() {
  const viewer = await requireViewer("/admin");
  if (!viewer.isAdmin) notFound();
  return viewer;
}

/** Admin-only: one page of summaries, with filtering and ordering in Postgres. */
export async function listAppsForAdminReview(
  requested: AdminReviewFilters = DEFAULT_ADMIN_REVIEW_FILTERS,
): Promise<AdminReviewPageResult> {
  const viewer = await requireReviewAdmin();
  const filters = parseAdminReviewFilters({ status: requested.status, page: String(requested.page) });
  let page = filters.page;
  let totalCount: number;
  let items: AdminReviewSummary[];

  if (isLocalPgliteSandboxEnabled()) {
    const result = await runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const count = await tx.query<{ count: string | number }>(
        `select count(*) as count from public.apps where status = $1::public.app_status`, [filters.status],
      );
      const total = Number(count.rows[0]!.count);
      if ((page - 1) * ADMIN_REVIEW_PAGE_SIZE >= total) page = 1;
      const order = filters.status === "draft" ? "a.created_at desc" :
        filters.status === "submitted" ? "a.submitted_at asc nulls last" : "a.submitted_at desc nulls last";
      const rows = await tx.query<AdminReviewSummary>(
        `select a.id, o.name as "organizationName", a.name, a.slug, a.status,
                a.submitted_at as "submittedAt", a.created_at as "createdAt"
         from public.apps a join public.organizations o on o.id = a.organization_id
         where a.status = $1::public.app_status
         order by ${order}, a.id
         limit $2 offset $3`,
        [filters.status, ADMIN_REVIEW_PAGE_SIZE, (page - 1) * ADMIN_REVIEW_PAGE_SIZE],
      );
      return { total, rows: rows.rows };
    });
    totalCount = result.total;
    items = result.rows.map((row) => ({
      ...row, submittedAt: toIsoOrNull(row.submittedAt), createdAt: toIsoOrNull(row.createdAt) ?? "",
    }));
  } else {
    const supabase = await createClient();
    const readPage = (number: number) => {
      const query = supabase.from("apps")
        .select("id, name, slug, status, submitted_at, created_at, organizations!inner(name)", { count: "exact" })
        .eq("status", filters.status);
      const ordered = filters.status === "draft" ? query.order("created_at", { ascending: false }) :
        query.order("submitted_at", { ascending: filters.status === "submitted", nullsFirst: false });
      return ordered.order("id").range((number - 1) * ADMIN_REVIEW_PAGE_SIZE, number * ADMIN_REVIEW_PAGE_SIZE - 1);
    };
    let result = await readPage(page);
    if (page > 1 && (result.error?.code === "PGRST103" || (!result.error && !result.data?.length))) {
      page = 1;
      result = await readPage(page);
    }
    if (result.error) throw new Error(`Could not load review queue (${result.error.code})`);
    if (result.count === null) throw new Error("Could not count review queue");
    totalCount = result.count;
    items = (result.data ?? []).map((row) => ({
      id: row.id, name: row.name, slug: row.slug, status: row.status,
      organizationName: row.organizations.name, submittedAt: row.submitted_at, createdAt: row.created_at,
    }));
  }
  return { items, totalCount, page, pageSize: ADMIN_REVIEW_PAGE_SIZE, totalPages: Math.max(1, Math.ceil(totalCount / ADMIN_REVIEW_PAGE_SIZE)) };
}

/** Full review data is loaded only for the selected app, after the admin gate. */
export async function getAppForAdminReview(appId: string): Promise<CompanyWorkspaceApp | null> {
  const viewer = await requireReviewAdmin();
  if (!uuidSchema.safeParse(appId).success) return null;
  let organization: { id: string; name: string } | null;
  if (isLocalPgliteSandboxEnabled()) {
    organization = await runInAuthenticatedPgliteSandbox(viewer.userId, async (tx) => {
      const result = await tx.query<{ id: string; name: string }>(
        `select o.id, o.name from public.apps a join public.organizations o on o.id = a.organization_id where a.id = $1`, [appId],
      );
      return result.rows[0] ?? null;
    });
  } else {
    const supabase = await createClient();
    const result = await supabase.from("apps").select("organization_id, organizations!inner(name)").eq("id", appId).maybeSingle();
    if (result.error) throw new Error(`Could not load review application (${result.error.code})`);
    organization = result.data ? { id: result.data.organization_id, name: result.data.organizations.name } : null;
  }
  return organization ? getCompanyWorkspaceApp(organization.id, organization.name, appId) : null;
}

/** Once per request: the panel shell and the page both read it. */
export const getCompanyWorkspaceApp = cache(loadCompanyWorkspaceApp);
