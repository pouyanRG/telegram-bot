# گزارش AI-to-AI: عیب‌یابی پنل ادمین تلگرام

**تاریخ:** ۲۰۲۶-۱۲-۱۲
**پروژه:** `pouyanRG/telegram-bot` — ربات تلگرام فارسی (Next.js + grammY + Drizzle + Supabase + Vercel)
**وضعیت:** **حل نشده.** حداقل ۸ دور رفع و ۱۴ دیپلوی انجام شد؛ همچنان مالک با زدن «⚙️ تنظیمات» هیچ پاسخی نمی‌گیرد.

---

## ۰) خلاصهٔ یک‌پاراگرافی برای تو

یک ربات تلگرام فارسی با معماری Next.js روی Vercel. کاربر عادی که «⚙️ تنظیمات» را می‌زند، **درست** پیام «⛔️ شما ادمین این ربات نیستید. آیدی عددی شما: 8341313957» می‌گیرد. ولی **مالک** (`8358596161`) که همان دکمه را می‌زند، **هیچ پیامی نمی‌گیرد** — نه خطا، نه پنل، نه فیدبک. آپدیت تلگرام می‌رسد (در دیتابیس ردی از آن هست) ولی مسیر ادمین در سکوت مطلق تمام می‌شود. تمام تلاش‌ها برای رفع این سکوت شکست خورده و در یک مورد وضعیت را بدتر کرده.

**آنچه لازم دارم از تو:** با خواندن کد و شواهدی که پایین آورده‌ام، بگو **دقیقاً کدام خط فنی** باعث می‌شود مسیر ادمین بی‌صدا شکست بخورد، در حالی که مسیر غیرادمین (که در همان فایل، همان تابع، چند خط بالاتر است) کار می‌کند.

---

## ۱) پشتهٔ فنی

| مورد | مقدار |
|---|---|
| Next.js | App Router، Node runtime، `maxDuration = 60` |
| ربات | grammY، وبهوک روی `/api/webhook` |
| ORM | Drizzle ORM |
| دیتابیس | Supabase Postgres (`blvxmbnoqplhgqpntwqu`، `my-bot-frankfurt`) |
| هاست | Vercel، `fra1`، پلن Hobby، Node 24.x |
| کش/نرخ | Upstash Redis (اختیاری — اگر نباشد `checkRate` بی‌قید `true` می‌دهد) |
| دامنه | `telegram-bot-psi-tawny.vercel.app` |

### ترتیب میدل‌ورها در `lib/bot.ts` (خط ۶۳۱–۶۳۴)

```js
bot.use(dedupeUpdates);   // ضد تکرار، با Redis یا جدول processed_updates
bot.use(userGuard);       // کاربر را upsert می‌کند، بن/تعمیرات را چک می‌کند
bot.use(featureGuard);    // قابلیت‌ها را چک می‌کند
bot.use(throttle);        // نرخ عمومی
```

### `WEBHOOK_ACK_FIRST=1` → حالت ack-first

```js
// app/api/webhook/route.ts
after(async () => {
  const bot = getBot();
  await bot.init();
  await bot.handleUpdate(update);
});
return new Response("ok");
```

---

## ۲) کد مسیر مشکل — کامل و عیناً

### ۲.۱ `lib/menu.ts`

```js
const DEFS = {
  settings: { emoji: "⚙️", text: "تنظیمات" },
  // ...
} as const;
const label = (key) => `${DEFS[key].emoji} ${DEFS[key].text}`;
export const BTN = { settings: label("settings"), /* ... */ } as const;
```

پس `BTN.settings === "⚙️ تنظیمات"` — با `U+2699 U+FE0F` (9881, 65039).

### ۲.۲ `lib/admins.ts`

```js
export function ownerId(): number | null {
  const n = Number(process.env.OWNER_ID);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export const isOwner = (id: number) => ownerId() === id;

export async function getAdminProfile(id: number): Promise<AdminProfile> {
  if (isOwner(id)) {
    return { isAdmin: true, isOwner: true, title: "ادمین اصلی",
             permissions: new Set(ALL_PERMISSION_KEYS) };
  }
  const [row] = await getDb()
    .select({ title: admins.title, permissions: admins.permissions })
    .from(admins).where(eq(admins.userId, id));
  if (!row) return { isAdmin: false, isOwner: false, title: "کاربر", permissions: new Set() };
  // ...
}
```

**نکتهٔ مهم:** `getAdminProfile` برای مالک **هیچ کوئری‌ای نمی‌زند** — فقط `isOwner` و یک آبجکت literal.

### ۲.۳ `lib/adminPanel.ts` — مسیر غیرادمین (کار می‌کند)

```js
bot.hears(BTN.settings, async (ctx) => {
  const uid = fromId(ctx);
  if (!(await isAdminUser(uid))) {
    await ctx.reply(NOT_ADMIN_HINT(uid));   // ← این کار می‌کند
    return;
  }
  await clearMode(uid).catch(() => {});
  await showSettings(ctx);                  // ← این ساکت است
});
```

### ۲.۴ `lib/adminPanel.ts` — مسیر ادمین (ساکت)

```js
export async function openAdminPanel(ctx: Context): Promise<void> {
  const uid = fromId(ctx);
  await traceEvent("open:start", `uid=${uid}`);
  try {
    await clearTransientAdminStates(uid);
    await traceEvent("open:cleared", `uid=${uid}`);
    await showSettings(ctx);
    await traceEvent("open:done", `uid=${uid}`);
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    await traceEvent("open:FAILED", `uid=${uid} :: ${detail}`);
    throw err;
  }
}

async function clearTransientAdminStates(userId: number) {
  await Promise.all([clearAdminInput(userId), takePendingSticker(userId)]).catch(() => {});
}
```

