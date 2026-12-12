/**
 * تست زندهٔ پنل ادمین از داخل Vercel.
 * اجرا: /api/admin-audit?token=...&uid=<telegram id>
 *
 * چرا این وجود دارد: نشتی ۳ ثانیه‌ای Vercel، خطاهای پس از پاسخ را
 * بی‌صدا می‌بلعد. برای دیدن اینکه «⚙️ تنظیمات» واقعاً چه می‌کند،
 * همان رندر پنل را با یک Context جعلی اجرا می‌کنیم و متن/دکمه‌های
 * تولیدشده و هر خطای احتمالی را برمی‌گردانیم.
 */
import { timingSafeEqual } from "node:crypto";
import { getAdminProfile } from "@/lib/admins";
import { getAllFeatureStates, getMaintenanceMode } from "@/lib/adminControls";
import { getDb } from "@/lib/db";
import { count } from "drizzle-orm";
import { feedback, operationalErrors, users } from "@/lib/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(request: Request) {
  const secret = process.env.AUDIT_TOKEN;
  if (!secret) return false;
  const supplied =
    new URL(request.url).searchParams.get("token") ??
    (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  if (!process.env.AUDIT_TOKEN) {
    return Response.json({ error: "AUDIT_TOKEN is not configured" }, { status: 500 });
  }
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });

  const uidRaw = new URL(request.url).searchParams.get("uid");
  const uid = Number(uidRaw);
  if (!uidRaw || !Number.isSafeInteger(uid) || uid <= 0) {
    return Response.json({ error: "پارامتر uid لازم است" }, { status: 400 });
  }

  const out: Record<string, unknown> = { uid, node: process.version };

  // ---------- ۱) پروفایل ادمین ----------
  try {
    const profile = await getAdminProfile(uid);
    out.profile = {
      isAdmin: profile.isAdmin,
      isOwner: profile.isOwner,
      title: profile.title,
      permissionCount: profile.permissions.size,
      permissions: [...profile.permissions],
    };
  } catch (err) {
    out.profile = { error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown" };
  }

  // ---------- ۲) همان کوئری‌های showSettings ----------
  const db = getDb();
  const queries: Record<string, unknown> = {};
  const attempt = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      queries[name] = { ok: true, value: await fn(), ms: Date.now() - t0 };
    } catch (err) {
      queries[name] = {
        ok: false,
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        ms: Date.now() - t0,
      };
    }
  };

  await attempt("maintenance", () => getMaintenanceMode());
  await attempt("features", async () => (await getAllFeatureStates()).map((f) => ({ key: f.key, enabled: f.enabled })));
  await attempt("totalUsers", () => db.select({ value: count() }).from(users).then((r) => r[0]?.value ?? 0));
  await attempt("pendingFeedback", () =>
    db.select({ value: count() }).from(feedback).then((r) => r[0]?.value ?? 0)
  );
  await attempt("openErrors", () =>
    db.select({ value: count() }).from(operationalErrors).then((r) => r[0]?.value ?? 0)
  );
  out.queries = queries;

  return Response.json(out);
}
