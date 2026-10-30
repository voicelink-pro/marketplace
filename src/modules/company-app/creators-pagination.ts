export const COMPANY_CREATORS_PAGE_SIZE = 20;

export function parseCompanyCreatorsPage(raw: string | string[] | undefined): number {
  const page = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isSafeInteger(page) && page >= 1 && page <= 10_000 ? page : 1;
}

export function buildCompanyCreatorsHref(page = 1): string {
  return page > 1 ? `/company/creators?page=${page}` : "/company/creators";
}