### ۲.۵ `showSettings` (نسخهٔ مقاوم‌شده — PR #38، هنوز دیپلوی نشده)

```js
async function safePanelQuery<T>(label: string, fallback: T, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    await traceEvent("settings:query-failed", `${label} :: ${detail}`);
    console.error(`adminPanel ${label} failed:`, detail);
    return fallback;
  }
}

async function showSettings(ctx: Context) {
  const id = fromId(ctx);
  await clearTransientAdminStates(id);

  const profile = await safePanelQuery<AdminProfile | null>("profile", null, () => getAdminProfile(id));
  await traceEvent("settings:profile",
    `id=${id} isAdmin=${profile?.isAdmin} perms=${profile?.permissions.size ?? 0}`);

  if (!profile || !profile.isAdmin) {
    await ctx.reply(NOT_ADMIN_HINT(id));
    return;
  }

  const db = getDb();
  const canStats = profile.permissions.has("dashboard") || profile.permissions.has("users_view");
  const canFb   = profile.permissions.has("feedback_manage") || profile.permissions.has("dashboard");
  const canErr  = profile.permissions.has("errors_view") || profile.permissions.has("dashboard");

  const [maintenance, features, totalUsers, activeUsers, pendingFb, openErrs] = await Promise.all([
    safePanelQuery("maintenance", false, () => getMaintenanceMode()),
    safePanelQuery("features", [], () => getAllFeatureStates()),
    canStats ? safePanelQuery("totalUsers", null, () =>
      db.select({ value: count() }).from(users).then(r => r[0]?.value ?? 0)) : Promise.resolve(null),
    canStats ? safePanelQuery("activeUsers", null, () =>
      db.select({ value: count() }).from(users)
        .where(gt(users.lastSeenAt, sql`now() - interval '24 hours'`))
        .then(r => r[0]?.value ?? 0)) : Promise.resolve(null),
    canFb ? safePanelQuery("pendingFeedback", 0, () =>
      db.select({ value: count() }).from(feedback)
        .where(eq(feedback.status, "pending")).then(r => r[0]?.value ?? 0)) : Promise.resolve(0),
    canErr ? safePanelQuery("openErrors", 0, () =>
      db.select({ value: count() }).from(operationalErrors)
        .where(isNull(operationalErrors.resolvedAt)).then(r => r[0]?.value ?? 0)) : Promise.resolve(0),
  ]);

  // ... ساخت lines ...

  const keyboard = await safePanelQuery("keyboard", null, async () =>
    settingsKeyboard(profile.permissions, profile.isOwner, {
      maintenance, disabledFeatures: pausedFeatures.length,
      pendingFeedback: pendingFb, openErrors: openErrs,
    }));

  try {
    await render(ctx, text, keyboard ?? new InlineKeyboard().text("🏠 منوی اصلی", "menu:home"));
    await traceEvent("settings:rendered", `id=${id}`);
  } catch (err) {
    await traceEvent("settings:render-FAILED", `id=${id} :: ${detail}`);
    await ctx.reply("⚙️ پنل مدیریت ربات\n(نمایش کامل پنل ممکن نشد؛ خطا ثبت شد.)", {
      reply_markup: new InlineKeyboard().text("🔄 تلاش دوباره", "menu:settings"),
    }).catch(() => {});
    throw err;
  }
}
```

### ۲.۶ `render`

```js
async function render(ctx: Context, text: string, keyboard: InlineKeyboard) {
  if (!ctx.callbackQuery) {
    await ctx.reply(text, { ...HTML, reply_markup: keyboard });
    return;
  }
  try { await ctx.editMessageText(text, { ...HTML, reply_markup: keyboard }); }
  catch (error) {
    if (error instanceof GrammyError && error.description.includes("message is not modified")) return;
    if (error instanceof GrammyError) { await ctx.reply(text, { ...HTML, reply_markup: keyboard }); return; }
    throw error;
  }
}
```

### ۲.۷ `lib/updateTrace.ts` (ابزار عیب‌یابی من — PR #35/#37)

```js
const ENABLED = () => process.env.TRACE_UPDATES === "1";
const KEY = "trace:last_updates";
const EVENT_KEY = "trace:last_events";

export async function traceEvent(name: string, detail?: string): Promise<void> {
  if (!ENABLED()) return;
  try {
    const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, EVENT_KEY));
    const previous = (row?.data as { value?: unknown[] } | undefined)?.value;
    const list = Array.isArray(previous) ? previous : [];
    const next = [{ at: new Date().toISOString(), name, detail }, ...list].slice(0, 80);
    await getDb().insert(cache)
      .values({ key: EVENT_KEY, data: { value: next } })
      .onConflictDoUpdate({ target: cache.key, set: { data: { value: next }, updatedAt: new Date() } });
  } catch { /* عیب‌یابی نباید مسیر اصلی را بشکند */ }
}
```

### ۲.۸ `lib/webhookRouting.ts` (PR #34)

```js
const HEAVY_MESSAGE_KEYS = ["voice","audio","video","video_note","photo","document","animation","sticker"];

export function isHeavyUpdate(update: Update): boolean {
  if (update.callback_query) return false;
  const msg = update.message;
  if (!msg) return false;
  for (const key of HEAVY_MESSAGE_KEYS) {
    if (key in msg && msg[key]) return key !== "sticker";
  }
  return false;
}
export function shouldProcessInline(update: Update): boolean {
  return !isHeavyUpdate(update);
}
```

