export const ADMIN_REVIEW_STATUSES = ["submitted", "rejected", "draft", "published"] as const;
export type AdminReviewStatus = (typeof ADMIN_REVIEW_STATUSES)[number];
export type AdminReviewFilters = { status: AdminReviewStatus; page: number };
export const ADMIN_REVIEW_PAGE_SIZE = 20;
export const DEFAULT_ADMIN_REVIEW_FILTERS: AdminReviewFilters = { status: "submitted", page: 1 };
export const ADMIN_REVIEW_LABELS: Record<AdminReviewStatus, string> = {
  submitted: "Waiting for review", rejected: "Rejected", draft: "Draft", published: "Published",
};

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

export function parseAdminReviewFilters(raw: SearchParams): AdminReviewFilters {
  const status = first(raw.status);
  const page = Number(first(raw.page));
  return {
    status: ADMIN_REVIEW_STATUSES.includes(status as AdminReviewStatus) ? status as AdminReviewStatus : "submitted",
    page: Number.isSafeInteger(page) && page >= 1 && page <= 10_000 ? page : 1,
  };
}

function queryString(filters: AdminReviewFilters): string {
  const params = new URLSearchParams();
  if (filters.status !== "submitted") params.set("status", filters.status);
  if (filters.page > 1) params.set("page", String(filters.page));
  const query = params.toString();
  return query ? `?${query}` : "";
}

export function buildAdminReviewHref(filters: AdminReviewFilters): string {
  return `/admin${queryString(filters)}`;
}

export function buildAdminReviewDetailHref(appId: string, filters: AdminReviewFilters): string {
  return `/admin/apps/${encodeURIComponent(appId)}${queryString(filters)}`;
}
