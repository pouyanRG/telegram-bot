import { redirect } from "next/navigation";
import {
  clearLoginFailures,
  createAdminSession,
  getLoginLock,
  isAdmin,
  passwordMatches,
  recordLoginFailure,
} from "@/lib/adminAuth";
import styles from "../admin.module.css";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string }>;
}) {
  if (await isAdmin()) redirect("/admin");
  const params = (await searchParams) ?? {};
  const lock = await getLoginLock();

  async function login(formData: FormData) {
    "use server";
    if ((await getLoginLock()).locked) redirect("/admin/login");

    const password = String(formData.get("password") ?? "");
    if (!passwordMatches(password)) {
      await recordLoginFailure();
      await new Promise((r) => setTimeout(r, 800));
      redirect("/admin/login?error=1");
    }

    await clearLoginFailures();
    await createAdminSession();
    redirect("/admin");
  }

  return (
    <main className={styles.loginWrap}>
      <h1 className={styles.brandTitle} style={{ marginBottom: 6 }}>
        🔐 ورود به پنل مدیریت
      </h1>
      <p className={styles.brandSub} style={{ marginBottom: 18 }}>
        برای دسترسی به داشبورد وب ربات، رمز عبور مدیریت را وارد کنید.
      </p>

      {lock.locked ? (
        <div className={styles.alertBox}>
          تلاش‌های ناموفق بیش از حد مجاز بود. حدود {lock.retryAfterMin} دقیقه دیگر دوباره تلاش کنید.
        </div>
      ) : (
        params.error && (
          <div className={styles.alertBox}>رمز عبور واردشده اشتباه است.</div>
        )
      )}

      <form action={login} style={{ display: "grid", gap: 12 }}>
        <input
          name="password"
          type="password"
          required
          disabled={lock.locked}
          autoComplete="current-password"
          placeholder="رمز عبور پنل مدیریت"
          className={styles.searchInput}
        />
        <button
          type="submit"
          disabled={lock.locked}
          className={styles.btnPrimary}
          style={{
            justifyContent: "center",
            padding: "10px 16px",
            fontSize: "0.95rem",
            cursor: lock.locked ? "not-allowed" : "pointer",
            opacity: lock.locked ? 0.6 : 1,
          }}
        >
          ورود به پنل
        </button>
      </form>
    </main>
  );
}
