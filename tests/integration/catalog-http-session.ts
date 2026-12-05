import { randomUUID } from "node:crypto";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";

/** A disposable creator for HTTP acceptance of the catalog in its current workspace. */
export async function createCatalogHttpSession() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const admin = createClient<Database>(url, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `catalog-http-${randomUUID()}@example.test`;
  const password = `Test-${randomUUID()}-1`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw created.error;
  const id = created.data.user.id;
  const dispose = async () => {
    const result = await admin.auth.admin.deleteUser(id);
    if (result.error) throw result.error;
  };
  try {
    let stored: { name: string; value: string }[] = [];
    const client = createServerClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
      cookies: {
        getAll: () => stored,
        setAll: (cookies) => {
          for (const cookie of cookies) stored = [...stored.filter((item) => item.name !== cookie.name), cookie];
        },
      },
    });
    const signed = await client.auth.signInWithPassword({ email, password });
    if (signed.error) throw signed.error;
    const profile = await client.from("creator_profiles").insert({ user_id: id });
    if (profile.error) throw profile.error;
    return { cookie: stored.map((item) => `${item.name}=${item.value}`).join("; "), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
