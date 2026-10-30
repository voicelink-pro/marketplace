import { ClipboardCheck } from "lucide-react";
import type { Metadata } from "next";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyModule } from "@/components/states/empty-module";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  ADMIN_REVIEW_LABELS, ADMIN_REVIEW_STATUSES, buildAdminReviewDetailHref,
  buildAdminReviewHref, parseAdminReviewFilters,
} from "@/modules/company-app/admin-review";
import { listAppsForAdminReview } from "@/modules/company-app/queries";

export const metadata: Metadata = { title: "Applications review" };
const reviewDateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default async function AdminReviewPage({ searchParams }: PageProps<"/admin">) {
  const filters = parseAdminReviewFilters(await searchParams);
  const result = await listAppsForAdminReview(filters);
  if (result.page !== filters.page) redirect(buildAdminReviewHref({ ...filters, page: result.page }));
  const start = result.totalCount === 0 ? 0 : (result.page - 1) * result.pageSize + 1;
  const end = Math.min(result.page * result.pageSize, result.totalCount);

  return (
    <>
      <PageHeader
        title="Applications review"
        description="Open an application to inspect its checklist, plans and terms before making a review decision."
      />

      <nav aria-label="Filter applications by status" className="mb-6 flex flex-wrap gap-2">
        {ADMIN_REVIEW_STATUSES.map((status) => (
          <Button key={status} asChild variant={status === filters.status ? "default" : "outline"}>
            <Link href={buildAdminReviewHref({ status, page: 1 })} prefetch={false} aria-current={status === filters.status ? "page" : undefined}>
              {ADMIN_REVIEW_LABELS[status]}
            </Link>
          </Button>
        ))}
      </nav>
      <section aria-labelledby="review-queue-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="review-queue-heading" className="text-lg font-semibold">{ADMIN_REVIEW_LABELS[filters.status]}</h2>
          <Badge variant="secondary" className="tabular">{result.totalCount}</Badge>
        </div>
        {result.items.length === 0 ? (
          <EmptyModule icon={ClipboardCheck}
            title={filters.status === "submitted" ? "No applications waiting for review" : "No applications with this status"}
            description="Applications appear here when they reach the selected status."
          />
        ) : (
          <ul className="flex flex-col gap-3">
            {result.items.map((app) => (
              <li key={app.id}>
                <Card>
                  <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex w-full min-w-0 flex-col gap-1 sm:w-auto sm:flex-1">
                      <CardTitle className="break-words text-base">{app.name}</CardTitle>
                      <CardDescription className="break-words">{app.organizationName} · /apps/{app.slug}</CardDescription>
                      <p className="text-xs text-muted-foreground">
                        {app.submittedAt ? "Submitted " : "Created "}
                        <time dateTime={app.submittedAt ?? app.createdAt}>
                          {reviewDateTime.format(new Date(app.submittedAt ?? app.createdAt))} UTC
                        </time>
                      </p>
                    </div>
                    <Button asChild variant="outline" className="shrink-0 self-start sm:self-auto">
                      <Link href={buildAdminReviewDetailHref(app.id, filters)} prefetch={false} aria-label={`Open application: ${app.name}`}>Open application</Link>
                    </Button>
                  </CardHeader>
                </Card>
              </li>
            ))}
          </ul>
        )}
        <nav aria-label="Applications pagination" className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <p className="text-sm text-muted-foreground">{start}–{end} of {result.totalCount} applications · Page {result.page} of {result.totalPages}</p>
          <div className="flex gap-2">
            {result.page > 1 ? (
              <Button asChild variant="outline"><Link href={buildAdminReviewHref({ ...filters, page: result.page - 1 })} prefetch={false}>Previous</Link></Button>
            ) : <Button variant="outline" disabled>Previous</Button>}
            {result.page < result.totalPages ? (
              <Button asChild variant="outline"><Link href={buildAdminReviewHref({ ...filters, page: result.page + 1 })} prefetch={false}>Next</Link></Button>
            ) : <Button variant="outline" disabled>Next</Button>}
          </div>
        </nav>
      </section>
    </>
  );
}