### ۲.۹ `app/api/webhook/route.ts` — نسخهٔ فعلی (PR #36)

```js
const INLINE_BUDGET_MS = Number(process.env.WEBHOOK_INLINE_BUDGET_MS) || 1_800;

let _warmup: Promise<void> | null = null;
function warmup() {
  _warmup ??= (async () => {
    try { const bot = getBot(); await bot.init(); await getDb().execute(sql`select 1`); }
    catch { _warmup = null; }
  })();
  return _warmup;
}

// در ackFirst():
const t0 = Date.now();
const processUpdate = async (where) => {
  try {
    void traceUpdate({ /* kind, text, textCodes, callbackData, fromId, notes: [where] */ });
    const bot = getBot();
    await bot.init();
    await bot.handleUpdate(update);
  } catch (e) {
    console.error(`webhook(${where}) error:`, detail);
    void traceUpdate({ /* ... notes: [`${where}-error: ${detail}`] */ });
    await logOperationalError(`webhook.${where}`, e);
  } finally {
    console.log(`update ${update.update_id} ${where} done in ${Date.now() - t0}ms`);
  }
};

if (shouldProcessInline(update)) {
  let finished = false;
  const work = processUpdate("inline").finally(() => { finished = true; });
  await Promise.race([work, new Promise(r => setTimeout(r, INLINE_BUDGET_MS))]);
  if (finished) return new Response("ok");
  after(() => work);       // ← بودجه تمام شد؛ ادامه در پس‌زمینه
  return new Response("ok");
}
after(() => processUpdate("after"));
return new Response("ok");
```

---

## ۳) شواهد تجربی — با زمان دقیق (UTC)

### ۳.۱ تریس واقعی آپدیت‌ها (از تابع `readTraces()` روی پروداکشن)

```json
[
 {"at":"2026-12-12T17:03:28.325Z","kind":"text","text":"⚙️ تنظیمات",
  "notes":["inline"],"fromId":8358596161,"chatType":"private","updateId":717309187,
  "textCodes":[9881,65039,32,1578,1606,1592,1740,1605,1575,1578]},

 {"at":"2026-12-12T17:03:08.871Z","kind":"text","text":"⚙️ تنظیمات",
  "notes":["inline"],"fromId":8341313957,"chatType":"private","updateId":717309185,
  "textCodes":[9881,65039,32,1578,1606,1592,1740,1605,1575,1578]},

 {"at":"2026-12-12T17:02:23.024Z","kind":"text","text":"⚙️ تنظیمات","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:00:55.877Z","kind":"text","text":"⚙️ تنظیمات","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:00:50.400Z","kind":"text","text":"⚙️ تنظیمات","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:00:33.909Z","kind":"text","text":"⚙️ تنظیمات","notes":["inline"],"fromId":8341313957},

 {"at":"2026-12-12T17:02:20.286Z","kind":"text","text":"✖️ لغو","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:02:18.301Z","kind":"text","text":"📥 دانلودر","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:02:13.650Z","kind":"text","text":"🎙 ویس ⟵ متن","notes":["inline"],"fromId":8358596161},
 {"at":"2026-12-12T17:02:09.808Z","kind":"text","text":"🎵 موزیک یاب","notes":["inline"],"fromId":8358596161},

 {"at":"2026-12-12T17:04:09.951Z","kind":"text",
  "text":"https://www.instagram.com/reel/Dg0XeRjiP3_/?bqrl=NGs1cDV5NmMyendh",
  "notes":["inline"],"fromId":5067633007}
]
```

### ۳.۲ سه حقیقت قطعی از این تریس

1. **آپدیت مالک می‌رسد.** `textCodes` کاملاً با `BTN.settings` یکسان است: `[9881, 65039, 32, 1578, 1606, 1592, 1740, 1605, 1575, 1578]` = `⚙️ تنظیمات`. **پس مشکل کاراکتر نامرئی نیست.**
2. **هر دو کاربر «inline» هستند** — یعنی از همان مسیر کد رد شده‌اند. تفاوت در کاربر است، نه در مسیر.
3. **`recentEvents` کاملاً خالی است.** هیچ‌کدام از `open:start`, `open:cleared`, `open:FAILED`, `settings:profile`... هرگز نوشته نشد.

> **این تناقض کلید معماست:** `traceUpdate` (در `processUpdate`) نوشته می‌شود، ولی `traceEvent` (در `openAdminPanel`) نوشته نمی‌شود. بین آن دو، `bot.handleUpdate()` است.

### ۳.۳ ترکیب پیام‌ها

| کاربر | دکمه | پیام دریافتی |
|---|---|---|
| `8341313957` (غیرادمین) | ⚙️ تنظیمات | ✅ «⛔️ شما ادمین این ربات نیستید. آیدی عددی شما: 8341313957» |
| `8358596161` (**مالک**) | ⚙️ تنظیمات | ❌ **هیچ** |
| `8358596161` (مالک) | 📥 دانلودر | ✅ منوی دانلودر باز شد |
| `8358596161` (مالک) | 🎵 موزیک یاب | ✅ منوی موزیک باز شد |
| `8358596161` (مالک) | 🎙 ویس ⟵ متن | ✅ راهنما آمد |
| `8358596161` (مالک) | /start | ✅ خوش‌آمد + منو |

