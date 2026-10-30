import "server-only";
import { logUnexpected } from "@/lib/log";
import { cardPlanInfo, type CardPlanInfo } from "./discover";
import { listPublishedPlanRates } from "./queries";

/** Optional card details: a failed batch must not hide the catalog itself. */
export async function loadCatalogPlanInfo(slugs: readonly string[]): Promise<Map<string, CardPlanInfo>> {
  try {
    const plans = await listPublishedPlanRates(slugs);
    return new Map([...plans].map(([slug, rates]) => [slug, cardPlanInfo(rates)]));
  } catch (error) {
    logUnexpected("catalog.discover.plans", error);
    return new Map();
  }
}
