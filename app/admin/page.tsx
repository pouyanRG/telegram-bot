import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  and,
  count,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { getDb } from "@/lib/db";
import { SETTINGS } from "@/lib/config";
import {
  adminAuditLogs,
  feedback,
  operationalErrors,
  users,
} from "@/lib/schema";
import { destroyAdminSession, isAdmin } from "@/lib/adminAuth";
import {
  banUserAccount,
  cleanUserSearchTerm,
  expireStaleBans,
  formatAuditAction,
  isOwner,
  isUserActivelyBanned,
  listAdmins,
  ownerId,
  recordAdminAction,
  resetUserDailyQuota,
  unbanUserAccount,
  updateUserPro,
} from "@/lib/admins";
import {
  getAllFeatureStates,
  getMaintenanceMode,
  isFeatureEnabled,
  MANAGED_FEATURES,
  setFeatureEnabled,
  setMaintenanceMode,
  type ManagedFeature,
} from "@/lib/adminControls";
import styles from "./admin.module.css";

export const dynamic = "force-dynamic";

const PAGE_SIZE = SETTINGS.adminPageSize;

type TabKey = "users" | "feedback" | "errors" | "audit";
type UserFilter = "all" | "active" | "pro" | "banned" | "new" | "admins";

const USER_FILTERS: { key: UserFilter; label: string }[] = [
  { key: "all", label: "همه" },
  { key: "active", label: "🟢 فعال ۲۴س" },
  { key: "pro", label: "💎 اشتراک Pro" },
  { key: "banned", label: "⛔️ مسدود" },
  { key: "new", label: "🆕 جدیدترین" },
  { key: "admins", label: "🛡 ادمین‌ها" },
];

const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");

function formatFaDate(date: Date) {
  return date.toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran" });
}

function formatFaDateTime(date: Date) {
  return date.toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
}

