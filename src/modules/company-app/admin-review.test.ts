import { describe, expect, it } from "vitest";
import { buildAdminReviewDetailHref, buildAdminReviewHref, parseAdminReviewFilters } from "./admin-review";

describe("admin review navigation", () => {
  it("defaults to submitted page 1", () => {
    expect(parseAdminReviewFilters({})).toEqual({ status: "submitted", page: 1 });
    expect(buildAdminReviewHref({ status: "submitted", page: 1 })).toBe("/admin");
  });
  it("preserves status and page through details and back links", () => {
    const filters = parseAdminReviewFilters({ status: ["rejected", "draft"], page: "3" });
    expect(buildAdminReviewHref(filters)).toBe("/admin?status=rejected&page=3");
    expect(buildAdminReviewDetailHref("app-id", filters)).toBe("/admin/apps/app-id?status=rejected&page=3");
  });
  it.each(["0", "-1", "1.5", "10001", "Infinity", "broken"])("rejects invalid page %s", (page) => {
    expect(parseAdminReviewFilters({ page, status: "https://untrusted.example" })).toEqual({ status: "submitted", page: 1 });
  });
});
