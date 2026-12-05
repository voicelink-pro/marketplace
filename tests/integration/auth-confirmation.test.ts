import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { safeRedirectPath } from "@/modules/auth/redirect";

const apiUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const local = ["localhost", "127.0.0.1"].includes(new URL(apiUrl).hostname);
const httpBase = process.env.E9_HTTP_BASE_URL;
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const target = "/apps/pulse-coach?from=category%3Dfitness#plans";
const onboarding = `/onboarding?next=${encodeURIComponent(target)}`;

// Exercise the actual Auth-rendered template, not a reimplementation of Go templates.
// Local only: no real emails are sent and only this suite's users/messages are removed.
describe.skipIf(!local)("signup confirmation email preserves the destination", () => {
  const admin = createClient(apiUrl, process.env.SUPABASE_SECRET_KEY!, options);
  const users: string[] = [];
  const emails: string[] = [];
  let mailpit: string;

  beforeAll(() => {
    const status = JSON.parse(execFileSync("pnpm", ["exec", "supabase", "status", "-o", "json"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }));
    mailpit = process.env.SUPABASE_MAILPIT_URL ?? status.MAILPIT_URL;
    if (!mailpit || !["localhost", "127.0.0.1"].includes(new URL(mailpit).hostname)) {
      throw new Error("A local Mailpit URL is required for confirmation email tests.");
    }
  });

  afterAll(async () => {
    for (const id of users) {
      const result = await admin.auth.admin.deleteUser(id);
      if (result.error) throw new Error("Could not remove confirmation test user.");
    }
    for (const email of emails) {
      const response = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error("Could not remove confirmation test email.");
    }
  });

  it.each([
    { name: "selected offer including query and fragment", redirect: `http://localhost:3000/auth/confirm?next=${encodeURIComponent(onboarding)}`, expected: onboarding },
    { name: "signup without a custom redirect", redirect: undefined, expected: "/onboarding" },
    { name: "a redirect outside the Auth allowlist", redirect: "https://untrusted.example/phish", expected: "/onboarding" },
  ])("handles $name", async ({ redirect, expected }) => {
    const email = `f04-${randomUUID()}@example.test`;
    emails.push(email);
    const client = createClient(apiUrl, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, options);
    const signup = await client.auth.signUp({
      email, password: `Pass-${randomUUID()}-1`, options: { emailRedirectTo: redirect },
    });
    if (signup.data.user) users.push(signup.data.user.id);
    expect(signup.error).toBeNull();
    expect(signup.data.session).toBeNull();

    let messageId: string | undefined;
    await expect.poll(async () => {
      const response = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
      if (!response.ok) throw new Error("Mailpit search unavailable.");
      const result = await response.json() as { messages: { ID: string }[] };
      messageId = result.messages[0]?.ID;
      return Boolean(messageId);
    }, { timeout: 10_000, interval: 100 }).toBe(true);

    const response = await fetch(`${mailpit}/api/v1/message/${messageId}`);
    expect(response.ok).toBe(true);
    const message = await response.json() as { HTML: string };
    const href = message.HTML.match(/href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
    if (!href) throw new Error("Confirmation email has no link.");
    const confirmation = new URL(href);
    expect(confirmation.origin).toBe("http://localhost:3000");
    expect(confirmation.pathname).toBe("/auth/confirm");
    expect(confirmation.searchParams.get("type")).toBe("email");
    expect(confirmation.searchParams.get("next")).toBe(expected);
    expect(safeRedirectPath(confirmation.searchParams.get("next"))).toBe(expected);
    if (expected === onboarding) {
      expect(new URL(expected, confirmation.origin).searchParams.get("next")).toBe(target);
    }

    if (httpBase) {
      // The pilot server uses an isolated port; retain the exact path/query from the email.
      const confirmed = await fetch(httpBase + confirmation.pathname + confirmation.search, { redirect: "manual" });
      expect(confirmed.status).toBe(307);
      expect(confirmed.headers.get("location")).toBe(expected);
      const cookie = confirmed.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      expect(cookie).toContain("auth-token");
      const page = await fetch(httpBase + expected, { headers: { cookie } });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).not.toContain('name="password"');
      if (expected === onboarding) {
        const creatorPath = `/onboarding/creator?next=${encodeURIComponent(target)}`;
        expect(html).toContain(creatorPath);
        const creatorPage = await fetch(httpBase + creatorPath, { headers: { cookie } });
        const creatorHtml = await creatorPage.text();
        const form = creatorHtml.match(/<form\b[^>]*>[\s\S]*?name="url"[\s\S]*?<\/form>/)?.[0];
        if (!form) throw new Error("Creator onboarding form is missing.");
        const body = new FormData();
        const decode = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#x27;", "'")
          .replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
        for (const input of form.match(/<input\b[^>]*>/g) ?? []) {
          const name = input.match(/name="([^"]+)"/)?.[1];
          const value = input.match(/value="([^"]*)"/)?.[1] ?? "";
          if (name) body.append(decode(name), decode(value));
        }
        expect(body.get("next")).toBe(target);
        expect([...body.keys()].some(key => key.startsWith("$ACTION_"))).toBe(true);
        body.set("url", "https://www.youtube.com/@boostlink-f04-test");
        const completed = await fetch(httpBase + creatorPath, {
          method: "POST", headers: { cookie, origin: httpBase }, body, redirect: "manual",
        });
        expect(completed.status).toBe(303);
        expect(completed.headers.get("location")).toBe(target);
        const settings = await fetch(httpBase + "/creator/settings", { headers: { cookie } });
        expect(settings.status).toBe(200);
        expect(await settings.text()).toContain("https://www.youtube.com/@boostlink-f04-test");
      }
    } else {
      const token = confirmation.searchParams.get("token_hash");
      if (!token) throw new Error("Confirmation link has no token hash.");
      const verified = await client.auth.verifyOtp({ type: "email", token_hash: token });
      expect(verified.error).toBeNull();
      expect(verified.data.user?.id).toBe(signup.data.user?.id);
    }
  });
});