export default async function AdminPage({
  searchParams,
}: {
  searchParams?: Promise<{
    tab?: string;
    q?: string;
    filter?: string;
    status?: string;
    page?: string;
  }>;
}) {
  if (!(await isAdmin())) redirect("/admin/login");

  const sp = (await searchParams) ?? {};
  const tab: TabKey =
    sp.tab === "feedback" || sp.tab === "errors" || sp.tab === "audit" ? sp.tab : "users";
  const q = sp.q?.trim() ?? "";
  const filter: UserFilter = USER_FILTERS.some((f) => f.key === sp.filter)
    ? (sp.filter as UserFilter)
    : "all";
  const statusParam = sp.status === "resolved" ? "resolved" : "pending";
  const requestedPage = Math.min(100_000, Math.max(1, Math.floor(Number(sp.page)) || 1));

  // ---------- Server Actions ----------

  async function setBanAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const id = Number(formData.get("id"));
    const action = String(formData.get("mode") ?? "");
    if (!Number.isSafeInteger(id) || id <= 0) return;

    if (action === "unban") {
      await unbanUserAccount({ actorId: 0, userId: id, via: "web" });
    } else {
      const hoursRaw = formData.get("hours");
      const hours = hoursRaw === "0" || hoursRaw === null ? null : Number(hoursRaw);
      if (hours !== null && (!Number.isInteger(hours) || hours <= 0 || hours > 8760)) return;
      await banUserAccount({ actorId: 0, userId: id, hours, via: "web" });
    }
    revalidatePath("/admin");
  }

  async function setProAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const id = Number(formData.get("id"));
    const days = Number(formData.get("days"));
    if (!Number.isSafeInteger(id) || id <= 0) return;
    if (!Number.isInteger(days) || days < 0 || days > 3650) return;

    await updateUserPro({ actorId: 0, userId: id, days, via: "web" });
    revalidatePath("/admin");
  }

  async function resetQuotaAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const id = Number(formData.get("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return;
    await resetUserDailyQuota({ actorId: 0, userId: id, via: "web" });
    revalidatePath("/admin");
  }

  async function toggleMaintenanceAction() {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const nextState = !(await getMaintenanceMode());
    await setMaintenanceMode(nextState);
    await recordAdminAction(0, "maintenance.toggle", null, { enabled: nextState, via: "web" });
    revalidatePath("/admin");
  }

  async function toggleFeatureAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const key = String(formData.get("feature") ?? "") as ManagedFeature;
    if (!MANAGED_FEATURES.some((f) => f.key === key)) return;
    const nextState = !(await isFeatureEnabled(key));
    await setFeatureEnabled(key, nextState);
    await recordAdminAction(0, "feature.toggle", null, {
      feature: key,
      enabled: nextState,
      via: "web",
    });
    revalidatePath("/admin");
  }

  async function updateFeedbackAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const id = Number(formData.get("id"));
    const nextStatus = formData.get("next") === "pending" ? "pending" : "resolved";
    if (!Number.isSafeInteger(id) || id <= 0) return;

    await getDb()
      .update(feedback)
      .set(
        nextStatus === "resolved"
          ? { status: "resolved", handledBy: 0, handledAt: new Date() }
          : { status: "pending", handledBy: null, handledAt: null }
      )
      .where(eq(feedback.id, id));
    await recordAdminAction(
      0,
      nextStatus === "resolved" ? "feedback.resolve" : "feedback.reopen",
      id,
      { via: "web" }
    );
    revalidatePath("/admin");
  }

  async function resolveErrorAction(formData: FormData) {
    "use server";
    if (!(await isAdmin())) redirect("/admin/login");
    const mode = String(formData.get("mode") ?? "one");
    const db = getDb();

    if (mode === "all") {
      const rows = await db
        .update(operationalErrors)
        .set({ resolvedAt: new Date() })
        .where(isNull(operationalErrors.resolvedAt))
        .returning({ id: operationalErrors.id });
      if (rows.length > 0) {
        await recordAdminAction(0, "operational_errors.resolve_all", null, {
          resolved: rows.length,
          via: "web",
        });
      }
    } else if (mode === "cleanup") {
      const deleted = await db
        .delete(operationalErrors)
        .where(lt(operationalErrors.lastSeenAt, sql`now() - interval '30 days'`))
        .returning({ id: operationalErrors.id });
      await recordAdminAction(0, "operational_errors.cleanup", null, {
        deleted: deleted.length,
        via: "web",
      });
    } else {
      const id = Number(formData.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return;
      const rows = await db
        .update(operationalErrors)
        .set({ resolvedAt: new Date() })
        .where(and(eq(operationalErrors.id, id), isNull(operationalErrors.resolvedAt)))
        .returning({ id: operationalErrors.id });
      if (rows.length > 0) {
        await recordAdminAction(0, "operational_error.resolve", id, { via: "web" });
      }
    }
    revalidatePath("/admin");
  }

  async function logout() {
    "use server";
    await destroyAdminSession();
    redirect("/admin/login");
  }

  // ---------- Query Data ----------

  let stats: {
    total: number;
    active: number;
    pro: number;
    banned: number;
    pendingFeedback: number;
    openErrors: number;
  } | null = null;

  let maintenance = false;
  let features: Awaited<ReturnType<typeof getAllFeatureStates>> = [];
  let userRows: (typeof users.$inferSelect)[] = [];
  let adminMap = new Map<number, string>();
  let feedbackRows: (typeof feedback.$inferSelect)[] = [];
  let errorRows: (typeof operationalErrors.$inferSelect)[] = [];
  let auditRows: (typeof adminAuditLogs.$inferSelect)[] = [];
  let namesMap = new Map<number, string>();
  let matched = 0;
  let currentPage = 1;
  let totalPages = 1;

  try {
    await expireStaleBans();
    const db = getDb();

    const [[t], [a], [p], [b], [fb], [err], maint, featList, staff] = await Promise.all([
      db.select({ v: count() }).from(users),
      db
        .select({ v: count() })
        .from(users)
        .where(gt(users.lastSeenAt, sql`now() - interval '24 hours'`)),
      db.select({ v: count() }).from(users).where(gt(users.proUntil, sql`now()`)),
      db.select({ v: count() }).from(users).where(eq(users.isBanned, true)),
      db.select({ v: count() }).from(feedback).where(eq(feedback.status, "pending")),
      db.select({ v: count() }).from(operationalErrors).where(isNull(operationalErrors.resolvedAt)),
      getMaintenanceMode(),
      getAllFeatureStates(),
      listAdmins(),
    ]);

    stats = {
      total: t.v,
      active: a.v,
      pro: p.v,
      banned: b.v,
      pendingFeedback: fb.v,
      openErrors: err.v,
    };
    maintenance = maint;
    features = featList;
    for (const s of staff) adminMap.set(s.userId, s.title ?? "ادمین");

    if (tab === "users") {
      const normalized = cleanUserSearchTerm(q);
      const asId = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
      const conditions = [];

      if (normalized) {
        conditions.push(
          or(
            ilike(users.username, `%${escapeLike(normalized)}%`),
            ilike(users.firstName, `%${escapeLike(normalized)}%`),
            Number.isSafeInteger(asId) && asId > 0 ? eq(users.telegramId, asId) : undefined
          )
        );
      }
      if (filter === "active") {
        conditions.push(gt(users.lastSeenAt, sql`now() - interval '24 hours'`));
      } else if (filter === "pro") {
        conditions.push(gt(users.proUntil, sql`now()`));
      } else if (filter === "banned") {
        conditions.push(eq(users.isBanned, true));
      } else if (filter === "admins") {
        const ids = staff.map((s) => s.userId);
        const owner = ownerId();
        if (owner) ids.push(owner);
        conditions.push(ids.length > 0 ? inArray(users.telegramId, ids) : sql`false`);
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const [m] = await db.select({ v: count() }).from(users).where(where);
      matched = m.v;
      totalPages = Math.max(1, Math.ceil(matched / PAGE_SIZE));
      currentPage = Math.min(requestedPage, totalPages);

      const orderBy = filter === "new" ? desc(users.createdAt) : desc(users.lastSeenAt);
      userRows = await db
        .select()
        .from(users)
        .where(where)
        .orderBy(orderBy)
        .limit(PAGE_SIZE)
        .offset((currentPage - 1) * PAGE_SIZE);
    } else if (tab === "feedback") {
      const where = eq(feedback.status, statusParam);
      const [m] = await db.select({ v: count() }).from(feedback).where(where);
      matched = m.v;
      totalPages = Math.max(1, Math.ceil(matched / 20));
      currentPage = Math.min(requestedPage, totalPages);
      feedbackRows = await db
        .select()
        .from(feedback)
        .where(where)
        .orderBy(statusParam === "pending" ? feedback.id : desc(feedback.id))
        .limit(20)
        .offset((currentPage - 1) * 20);

      const uids = [...new Set(feedbackRows.map((r) => r.userId))];
      if (uids.length > 0) {
        const urows = await db
          .select({ id: users.telegramId, username: users.username, firstName: users.firstName })
          .from(users)
          .where(inArray(users.telegramId, uids));
        for (const u of urows) {
          namesMap.set(u.id, u.username ? `@${u.username}` : u.firstName ?? String(u.id));
        }
      }
    } else if (tab === "errors") {
      const where =
        statusParam === "resolved"
          ? isNotNull(operationalErrors.resolvedAt)
          : isNull(operationalErrors.resolvedAt);
      const [m] = await db.select({ v: count() }).from(operationalErrors).where(where);
      matched = m.v;
      totalPages = Math.max(1, Math.ceil(matched / 20));
      currentPage = Math.min(requestedPage, totalPages);
      errorRows = await db
        .select()
        .from(operationalErrors)
        .where(where)
        .orderBy(desc(operationalErrors.lastSeenAt))
        .limit(20)
        .offset((currentPage - 1) * 20);
    } else if (tab === "audit") {
      const [m] = await db.select({ v: count() }).from(adminAuditLogs);
      matched = m.v;
      totalPages = Math.max(1, Math.ceil(matched / 30));
      currentPage = Math.min(requestedPage, totalPages);
      auditRows = await db
        .select()
        .from(adminAuditLogs)
        .orderBy(desc(adminAuditLogs.id))
        .limit(30)
        .offset((currentPage - 1) * 30);

      const uids = [
        ...new Set(
          auditRows
            .flatMap((r) => [r.actorId, r.targetId ?? 0])
            .filter((id) => id > 0)
        ),
      ];
      if (uids.length > 0) {
        const urows = await db
          .select({ id: users.telegramId, username: users.username, firstName: users.firstName })
          .from(users)
          .where(inArray(users.telegramId, uids));
        for (const u of urows) {
          namesMap.set(u.id, u.username ? `@${u.username}` : u.firstName ?? String(u.id));
        }
      }
    }
  } catch (e) {
    console.error("Admin DB error:", e);
  }

  const buildHref = (overrides: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    const nextTab = overrides.tab ?? tab;
    if (nextTab !== "users") params.set("tab", nextTab);
    const nextQ = "q" in overrides ? overrides.q : tab === "users" ? q : undefined;
    if (nextQ) params.set("q", nextQ);
    const nextFilter =
      "filter" in overrides ? overrides.filter : nextTab === "users" ? filter : undefined;
    if (nextFilter && nextFilter !== "all") params.set("filter", nextFilter);
    const nextStatus = "status" in overrides ? overrides.status : undefined;
    if (nextStatus && nextStatus !== "pending") params.set("status", nextStatus);
    const nextPage = overrides.page;
    if (nextPage && nextPage !== "1") params.set("page", nextPage);
    const qs = params.toString();
    return qs ? `/admin?${qs}` : "/admin";
  };

  const now = Date.now();

  return (
    <main className={styles.shell}>
      <header className={styles.topbar}>
        <div>
          <h1 className={styles.brandTitle}>⚙️ پنل مدیریت ربات</h1>
          <p className={styles.brandSub}>
            مدیریت سریع کاربران، اشتراک‌ها، قابلیت‌ها، بازخوردها و پایش خطاها
          </p>
        </div>
        <div className={styles.actionsCell}>
          <a href="/admin" className={styles.btn}>
            🔄 تازه‌سازی
          </a>
          <form action={logout} className={styles.inlineForm}>
            <button type="submit" className={styles.btnDanger}>
              خروج از حساب
            </button>
          </form>
        </div>
      </header>

      {stats ? (
        <>
          <section className={styles.statsGrid}>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>👥 کل کاربران</div>
              <div className={styles.statValue}>{stats.total.toLocaleString("fa-IR")}</div>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>🟢 فعال ۲۴ ساعت اخیر</div>
              <div className={styles.statValue}>{stats.active.toLocaleString("fa-IR")}</div>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>💎 اشتراک Pro فعال</div>
              <div className={styles.statValue}>{stats.pro.toLocaleString("fa-IR")}</div>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>⛔️ کاربران مسدود</div>
              <div className={styles.statValue}>{stats.banned.toLocaleString("fa-IR")}</div>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>📮 بازخورد در انتظار</div>
              <div className={styles.statValue}>{stats.pendingFeedback.toLocaleString("fa-IR")}</div>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statLabel}>🚨 خطاهای باز</div>
              <div className={styles.statValue}>{stats.openErrors.toLocaleString("fa-IR")}</div>
            </div>
          </section>

          <section className={styles.controlsCard}>
            <span className={styles.controlsLabel}>⚡ کنترل سریع سرویس:</span>
            <form action={toggleMaintenanceAction} className={styles.inlineForm}>
              <button
                type="submit"
                className={maintenance ? styles.btnDanger : styles.btnSuccess}
              >
                {maintenance ? "🛠 تعمیرات: فعال (خاموش کن)" : "🟢 وضعیت ربات: عادی (تعمیرات)"}
              </button>
            </form>
            {features.map((f) => (
              <form key={f.key} action={toggleFeatureAction} className={styles.inlineForm}>
                <input type="hidden" name="feature" value={f.key} />
                <button
                  type="submit"
                  className={f.enabled ? styles.btn : styles.btnDanger}
                  title="کلیک برای تغییر وضعیت قابلیت"
                >
                  {f.enabled ? "✅" : "⏸"} {f.emoji} {f.label}
                </button>
              </form>
            ))}
          </section>
        </>
      ) : (
        <div className={styles.alertBox}>
          ⚠️ اتصال به دیتابیس برقرار نیست؛ متغیر <code>DATABASE_URL</code> را بررسی کنید.
        </div>
      )}

      <nav className={styles.tabs}>
        <a
          href={buildHref({ tab: "users", page: "1", status: undefined })}
          className={`${styles.tab} ${tab === "users" ? styles.tabActive : ""}`}
        >
          👥 کاربران
        </a>
        <a
          href={buildHref({ tab: "feedback", q: undefined, filter: undefined, page: "1" })}
          className={`${styles.tab} ${tab === "feedback" ? styles.tabActive : ""}`}
        >
          📮 بازخوردها {stats && stats.pendingFeedback > 0 ? `(${stats.pendingFeedback})` : ""}
        </a>
        <a
          href={buildHref({ tab: "errors", q: undefined, filter: undefined, page: "1" })}
          className={`${styles.tab} ${tab === "errors" ? styles.tabActive : ""}`}
        >
          🚨 خطاهای مهم {stats && stats.openErrors > 0 ? `(${stats.openErrors})` : ""}
        </a>
        <a
          href={buildHref({ tab: "audit", q: undefined, filter: undefined, page: "1", status: undefined })}
          className={`${styles.tab} ${tab === "audit" ? styles.tabActive : ""}`}
        >
          🧾 گزارش اقدامات
        </a>
      </nav>

      {/* ==================== TAB: USERS ==================== */}
      {tab === "users" && (
        <section className={styles.panelCard}>
          <div className={styles.toolbar}>
            <form method="GET" action="/admin" className={styles.searchForm}>
              {filter !== "all" && <input type="hidden" name="filter" value={filter} />}
              <input
                name="q"
                defaultValue={q}
                placeholder="جستجوی سریع: آیدی عددی، @یوزرنیم یا نام کاربر…"
                className={styles.searchInput}
              />
              <button type="submit" className={styles.btnPrimary}>
                🔎 جستجو
              </button>
              {(q || filter !== "all") && (
                <a href="/admin" className={styles.btn}>
                  🧹 پاک‌کردن فیلتر
                </a>
              )}
            </form>
          </div>

          <div className={styles.filterRow}>
            {USER_FILTERS.map((f) => (
              <a
                key={f.key}
                href={buildHref({ filter: f.key, page: "1" })}
                className={`${styles.pill} ${filter === f.key ? styles.pillActive : ""}`}
              >
                {f.label}
              </a>
            ))}
          </div>

          {userRows.length === 0 ? (
            <div className={styles.emptyState}>کاربری با این مشخصات پیدا نشد.</div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>شناسه و نقش</th>
                    <th>نام و یوزرنیم</th>
                    <th>آخرین فعالیت</th>
                    <th>وضعیت</th>
                    <th>اشتراک Pro</th>
                    <th>عملیات اشتراک و سهمیه</th>
                    <th>مسدودسازی</th>
                  </tr>
                </thead>
                <tbody>
                  {userRows.map((u) => {
                    const userIsOwner = isOwner(u.telegramId);
                    const adminTitle = adminMap.get(u.telegramId);
                    const userIsAdmin = userIsOwner || Boolean(adminTitle);
                    const activelyBanned = isUserActivelyBanned(u, u.telegramId);
                    const isPro = !!u.proUntil && u.proUntil.getTime() > now;

                    return (
                      <tr key={u.telegramId}>
                        <td>
                          <span className={styles.code}>{u.telegramId}</span>
                          {userIsOwner ? (
                            <span className={styles.badgeRole}>👑 مالک</span>
                          ) : adminTitle ? (
                            <span className={styles.badgeRole}>🛡 {adminTitle}</span>
                          ) : null}
                        </td>
                        <td>
                          <div>{u.firstName ?? "—"}</div>
                          <div style={{ fontSize: "0.8rem", color: "#64748b", direction: "ltr", textAlign: "right" }}>
                            {u.username ? `@${u.username}` : ""}
                          </div>
                        </td>
                        <td>{formatFaDateTime(u.lastSeenAt)}</td>
                        <td>
                          {activelyBanned ? (
                            <span className={styles.badgeDanger}>
                              ⛔️ مسدود{" "}
                              {u.banUntil ? `(تا ${formatFaDate(u.banUntil)})` : "(دائمی)"}
                            </span>
                          ) : (
                            <span className={styles.badgeOk}>✅ فعال</span>
                          )}
                        </td>
                        <td>
                          {isPro && u.proUntil ? (
                            <span className={styles.badgePro}>
                              💎 تا {formatFaDate(u.proUntil)}
                            </span>
                          ) : (
                            <span style={{ color: "#94a3b8" }}>—</span>
                          )}
                        </td>
                        <td>
                          <div className={styles.actionsCell}>
                            <form action={setProAction} className={styles.inlineForm}>
                              <input type="hidden" name="id" value={u.telegramId} />
                              <input type="hidden" name="days" value="7" />
                              <button type="submit" className={styles.btn}>
                                +۷ روز
                              </button>
                            </form>
                            <form action={setProAction} className={styles.inlineForm}>
                              <input type="hidden" name="id" value={u.telegramId} />
                              <input type="hidden" name="days" value="30" />
                              <button type="submit" className={styles.btn}>
                                +۳۰ روز
                              </button>
                            </form>
                            {isPro && (
                              <form action={setProAction} className={styles.inlineForm}>
                                <input type="hidden" name="id" value={u.telegramId} />
                                <input type="hidden" name="days" value="0" />
                                <button type="submit" className={styles.btnDanger}>
                                  لغو Pro
                                </button>
                              </form>
                            )}
                            <form action={resetQuotaAction} className={styles.inlineForm}>
                              <input type="hidden" name="id" value={u.telegramId} />
                              <button type="submit" className={styles.btn} title="ریست سهمیه امروز">
                                🔄 سهمیه
                              </button>
                            </form>
                          </div>
                        </td>
                        <td>
                          {userIsAdmin ? (
                            <span style={{ fontSize: "0.78rem", color: "#64748b" }}>
                              محافظت‌شده (ادمین)
                            </span>
                          ) : activelyBanned ? (
                            <form action={setBanAction} className={styles.inlineForm}>
                              <input type="hidden" name="id" value={u.telegramId} />
                              <input type="hidden" name="mode" value="unban" />
                              <button type="submit" className={styles.btnSuccess}>
                                ✅ رفع مسدودی
                              </button>
                            </form>
                          ) : (
                            <div className={styles.actionsCell}>
                              <form action={setBanAction} className={styles.inlineForm}>
                                <input type="hidden" name="id" value={u.telegramId} />
                                <input type="hidden" name="mode" value="ban" />
                                <input type="hidden" name="hours" value="24" />
                                <button type="submit" className={styles.btnDanger}>
                                  ۲۴س
                                </button>
                              </form>
                              <form action={setBanAction} className={styles.inlineForm}>
                                <input type="hidden" name="id" value={u.telegramId} />
                                <input type="hidden" name="mode" value="ban" />
                                <input type="hidden" name="hours" value="168" />
                                <button type="submit" className={styles.btnDanger}>
                                  ۷ روز
                                </button>
                              </form>
                              <form action={setBanAction} className={styles.inlineForm}>
                                <input type="hidden" name="id" value={u.telegramId} />
                                <input type="hidden" name="mode" value="ban" />
                                <input type="hidden" name="hours" value="0" />
                                <button type="submit" className={styles.btnDanger}>
                                  دائمی
                                </button>
                              </form>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className={styles.pagination}>
            <div>
              نمایش صفحه {currentPage.toLocaleString("fa-IR")} از{" "}
              {totalPages.toLocaleString("fa-IR")} ({matched.toLocaleString("fa-IR")} کاربر)
            </div>
            <div className={styles.actionsCell}>
              {currentPage > 1 && (
                <a href={buildHref({ page: String(currentPage - 1) })} className={styles.btn}>
                  « صفحه قبل
                </a>
              )}
              {currentPage < totalPages && (
                <a href={buildHref({ page: String(currentPage + 1) })} className={styles.btn}>
                  صفحه بعد »
                </a>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ==================== TAB: FEEDBACK ==================== */}
      {tab === "feedback" && (
        <section className={styles.panelCard}>
          <div className={styles.filterRow}>
            <a
              href={buildHref({ tab: "feedback", status: "pending", page: "1" })}
              className={`${styles.pill} ${statusParam === "pending" ? styles.pillActive : ""}`}
            >
              ⏳ در انتظار بررسی
            </a>
            <a
              href={buildHref({ tab: "feedback", status: "resolved", page: "1" })}
              className={`${styles.pill} ${statusParam === "resolved" ? styles.pillActive : ""}`}
            >
              ✅ بررسی‌شده
            </a>
          </div>

          {feedbackRows.length === 0 ? (
            <div className={styles.emptyState}>موردی در این بخش وجود ندارد.</div>
          ) : (
            <div className={styles.listStack}>
              {feedbackRows.map((item) => (
                <div key={item.id} className={styles.itemCard}>
                  <div className={styles.itemHeader}>
                    <div>
                      <strong>#{item.id}</strong> · کاربر:{" "}
                      <a
                        href={`/admin?q=${item.userId}`}
                        className={styles.code}
                        title="مشاهده در فهرست کاربران"
                      >
                        {namesMap.get(item.userId) ?? item.userId} ({item.userId})
                      </a>{" "}
                      · {formatFaDateTime(item.createdAt)}
                    </div>
                    <form action={updateFeedbackAction} className={styles.inlineForm}>
                      <input type="hidden" name="id" value={item.id} />
                      <input
                        type="hidden"
                        name="next"
                        value={item.status === "pending" ? "resolved" : "pending"}
                      />
                      <button
                        type="submit"
                        className={item.status === "pending" ? styles.btnSuccess : styles.btn}
                      >
                        {item.status === "pending" ? "✅ علامت به‌عنوان بررسی‌شده" : "↩️ بازگشایی"}
                      </button>
                    </form>
                  </div>
                  <p className={styles.itemBody}>{item.message}</p>
                </div>
              ))}
            </div>
          )}

          <div className={styles.pagination}>
            <div>
              صفحه {currentPage.toLocaleString("fa-IR")} از {totalPages.toLocaleString("fa-IR")} (
              {matched.toLocaleString("fa-IR")} مورد)
            </div>
            <div className={styles.actionsCell}>
              {currentPage > 1 && (
                <a
                  href={buildHref({ tab: "feedback", status: statusParam, page: String(currentPage - 1) })}
                  className={styles.btn}
                >
                  « قبلی
                </a>
              )}
              {currentPage < totalPages && (
                <a
                  href={buildHref({ tab: "feedback", status: statusParam, page: String(currentPage + 1) })}
                  className={styles.btn}
                >
                  بعدی »
                </a>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ==================== TAB: ERRORS ==================== */}
      {tab === "errors" && (
        <section className={styles.panelCard}>
          <div className={styles.toolbar}>
            <div className={styles.filterRow} style={{ marginBottom: 0 }}>
              <a
                href={buildHref({ tab: "errors", status: "pending", page: "1" })}
                className={`${styles.pill} ${statusParam === "pending" ? styles.pillActive : ""}`}
              >
                🔴 حل‌نشده
              </a>
              <a
                href={buildHref({ tab: "errors", status: "resolved", page: "1" })}
                className={`${styles.pill} ${statusParam === "resolved" ? styles.pillActive : ""}`}
              >
                ✅ حل‌شده
              </a>
            </div>
            <div className={styles.actionsCell}>
              {statusParam === "pending" && errorRows.length > 0 && (
                <form action={resolveErrorAction} className={styles.inlineForm}>
                  <input type="hidden" name="mode" value="all" />
                  <button type="submit" className={styles.btnSuccess}>
                    ✅ بستن همهٔ خطاهای باز
                  </button>
                </form>
              )}
              <form action={resolveErrorAction} className={styles.inlineForm}>
                <input type="hidden" name="mode" value="cleanup" />
                <button type="submit" className={styles.btn}>
                  🧹 پاک‌سازی قدیمی‌تر از ۳۰ روز
                </button>
              </form>
            </div>
          </div>

          {errorRows.length === 0 ? (
            <div className={styles.emptyState}>✅ هیچ خطایی در این فهرست ثبت نشده است.</div>
          ) : (
            <div className={styles.listStack}>
              {errorRows.map((err) => (
                <div key={err.id} className={styles.itemCard}>
                  <div className={styles.itemHeader}>
                    <div>
                      <span className={styles.code}>{err.source}</span> ·{" "}
                      <span className={styles.badgeWarn}>{err.occurrences} بار تکرار</span> · آخرین
                      رخداد: {formatFaDateTime(err.lastSeenAt)}
                    </div>
                    {!err.resolvedAt && (
                      <form action={resolveErrorAction} className={styles.inlineForm}>
                        <input type="hidden" name="mode" value="one" />
                        <input type="hidden" name="id" value={err.id} />
                        <button type="submit" className={styles.btnSuccess}>
                          ✅ حل شد
                        </button>
                      </form>
                    )}
                  </div>
                  <p className={styles.itemBody}>{err.message}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* ==================== TAB: AUDIT ==================== */}
      {tab === "audit" && (
        <section className={styles.panelCard}>
          {auditRows.length === 0 ? (
            <div className={styles.emptyState}>هنوز گزارشی ثبت نشده است.</div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>شرح اقدام</th>
                    <th>انجام‌دهنده</th>
                    <th>هدف</th>
                    <th>زمان</th>
                  </tr>
                </thead>
                <tbody>
                  {auditRows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.id}</td>
                      <td>
                        <strong>{formatAuditAction(row.action, row.details)}</strong>
                      </td>
                      <td>
                        {row.actorId === 0 ? (
                          <span className={styles.badgeRole}>پنل وب</span>
                        ) : (
                          <span className={styles.code}>
                            {namesMap.get(row.actorId) ?? row.actorId}
                          </span>
                        )}
                      </td>
                      <td>
                        {row.targetId ? (
                          <a href={`/admin?q=${row.targetId}`} className={styles.code}>
                            {namesMap.get(row.targetId) ?? row.targetId} ({row.targetId})
                          </a>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>{formatFaDateTime(row.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className={styles.pagination}>
            <div>
              صفحه {currentPage.toLocaleString("fa-IR")} از {totalPages.toLocaleString("fa-IR")} (
              {matched.toLocaleString("fa-IR")} رکورد)
            </div>
            <div className={styles.actionsCell}>
              {currentPage > 1 && (
                <a
                  href={buildHref({ tab: "audit", page: String(currentPage - 1) })}
                  className={styles.btn}
                >
                  « قبلی
                </a>
              )}
              {currentPage < totalPages && (
                <a
                  href={buildHref({ tab: "audit", page: String(currentPage + 1) })}
                  className={styles.btn}
                >
                  بعدی »
                </a>
              )}
            </div>
          </div>
        </section>
      )}
    </main>
  );
}