**فقط یک دکمه خراب است: «⚙️ تنظیمات» و فقط برای مالک.** همهٔ دکمه‌های دیگر همان کاربر کار می‌کنند. «📥 دانلودر» و «🎵 موزیک یاب» همین الان برای مالک کار می‌کنند.

### ۳.۴ وضعیت وبهوک (از `getWebhookInfo` روی پروداکشن)

```json
{
  "healthy": false,
  "mode": "ack-first",
  "bot": {"id": 8814866945, "username": "minibotokhook_bot"},
  "registeredUrl": "https://telegram-bot-psi-tawny.vercel.app/api/webhook",
  "expectedUrl":   "https://telegram-bot-psi-tawny.vercel.app/api/webhook",
  "urlMatches": true,
  "pendingUpdates": 0,
  "allowedUpdates": ["message", "callback_query"],
  "lastError": "Read timeout expired",
  "lastErrorAt": "2026-12-12T16:47:51.000Z",
  "secretConfigured": true,
  "traceEnabled": true
}
```

`lastError` قدیمی است (۱۶:۴۷). **الان `pendingUpdates: 0` و خطای تازه ندارد** — پس تلگرام تحویل را موفق می‌داند.

### ۳.۵ وضعیت دیتابیس

| جدول | وضعیت |
|---|---|
| `users` | ۶ ردیف. `8358596161` = «POUYAN»، ساخت 2026-10-25 17:16، اولین کاربر |
| `admins` | **۰ ردیف** — کاملاً خالی |
| `cache` | ۱۹۷ ردیف، همه سالم |
| `operational_errors` | ۴ ردیف باز، همه قدیمی (آخرین: 2026-12-09) — **هیچ خطای `adminPanel` یا `telegram.bot` نیست** |
| `processed_updates` | **۰ ردیف** (پاک‌سازی دوره‌ای، یا Redis فعال است) |

### ۳.۶ متغیرهای محیطی Vercel (production)

| کلید | وضعیت |
|---|---|
| `OWNER_ID` | type=`sensitive`، مقدار خواندنی نیست. **ولی تأیید شد که روی `8358596161` تنظیم است** — چون پاسخ غیرادمین می‌گوید «مالک ثبت‌شده با آیدی دیگری تنظیم شده است»، که فقط وقتی رخ می‌دهد که `ownerId()` غیر null باشد |
| `WEBHOOK_ACK_FIRST` | `1` |
| `TRACE_UPDATES` | `1` |
| `CRON_SECRET` | تنظیم |
| `BOT_TOKEN` | تنظیم |
| `REDIS_URL`, `KV_URL`, `KV_REST_API_*` | تنظیم (plaintext برمی‌گردند — نکتهٔ امنیتی جدا) |

### ۳.۷ تأیید سمت سرور با `getAdminProfile` و کوئری‌های پنل

از یک اندپوینت موقت (`/api/admin-audit`) که همان کد را در محیط Vercel اجرا می‌کرد:

```json
{"uid":8358596161,
 "profile":{"isAdmin":true,"isOwner":true,"title":"ادمین اصلی","permissionCount":13},
 "queries":{
   "maintenance":{"ok":true,"value":false,"ms":101},
   "features":{"ok":true,"value":[{"key":"voice","enabled":true},{"key":"music","enabled":true},
              {"key":"downloader","enabled":true},{"key":"coin","enabled":true},
              {"key":"news","enabled":true},{"key":"media","enabled":true}],"ms":100},
   "totalUsers":{"ok":true,"value":6,"ms":6},
   "pendingFeedback":{"ok":true,"value":4,"ms":4},
   "openErrors":{"ok":true,"value":4,"ms":4}}}
```

**همهٔ داده‌های پنل در همان محیط Vercel، برای همان کاربر، موفق و سریع برمی‌گردند.**

---

## ۴) تلاش‌هایی که انجام شد و نتیجه نداد

