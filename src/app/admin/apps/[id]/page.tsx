import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { buildAdminReviewHref, parseAdminReviewFilters } from "@/modules/company-app/admin-review";
import { AdminReviewCard } from "@/modules/company-app/components/admin-review-card";
import { getAppForAdminReview } from "@/modules/company-app/queries";

export const metadata: Metadata = { title: "Review application" };

export default async function AdminApplicationPage({ params, searchParams }: PageProps<"/admin/apps/[id]">) {
  const [{ id }, rawFilters] = await Promise.all([params, searchParams]);
  const app = await getAppForAdminReview(id);
  if (!app) notFound();
  return (
    <>
      <PageHeader title="Review application" description="Inspect the current revision before approving or returning it to the company." />
      <Button asChild variant="outline" className="mb-4 self-start">
        <Link href={buildAdminReviewHref(parseAdminReviewFilters(rawFilters))} prefetch={false}>Back to applications</Link>
      </Button>
      <AdminReviewCard app={app} />
    </>
  );
}
