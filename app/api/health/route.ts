import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { isAdminUser, ownerId } from "@/lib/admins";

export const dynamic = "force-dynamic";

/**
 * بررسی سلامت ربات.
 * `admin` فقط وضعیت پیکربندی را برمی‌گرداند (بدون افشای آیدی) تا بتوان
 * بدون خواندن متغیرهای سکرت فهمید پنل مدیریت قابل ورود هست یا نه.
 */
export async function GET() {
  try {
    await getDb().execute(sql`select 1`);
  } catch {
    return Response.json({ ok: false, admin: { configured: false } }, { status: 503 });
  }

  const owner = ownerId();
  let ownerIsAdmin = false;
  try {
    ownerIsAdmin = owner ? await isAdminUser(owner) : false;
  } catch {
    ownerIsAdmin = false;
  }

  return Response.json({
    ok: true,
    admin: {
      configured: Boolean(owner),
      ownerCanOpenPanel: ownerIsAdmin,
    },
  });
}