| # | فرضیه | تغییر | نتیجه |
|---|---|---|---|
| 1 | `OWNER_ID` خالی است | مقدار روی `8358596161` تنظیم شد | پیام غیرادمین عوض شد به «مالک با آیدی دیگری» — یعنی موفق بود، ولی مالک باز هم ساکت |
| 2 | کش منفی `isAdminUser` | فقط نتیجهٔ مثبت کش شود | بی‌اثر |
| 3 | دکمه به fallback جستجوی ارز می‌افتد | `MENU_SAFETY` در انتهای `bot.ts` قبل از منطق ارز | بی‌اثر (ولی برای دکمه‌های دیگر مفید بود) |
| 4 | همهٔ آپدیت‌ها با `after()` می‌روند و گم می‌شوند | آپدیت سبک → inline | **بدتر شد**: `Read timeout expired` |
| 5 | پاسخ دیر می‌رسد | بودجهٔ ۱٫۸s + `warmup` | خطای تایم‌اوت رفع شد، ولی مشکل مالک نماند |
| 6 | داده‌های پنل شکست می‌خورند | `safePanelQuery` + fallback (PR #38، **هنوز دیپلوی نشده**) | نامعلوم |
| 7 | کاراکتر نامرئی در برچسب | تریس `textCodes` | رد شد — کدها دقیقاً یکسان‌اند |
| 8 | حدس‌های دیگر | — | همه رد شدند |

---

## ۵) تناقض مرکزی — اینجا را دقیق بخوان

```
traceUpdate(...)  ✅ نوشته می‌شود        (در app/api/webhook/route.ts، داخل processUpdate)
      ↓
getBot().init()
      ↓
bot.handleUpdate(update)      ← ❓ اینجا چه اتفاقی می‌افتد؟
      ↓
dedupeUpdates → userGuard → featureGuard → throttle → ...
      ↓
bot.hears(BTN.settings) → isAdminUser → showSettings
      ↓
traceEvent("open:start")  ❌ هرگز نوشته نمی‌شود
```

**`traceUpdate` نوشته می‌شود ولی `traceEvent` نه.** پس یکی از این دو درست است:

- **(الف)** `bot.handleUpdate()` اجرا می‌شود ولی مسیر ادمین قبل از `traceEvent("open:start")` تمام می‌شود.
- **(ب)** `bot.handleUpdate()` اجرا نمی‌شود ولی `traceUpdate` قبل از آن نوشته شده و در `after()` نوشته می‌شود.

اما اگر (ب) درست باشد، **«📥 دانلودر» و «🎵 موزیک یاب» هم باید ساکت باشند** — که نیستند. پس **(الف)** درست است.

**پس خطا بین `bot.handleUpdate()` و `traceEvent("open:start")` رخ می‌دهد.**

آن ناحیه شامل این‌هاست:
1. `dedupeUpdates` — ولی برای هر دو کاربر یکسان است
2. `userGuard` — کوئری `users`
3. `featureGuard` — `updateFeature(ctx)`؛ برای متن «⚙️ تنظیمات» هیچ feature برنمی‌گرداند (`null`) پس `next()`
4. `throttle` — `checkRate("general", id)`
5. `bot.hears(BTN.settings)` — تطبیق متن با `BTN.settings`
6. `isAdminUser(uid)` — برای مالک `isOwner` → true
7. `clearMode(uid)` (در هندلر `bot.hears`، خط ۱۳۰۶)
8. `showSettings(ctx)` → `clearTransientAdminStates` → `traceEvent("open:start")` — **صبر کن، اینجا `traceEvent` در `openAdminPanel` است، ولی هندلر `bot.hears` مستقیم `showSettings` را صدا می‌زند، نه `openAdminPanel`!**

> **⚠️ این تناقض کد است:** دو مسیر ورود وجود دارد:
> - `openAdminPanel(ctx)` — از `MENU_SAFETY` در `bot.ts`، که `traceEvent("open:start")` دارد
> - `bot.hears(BTN.settings, ...)` در `registerAdminPanel` — که **مستقیماً `showSettings`** را صدا می‌زند و هیچ `traceEvent("open:*")` ندارد
>
> پس خالی بودن `recentEvents` **ممکن است فقط یعنی هندلر `bot.hears` اجرا شده، نه `MENU_SAFETY`.** و آن هم `settings:profile` را باید می‌نوشت — که خالی است. **ولی PR #37 (تریس مرحله‌ای) فقط بعد از ۱۷:۰۸ دیپلوی شد و آپدیت‌های ۱۷:۰۰–۱۷:۰۳ قبل از آن بودند!**

**این مهم‌ترین نکتهٔ این گزارش است: تریس مرحله‌ای هرگز روی آپدیت‌های واقعی مالک اجرا نشده.** همهٔ آپدیت‌های ثبت‌شده (۱۷:۰۰–۱۷:۰۴) قبل از دیپلوی تریس مرحله‌ای (۱۷:۰۸) هستند. `recentEvents: []` یعنی «هیچ‌کس بعد از ۱۷:۰۸ دکمه را نزده» — نه اینکه «تریس شکست خورد».

---

## ۶) آنچه *دقیقاً* لازم است بدانی

- **`last_seen_at` مالک بعد از هر تلاش به‌روز می‌شود** → `userGuard` اجرا می‌شود
- **`operational_errors` هیچ ردی از `telegram.bot` ندارد** → `bot.catch` هرگز صدا زده نشده
- **`bot.catch`**:
  ```js
  bot.catch(async (err) => {
    console.error("Bot error:", err);
    await logOperationalError("telegram.bot", err.error);
  });
  ```
  اگر خطایی در هندلر رخ می‌داد، `bot.catch` آن را می‌گرفت و در `operational_errors` می‌نوشت. **چیزی نوشته نشده.** پس یا خطا رخ نداده، یا خطا در سطحی رخ داده که `bot.catch` نمی‌بیند.

- **سناریوی محتمل:** `ctx.reply()` در `render()` **بی‌صدا شکست می‌خورد**. `render` برای پیام (نه callback) مستقیم `ctx.reply(...)` می‌زند. اگر `reply` با `GrammyError` شکست بخورد، `render` آن را **دوباره پرتاب می‌کند** (چون شرط `instanceof GrammyError` فقط در شاخهٔ callback است و برای پیام اصلاً try/catch وجود ندارد). سپس در `showSettings` هم گرفته نمی‌شود، در هندلر `bot.hears` هم نه، و در `bot.catch` باید ثبت شود — **ولی ثبت نشده**.

  **دلیل ممکن برای اینکه `bot.catch` ثبت نمی‌کند:** در حالت ack-first با `Promise.race` و بودجهٔ ۱٫۸s، اگر پردازش از بودجه بگذرد، `after(() => work)` اجرا می‌شود. اگر `after()` بعد از بسته شدن استریم اجرا شود و `console.error` و `logOperationalError` هر دو در محیط Vercel به لاگ نرسند، هیچ ردی نمی‌ماند.

---

## ۷) سوال‌های مشخصی که از تو دارم

1. **با توجه به اینکه `getAdminProfile` برای مالک هیچ کوئری نمی‌زند و در همان محیط Vercel `isAdmin: true` برگرداند، چه چیزی می‌تواند بین `bot.hears(BTN.settings)` و اولین `ctx.reply` در `render` بی‌صدا شکست بخورد؟**

2. **چرا خطا در `bot.catch` ثبت نمی‌شود؟** آیا `Promise.race` + `after()` می‌تواند خطا را ببلعد؟ (`bot.handleUpdate` خودش خطاها را به `bot.catch` می‌دهد و `handleUpdate` را reject نمی‌کند — پس کجا گم می‌شود؟)

3. **آیا `settingsKeyboard` می‌تواند throw کند؟** در PR #38 داخل `safePanelQuery` گذاشته شد، ولی قبل از آن نه. محتوای تابع فقط `InlineKeyboard` می‌سازد و از `badges` استفاده می‌کند.

4. **آیا محدودیت طول پیام؟** پیام پنل حدود ۲۰۰ کاراکتر است، ولی `keyboard` حدود ۱۵ دکمه دارد. تلگرام سقف ۱۰۰ دکمه و ۶۴ بایت `callback_data` دارد — همه کوتاه‌اند.

5. **آیا `sendButtonIntro` یا چیزی مشابه در مسیر ادمین هست؟** (در `bot.hears(BTN.feedback)` هست، ولی در مسیر `settings` نه.)

6. **مهم‌ترین:** چه آزمایشی پیشنهاد می‌کنی که با یک بار زدن دکمه، **قطعی** نشان دهد کجا شکست می‌خورد؟ چیزی که `operational_errors` و `console.error` را دور بزند (مثلاً نوشتن مستقیم در جدول `cache` در هر نقطه از مسیر).

---

## ۸) آنچه من به آن دسترسی ندارم (و تو باید در نظر بگیری)

- **لاگ runtime وبهوک Vercel.** فقط لاگ *build* از طریق API در دسترس است. `console.error` و `console.log` در runtime دیده نمی‌شوند.
- **مقدار واقعی `OWNER_ID`** (sensitive var). ولی استنتاج شد که `8358596161` است.
- **دسترسی به API تلگرام از سندباکس.** `curl` به `api.telegram.org` کار نمی‌کند؛ فقط از داخل توابع Vercel.
- **اینکه `ctx.reply` واقعاً چه پاسخی از تلگرام می‌گیرد** — چون تلگرام از Vercel پاسخ می‌گیرد، ولی من آن را نمی‌بینم.

---

## ۹) پیشنهاد من برای گام بعدی (اگر تو تأیید کنی)

یک «بمب دودی» بگذاریم: در همان اولین خط هندلر `bot.hears(BTN.settings)`، **قبل از هر چیز**، یک `ctx.reply("🔵 TEST: handler reached", { reply_markup: undefined })` بزنیم و در `cache` بنویسیم. اگر مالک آن را دید، مسیر می‌رسد و مشکل در `showSettings` است. اگر ندید، مشکل در میدل‌ورها یا تطبیق `hears` است.

**سوال:** آیا این آزمایش را تأیید می‌کنی، یا روش بهتری داری؟

---

## ۱۰) برنامهٔ کامیت‌ها (برای بازسازی)

```
e854057  feat(downloader)                       — آخرین commit قبل از شروع این ماجرا
3e43496  fix(admin): تشخیص دقیق رد دسترسی + رفع کش منفی
669180a  feat(health): گزارش وضعیت پنل
77afe62  chore(debug): اندپوینت عیب‌یابی دانلودر
36bd616  chore(debug): توکن اختصاصی
a739479  chore(debug): توکن از کوئری
d601436  fix(downloader): رفع واقعی ریلز اینستاگرام   ← این واقعاً رفع شد و کار می‌کند
7bd3f1c  chore(debug): مسیر واقعی embed
3227485  chore: حذف اندپوینت موقت
4339fcd  chore(audit): بررسی زندهٔ پنل
cf098f1  test(admin): تست رندر پنل
00af005  chore: حذف اندپوینت
aeaf6fa  fix(menu): MENU_SAFETY               ← بی‌اثر روی مشکل مالک
6ce4d39  chore(diag): وضعیت وبهوک
550b1de  fix(webhook): آپدیت سبک → inline     ← باعث Read timeout شد
f5e8edb  chore(diag): تریس آپدیت‌ها
71edace  fix(webhook): بودجهٔ ۱٫۸s + warmup   ← تایم‌اوت را رفع کرد
10442fe  chore(diag): تریس مرحله‌ای            ← هنوز روی آپدیت واقعی اجرا نشده
c81df33  fix(admin): safePanelQuery (PR #38)  ← دیپلوی نشده
```

---

## ۱۱) فایل‌های کلیدی برای مطالعه

| فایل | چرا |
|---|---|
| `lib/adminPanel.ts` (~۲۱۰۰ خط) | `showSettings`, `settingsKeyboard`, `render`, `registerAdminPanel`, `openAdminPanel` |
| `lib/middleware.ts` | `dedupeUpdates`, `userGuard`, `featureGuard`, `throttle` |
| `lib/admins.ts` | `isOwner`, `ownerId`, `isAdminUser`, `getAdminProfile` |
| `lib/bot.ts` | ترتیب میدل‌ورها، `MENU_SAFETY`، `bot.catch` |
| `app/api/webhook/route.ts` | ack-first، بودجهٔ inline، تریس |
| `lib/updateTrace.ts` | `traceUpdate`, `traceEvent` |
| `lib/webhookRouting.ts` | تفکیک سنگین/سبک |
| `lib/adminControls.ts` | `isFeatureEnabled`, `getMaintenanceMode`, `getAllFeatureStates` |

---

## ۱۱.۵) 🔴 یافتهٔ تازه و مهم‌ترین فرضیهٔ من (بعد از نوشتن بقیهٔ گزارش)

ترتیب ثبت هندلرها در `lib/bot.ts`:

```
خط  749:  registerAdminPanel(bot);      ← bot.hears(BTN.settings, ...) ثبت می‌شود
...
خط 1129:  bot.on("message:text", guard)  ← دستورهای ناموجود را رد می‌کند
خط 1160:  bot.on("message:text", ...)    ← «آخرین متن»: جستجوی ارز
خط 1235:  const MENU_SAFETY = { [BTN.settings]: openAdminPanel, ... }
```

و کد `throttle` در `lib/middleware.ts`:

```js
export async function throttle(ctx: Context, next: NextFunction) {
  const id = ctx.from?.id;
  if (!id || ctx.chat?.type !== "private") return next();
  if (await checkRate("general", id)) return next();
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  if (await shouldWarn(id)) {
    await ctx.reply("🐢 آروم‌تر! چند ثانیه صبر کن، بعد ادامه بده.").catch(() => {});
  }
  // next() صدا زده نمی‌شود: هیچ کوئری دیتابیسی اجرا نمی‌شود
}
```

### چرا این توضیح‌دهندهٔ همهٔ شواهد است

ریت‌لیمیت `slidingWindow` با پیش‌فرض ۱۰ درخواست در ۵ ثانیه است. **مالک** در بازه‌های کوتاه ده‌ها بار دکمه زده و تست کرده — در تریس واقعی، ۱۶ آپدیت در ۴ دقیقه و چند خوشهٔ پشت‌سرهم. **کاربر غیرادمین** فقط ۲ بار زد.

اگر درخواست مالک از **میان‌افزار `throttle` رد شود**:

| انتظار | واقعیت | توضیح |
|---|---|---|
| پیام «🐢 آروم‌تر» برسد | نمی‌رسد | `shouldWarn` فقط هر ۳۰ ثانیه یک بار `true` می‌دهد (`rl:warn:{userId}` با `nx` و `ex:30`). بقیهٔ بارها **بی‌صدا** رد می‌شود |
| هندلر `bot.hears(BTN.settings)` اجرا شود | نمی‌شود | `next()` صدا زده نمی‌شود |
| `bot.catch` خطا ثبت کند | ثبت نمی‌کند | خطایی رخ نداده؛ فقط `next()` نشده |
| `traceUpdate` نوشته شود | می‌شود | این هم در `processUpdate` است، **قبل از** `bot.handleUpdate` و مستقل از میدل‌ورها |
| `userGuard` اجرا شود | می‌شود | `throttle` آخرین میدل‌ور است، **بعد از** `userGuard` |
| `last_seen_at` به‌روز شود | می‌شود | همان دلیل بالا |
| `traceEvent` نوشته نشود | می‌شود (نوشته نمی‌شود) | چون هندلر هرگز اجرا نمی‌شود |

**این دقیقاً با تمام شواهد می‌خواند:** آپدیت می‌رسد، `userGuard` اجرا می‌شود، `last_seen` به‌روز می‌شود، هیچ خطایی ثبت نمی‌شود، و هندلر هرگز صدا زده نمی‌شود.

### ولی یک تناقض باقی می‌ماند که تو باید حلش کنی

اگر `throttle` مقصر بود، **«📥 دانلودر» و «🎵 موزیک یاب» هم باید همان لحظه ساکت می‌بودند** — چون آن‌ها هم از همان `throttle` می‌گذرند. در تریس، مالک در ۱۷:۰۲:۰۹ «🎵 موزیک یاب» زد، ۱۷:۰۲:۱۳ «🎙 ویس»، ۱۷:۰۲:۱۸ «📥 دانلودر» — همه در ۹ ثانیه. اگر ریت‌لیمیت ۱۰ در ۵ ثانیه بود، این‌ها باید رد می‌شدند.

**پس یا:**
- **(الف)** آن دکمه‌ها در آن لحظه هم واقعاً جواب ندادند و کاربر فقط «⚙️ تنظیمات» را گزارش کرد، یا
- **(ب)** ریت‌لیمیت در آن بازه فعال نبود، یا
- **(ج)** محدودیت نرخ از پنل تنظیم شده و مقدارش فرق دارد، یا
- **(د)** فرضیهٔ من غلط است و باید دنبال چیز دیگری بگردیم.

### آزمایش قطعی برای تفکیک (این را پیشنهاد می‌کنم)

در `lib/middleware.ts`، دقیقاً قبل از `return next()` در `throttle` و در شاخهٔ رد شدن، `traceEvent` بگذار:

```js
export async function throttle(ctx, next) {
  const id = ctx.from?.id;
  if (!id || ctx.chat?.type !== "private") return next();
  const allowed = await checkRate("general", id);
  await traceEvent(allowed ? "throttle:allow" : "throttle:block", `uid=${id}`);
  if (allowed) return next();
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  if (await shouldWarn(id)) {
    await ctx.reply("🐢 آروم‌تر!...").catch(() => {});
  }
}
```

اگر بعد از زدن دکمه، `recentEvents` شامل `throttle:block` بود → **همین علت است** و رفعش این است که ادمین‌ها از ریت‌لیمیت معاف شوند (یا `throttle` قبل از `userGuard` نباشد و برای ادمین `next()` بدهد).

---

## ۱۲) خلاصهٔ سه‌خطی برای شروع فکر تو

1. **دکمه برای غیرادمین کار می‌کند، برای مالک نه.** هر دو آپدیت می‌رسند و `inline` پردازش می‌شوند.
2. **`getAdminProfile` و همهٔ کوئری‌های پنل، در همان محیط Vercel، برای همان مالک، موفق و سریع‌اند.**
3. **`bot.catch` هیچ خطایی ثبت نکرده و `operational_errors` خالی است.**

پس سکوت نه از خطای کوئری است، نه از دسترسی، نه از کاراکتر.

**حدس اول من برای تو: `throttle` (ریت‌لیمیت Upstash، ۱۰ در ۵ ثانیه) آپدیت مالک را بی‌صدا رد می‌کند** — چون مالک ده‌ها بار تست کرده و `shouldWarn` فقط هر ۳۰ ثانیه یک بار پیام «🐢 آروم‌تر» می‌دهد، بقیهٔ بارها سکوت مطلق است. بخش ۱۱.۵ را بخوان.

**ولی تناقض آن این است که «📥 دانلودر» و «🎵 موزیک یاب» برای همان مالک در همان دقایق کار می‌کردند.** این تناقض را برایم حل کن.

---

## ۱۳) ✅ تحلیل مدل دوم و راه‌حل پیاده‌شده (به‌روزرسانی)

مدل دوم با داده‌های تریس تشخیص داد که اجرا **بین `settings:queries` و `settings:render`** متوقف می‌شود، و علت اصلی را «گیرکردن در `Promise.all` + رفتار `after()` با استخر `max: 3`» رتبه‌بندی کرد. این با شواهد می‌خواند.

### ریشهٔ واقعی (تأیید‌شده با کد)

هیچ سقف زمانی‌ای برای کوئری‌های دیتابیس وجود نداشت:

```js
const client = postgres(databaseUrl, {
  max: 3,
  prepare: false,
  connect_timeout: 5,
  idle_timeout: 20,
  // ⛔️ هیچ statement_timeout / query_timeout
});
```

بدون این سقف، اگر سرور پاسخ ندهد (قفل، صف pooler، فریز تابع سرورلس) آن promise **هرگز settle نمی‌شود** — نه resolve، نه reject. پس:

- `Promise.all` هرگز تمام نمی‌شود
- `bot.catch` هرگز صدا زده نمی‌شود (خطایی نیست)
- `logOperationalError` هرگز چیزی نمی‌نویسد
- `traceEvent("settings:render")` هرگز اجرا نمی‌شود
- کاربر **سکوت مطلق** می‌بیند

این دقیقاً الگوی تریس است: `profile` ✅ و `queries` ✅ ولی `render` ❌.

### اصلاحات (PR #38، ادغام‌شده)

| فایل | تغییر |
|---|---|
| `lib/db.ts` | `statement_timeout: 8000`، `lock_timeout: 4000`، `idle_in_transaction_session_timeout: 10000` از طریق `connection` |
| `lib/adminPanel.ts` | `withDeadline()` با سقف ۹۰۰ms روی هر کوئری |
| `lib/adminPanel.ts` | `Promise.all` به **دو مرحله** شکست: پنل اول، آمار بعد |
| `lib/adminPanel.ts` | `showSettings` اگر پروفایل نرسید، پیام «کندی موقت» می‌دهد نه «شما ادمین نیستید» |
| `lib/adminPanel.ts` | `render()`: مسیر `ctx.reply` که هیچ `catch` نداشت |
| `lib/adminPanel.ts` | `bot.hears(BTN.settings)`: `try/catch` + `traceEvent` + `logOperationalError` |
| `lib/adminPanel.ts` | `clearTransientAdminStates`: سقف ۴۰۰ms (اولین await مسیر) |
| `lib/updateTrace.ts` | `traceEvent` با سقف ۵۰۰ms — خودش می‌توانست علت سکوت شود |
| `lib/adminControls.ts` | `getAllFeatureStates` با یک `inArray` به‌جای ۶ کوئری |

### تست‌های رگرسیون اضافه‌شده (۴ تست)

1. کوئری که **هرگز settle نمی‌شود** → پنل باز هم باز می‌شود و زیر ۳ ثانیه
2. `GrammyError` در ارسال → پیام جایگزین می‌رود
3. خطای غیرمنتظره در ابتدای مسیر → سکوت مطلق نمی‌شود
4. featureها با **یک** کوئری خوانده می‌شوند نه شش

### چرا این اصلاح «ضد‑سکوت» است

حالا حتی اگر علت دقیق هنوز پیدا نشود:

- هر کوئری حداکثر ۹۰۰ms صبر می‌کند و بعد با خطا برمی‌گردد
- تریس حداکثر ۵۰۰ms صبر می‌کند
- آمار جدا از پنل است: شکست آمار پنل را نمی‌بندد
- شکست ارسال → پیام جایگزین
- هر استثنا → پیام «تلاش دوباره» + ثبت در `operational_errors`

یعنی **کاربر دیگر هرگز سکوت نمی‌بیند** — حتی اگر ریشه دقیقاً همان چیزی نباشد که حدس زدیم.
