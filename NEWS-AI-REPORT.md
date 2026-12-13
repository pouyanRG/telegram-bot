# NEWS (خبرهای امروز) — AI-to-AI DATA REPORT

> هدف این سند: بازبینی کامل بخش «خبرهای امروز» ربات توسط هوش مصنوعی دیگر.
> شامل: نقشهٔ دقیق دکمه‌ها (متن، callback_data، جایگاه)، قابلیت‌ها و وضعیت استفاده از آن‌ها،
> الگوریتم‌ها و منطق پیاده‌سازی، تحلیل کارایی، کاتالوگ ایرادات، و پیشنهادهای بهبود.
> همهٔ ارجاع‌ها به کد واقعی همین مخزن‌اند (مسیر: فایل:خط).

---

## A. نمای کلی معماری

### A.1 فایل‌های بخش

| فایل | خطوط | نقش |
|------|-------|-----|
| `lib/news/index.ts` | ۴۸۴ | لایهٔ داده: دریافت/تجزیهٔ RSS، کش فید، وضعیت کاربر (خوانده/ذخیره/تحویل‌شده)، ترجیحات (دسته‌ها/اعلان)، مکان‌نما اعلان، قالب‌بندی پیام |
| `lib/bot.ts` (بخش‌های خبر) | ~۹۱:۲۶۰، ۴۱۵:۶۱۰، ۷۳۶، ۸۸۴:۱۱۲۵، ۱۲۵۱ | لایهٔ UI: کیبوردهای inline، صفحه‌ها (خانه/تنظیمات/دسته‌ها/فهرست/کارت)، ~۲۰ هندلر callback، خطای فارسی |
| `app/api/cron/news/route.ts` | ۱۰۴ | کرون اعلان خبرهای تازه (Vercel Cron، یک‌بار در روز) |
| `lib/menu.ts` | ۹۹ | دکمهٔ `📰 خبرهای امروز` در کیبورد پاسخ (Reply Keyboard) منوی اصلی |
| `lib/adminControls.ts` | ۱۱، ۵۵، ۱۴۹ | فلگ قابلیت `news` (برچسب «اخبار روز») با پیش‌فرض روشن |
| `lib/middleware.ts` | ۲۴۰:۲۶۵ | نگاشت آپدیت → قابلیت `news` برای featureGuard |
| `vercel.json` | — | زمان‌بندی کرون: `30 4 * * *` (۰۴:۳۰ UTC ≈ ۰۸:۰۰ به وقت تهران) |
| `lib/schema.ts` | ۵۹:۶۳ | جدول عمومی `cache` (key text PK, data jsonb, updated_at) — همهٔ داده‌های بخش این‌جا ذخیره می‌شود |

### A.2 نقطه‌های ورود (Entry Points)

1. **دکمهٔ منوی اصلی** `📰 خبرهای امروز` → `bot.hears(BTN.news)` (bot.ts:736) و dispatch ایمنی `MENU_SAFETY[BTN.news]` (bot.ts:1251) → صفحهٔ خانهٔ خبر (`newsHomeText` + `newsHomeKb`)
2. **کال‌بک** `menu:news` (از پیام‌های قدیمی/هشدارها) → `renderNewsHome` (bot.ts:892)
3. **کرون** `GET /api/cron/news` با هدر `Authorization: Bearer CRON_SECRET` (مقایسهٔ `timingSafeEqual`) → اعلان خبرهای تازه
4. **فلگ قابلیت**: هم middleware (`featureGuard`) و هم خود کرون (`isFeatureEnabled("news")`) بررسی می‌کنند؛ ادمین‌ها از featureGuard معاف‌اند.

### A.3 وابستگی‌های خارجی

| سرویس | استفاده | ملاحظه |
|-------|---------|--------|
| `https://www.iranintl.com/feed` | **تنها** منبع خبر (RSS ایران‌اینترنشنال) | بدون پشتیبان؛ قطع فید = قطع بخش (فقط fallback به کش قدیمی) |
| Telegram Bot API | ارسال پیام/عکس، editMessageMedia/Text/ReplyMarkup | grammY |
| Postgres (Supabase) | جدول `cache` برای فید/وضعیت/ترجیحات | drizzle-orm + postgres.js |

> برخلاف بخش‌های موزیک/دانلودر، این بخش **هیچ** API متنی/هوش مصنوعی (Gemini و…) ندارد؛ کاملاً RSS-محور است.

---

## B. ثابت‌ها و محدودیت‌های دقیق (از کد)

| ثابت | مقدار | محل |
|------|-------|-----|
| `FEED_URL` | `https://www.iranintl.com/feed` | news/index.ts:8 |
| `FEED_CACHE_KEY` | `news:rss:iranintl:v1` | :9 |
| `PREFERENCES_KEY(userId)` | `news-pref:iranintl:{userId}` | :10 |
| `USER_STATE_KEY(userId)` | `news-state:iranintl:{userId}` | :11 |
| `ALERT_CURSOR_KEY` | `news:alerts:cursor:v1` | :12 |
| `FEED_TTL_MS` | ۱۲ دقیقه (۷۲۰٬۰۰۰ms) | :13 |
| `MAX_STORIES` | ۱۰۰ خبر در فید | :14 |
| `NEWS_PAGE_SIZE` | ۵ خبر در هر صفحهٔ فهرست | bot.ts:459 |
| سقف favoriteIds | ۱۰۰ (آخرین‌ها نگه داشته می‌شود) | news/index.ts:263 |
| سقف readIds | ۳۰۰ | :264 |
| سقف deliveredIds | ۵۰۰ | :265 |
| طول تیتر ذخیره‌شده | ۳۵۰ کاراکتر | :159 |
| طول توضیح ذخیره‌شده | ۷۰۰ کاراکتر (با حفظ پاراگراف) | :168 |
| طول نمایشی تیتر در فهرست | ۱۱۰ کاراکتر | bot.ts:502 |
| طول نمایشی توضیح در کارت | ~۵۵۰ (متغیر بر اساس فضای کپشن) | news/index.ts:451 |
| تایم‌اوت فچ RSS | ۱۲ ثانیه (`AbortSignal.timeout`) | :211 |
| زمان کرون | `30 4 * * *` UTC (روزانه، ۰۸:۰۰ تهران) | vercel.json |
| `maxDuration` کرون | ۶۰ ثانیه | cron/news/route.ts:15 |
| شناسهٔ خبر | `sha256(guid ‖ url)[0:16]` (hex) | news/index.ts:165 |
| شناسهٔ دسته | `sha256(label.toLocaleLowerCase("fa"))[0:12]` (hex) | :127 |

---

## C. نقشهٔ کامل دکمه‌ها

### C.1 کیبورد پاسخ (Reply Keyboard) — منوی اصلی (`lib/menu.ts` mainMenu)

```
Row1: [⚡️دانلودر  Insta & TikTok]
Row2: [🎧 دانلودر Spotify]
Row3: [🪄 ویدئو مسیج بساز] [🎙 ویس ⟵ متن]
Row4: [✨ Sticker | GIF]
Row5: [💰 قیمت ارزها] [📰 خبرهای امروز]   ← دکمهٔ ورود به بخش
Row6: (فقط ادمین) [⚙️ تنظیمات]
Row7: [📮 نظرت چیه؟]
```

- متن دکمه دقیقاً: `📰 خبرهای امروز` (`BTN.news`) — تطبیق با `bot.hears` و `MENU_SAFETY`.
- placeholder ورودی: «یکی از دکمه‌ها رو بزن ✨»

### C.2 صفحهٔ خانهٔ خبر — `newsHomeKb()` (bot.ts:160)

متن صفحه (`newsHomeText`): «📰 **خبرهای امروز** / روی عنوان هر خبر بزن تا کاملش رو بخونی. / تازه‌ها بر اساس دسته‌هایی میاد که انتخاب کرده‌ای.»

```
Row1: [🗞 همهٔ خبرها → news:list:all:0]  [🆕 تازه‌ها → news:list:unread:0]
Row2: [⭐ ذخیره‌ها → news:list:favorites:0]  [📚 خونده‌شده‌ها → news:list:history:0]
Row3: [🔄 بیار دوباره → news:refresh]
Row4: [⚙️ تنظیمات → news:settings]
```

⚠️ **این صفحه دکمهٔ بازگشت/منوی اصلی ندارد** (برخلاف کارت خبر که `🏠 منو` دارد).

### C.3 فهرست خبرها — `showNewsList` (bot.ts:470)

متن: عنوان فهرست + «صفحهٔ X از Y · N خبر» + شماره‌دار تیترها (RLM + `formatNewsTitle(t, 110)`) + راهنما + (در صورت stale) هشدار.

```
Row n/2: [📰 خبر ۱ → news:open:{kind}:{storyId}] [📰 خبر ۲ → news:open:{kind}:{storyId}]   (۲ دکمه در هر ردیف، حداکثر ۵ خبر/صفحه)
Row: [⬅️ قبلی → news:page:{kind}:{p-1}] [بعدی ➡️ → news:page:{kind}:{p+1}]     (فقط اگر صفحه وجود داشته باشد)
Row: [⬅️ بازگشت → menu:news] [⚙️ تنظیمات → news:settings]
```

- `kind` ∈ `all | unread | favorites | history`
- حالت خالی: [🏷 انتخاب دسته‌ها → news:categories] (فقط برای unread) یا [⚙️ تنظیمات → news:settings] + [⬅️ بازگشت → menu:news]
- ویژه: اگر برای `unread` انتخابی نداشته باشید، مستقیم صفحهٔ دسته‌ها باز می‌شود.

### C.4 کارت خبر — `newsCardKeyboard` (bot.ts:227)

متن کارت (`formatNewsItem`): `<b>تیتر (RLI…PDI)</b>` + `<b>چکیده</b>` + `🕒 زمان انتشار (fa-IR، وقت تهران)` + `🏷 دسته` + `N از M` + (در صورت نیاز) هشدار stale.

```
Row: [⬅️ قبلی → news:open:{kind}:{prevStoryId}] [بعدی ➡️ → news:open:{kind}:{nextStoryId}]   (در صورت وجود)
Row: [☆ ذخیره‌ش کن / ⭐ ذخیره شد → news:favorite:{storyId}]     (برچسب درجا با editMessageReplyMarkup عوض می‌شود)
Row: [🗞 فهرست خبرها → news:list:{kind}:{page}] [⭐ ذخیره‌ها → news:list:favorites:0]
Row: [🏠 منو → menu:home]
```

- اگر خبر عکس (enclosure) داشته باشد: کارت به‌صورت `sendPhoto` با کپشن (سقف ۱۰۲۴)؛ وگرنه متن (سقف ۴۰۹۶).
- نمایش عکس از URL مستقیم فید (نه دانلود/آپلود).
- **لینک منبع خبر (url) عمداً نمایش داده نمی‌شود** (README:61 تصریح کرده) — هیچ دکمهٔ `url` در این بخش وجود ندارد.

### C.5 تنظیمات خبر — `newsSettingsKb` (bot.ts:174)

متن: «⚙️ **تنظیمات خبر** / 🔔 ارسال خودکار: روشن|خاموش / از اینجا دسته‌ها و ارسال خودکار رو مدیریت کن.»

```
Row: [🏷 دسته‌ها → news:categories]
Row: [🔔|🔕 ارسال خودکار: روشن|خاموش → news:alerts]
Row: [⬅️ بازگشت → menu:news]
```

### C.6 انتخاب دسته‌ها — `newsCategoriesKb` (bot.ts:186)

متن: «🏷 **دسته‌های خبر** / هری رو که می‌خوای انتخاب کن، آخرش 💾 ذخیره رو بزن. / ✅ X از Y انتخاب شد»

```
Row i: [✅|▫️ {برچسب دسته تا ۲۸ کاراکتر} ({تعداد}) → news:toggle:{categoryId}]   (هر دسته یک ردیف؛ categoryId = hex۱۲)
Row: [💾 ذخیره → news:categories:save] [✖️ لغو → news:categories:cancel]
```

- مدل draft: `news:categories` ورود draft را می‌سازد؛ toggle فقط draft را عوض می‌کند؛ ذخیره commit می‌کند؛ لغو به انتخاب قبلی برمی‌گردد.
- اعتبارسنجی: `news:toggle` فقط id موجود در فید فعلی را می‌پذیرد؛ در غیر این صورت «🏷 این دسته دیگه تو فید نیست.»
- ⚠️ دکمهٔ «انتخاب همه/هیچ» وجود ندارد؛ برای دسته‌های زیاد، کیبورد بسیار بلند می‌شود.

### C.7 پیام اعلان کرون (بدون صفحهٔ تعاملی)

```
Row: [📰 خبرهای بیشتر → menu:news]
```

ارسال با `disable_notification: true` (بی‌صدا).

---

## D. نقشهٔ هندلرهای callback (bot.ts:884–1125)

| callback_data (regex/ثابت) | رفتار | وضعیت |
|---|---|---|
| `menu:news` | renderNewsHome | فعال |
| `news:list:(all\|unread\|favorites\|history):(\d+)` | showNewsList با صفحه | فعال |
| `news:page:(all\|unread\|favorites\|history):(\d+)` | همان بالا (تفکیک معنایی ندارد) | فعال |
| `news:refresh` | `refreshNewsFeed()` (فچ اجباری) → فهرست all | فعال |
| `news:settings` | renderNewsSettings | فعال |
| `news:categories` | beginNewsCategoryDraft + renderNewsCategories | فعال |
| `news:toggle:([a-f0-9]{12})` | toggleNewsCategoryDraft + رندر دوباره | فعال |
| `news:categories:save` | setNewsSelection(draft) → تنظیمات | فعال |
| `news:categories:cancel` | بازگرداندن selection → تنظیمات | فعال |
| `news:alerts` | toggle اعلان؛ اگر selection خالی: toast «اول یه دسته رو انتخاب کن» | فعال |
| `news:open:(kind):([a-f0-9]{16})` | showNewsCard (در همان لیست) | فعال |
| `news:favorite:([a-f0-9]{16})` | toggle ذخیره + عوض‌کردن برچسب دکمه درجا | فعال |
| `news:(all\|show)` | فهرست all | **legacy** — هیچ دکمه‌ای امروز تولیدش نمی‌کند |
| `news:unread` / `news:favorites` / `news:history` | فهرست مربوطه | **legacy** |
| `news:open:([a-f0-9]{16})` (بدون kind) | کارت از لیست all | **legacy** |
| `news:view:(\d+)` | کارت با **ایندکس عددی** در فید | **legacy** — شکننده (با تغییر فید، خبر جابه‌جا می‌شود) |

> هندلرهای legacy عمداً نگه داشته شده‌اند تا دکمه‌های روی پیام‌های قدیمی کاربران نشکند؛ اما مستند نشده‌اند.

---

## E. فهرست قابلیت‌ها و وضعیت استفاده

| # | قابلیت | محل پیاده‌سازی | وضعیت استفاده |
|---|--------|---------------|----------------|
| ۱ | فهرست «همهٔ خبرها» با صفحه‌بندی ۵تایی | showNewsList / getNewsListStories | ✅ فعال و پرکاربرد |
| ۲ | فهرست «تازه‌ها» = دسته‌های انتخابی ∩ خوانده‌نشده | getNewsListStories(kind=unread) | ✅ فعال |
| ۳ | فهرست «ذخیره‌ها» (حداکثر ۱۰۰) | favoriteIds | ✅ فعال |
| ۴ | فهرست «خونده‌شده‌ها» (حداکثر ۳۰۰) | readIds | ✅ فعال |
| ۵ | کارت خبر با عکس/چکیده/زمان/دسته/شمارنده | showNewsCard / formatNewsItem | ✅ فعال |
| ۶ | علامت‌گذاری خودکار خوانده‌شدن هنگام باز کردن کارت | markNewsRead | ✅ فعال |
| ۷ | ذخیره/حذف ذخیره (toggle درجا) | toggleNewsFavorite | ✅ فعال |
| ۸ | انتخاب دسته با مدل draft (ذخیره/لغو) | begin/toggle/save/cancel | ✅ فعال |
| ۹ | اعلان خودکار خبرهای تازه (روزانه، اختیاری) | cron + cursor + deliveredIds | ✅ فعال |
| ۱۰ | تازه‌سازی اجباری فید | refreshNewsFeed | ✅ فعال (ولی بدون debounce اختصاصی) |
| ۱۱ | fallback به کش قدیمی هنگام قطع منبع (stale) | loadNewsFeed | ✅ فعال |
| ۱۲ | پیام خطای فارسی + گزارش خطای عملیاتی | reportNewsError / logOperationalError | ✅ فعال |
| ۱۳ | فلگ ادمینی روشن/خاموش بخش | isFeatureEnabled("news") | ✅ فعال |
| ۱۴ | قالب‌بندی RTL حرفه‌ای (RLI/PDI، RLM، اعداد fa-IR-u-nu-latn، وقت تهران) | formatNewsTitle / formatNewsItem | ✅ فعال |
| ۱۵ | نمایش **لینک منبع خبر** | فیلد `url` در NewsStory | ❌ **بی‌استفاده** — url تجزیه/اعتبارسنجی و ذخیره می‌شود ولی هرگز نمایش داده نمی‌شود (عمدی طبق README) |
| ۱۶ | هندلرهای legacy (`news:all/show/unread/favorites/history/view`, `news:open:{id}`) | bot.ts:956–1024, 1045, 1109 | ⚠️ فقط برای پیام‌های قدیمی؛ هیچ UI جدیدی تولیدشان نمی‌کند |
| ۱۷ | پارامتر `_categories` در getNewsSelection/setNewsSelection/getNewsCategoryDraft | news/index.ts:330, 334, 361 | ❌ **بلااستفاده** (dead parameter) |
| ۱۸ | چنددسته‌ای بودن خبر | categoryFor فقط اولین `<category>` را برمی‌دارد | ❌ نیمه‌کاره — حلقهٔ داخلی بی‌معنی است |
| ۱۹ | جست‌وجوی خبر | — | ❌ وجود ندارد (برخلاف قیمت ارز) |
| ۲۰ | اشتراک‌گذاری/فوروارد خبر (share) | — | ❌ وجود ندارد |
| ۲۱ | چند منبع خبری | — | ❌ فقط یک منبع |

---

## F. الگوریتم‌ها و منطق (دقیق)

### F.1 تجزیهٔ RSS (`parseRssFeed`، news/index.ts:141)

1. `fast-xml-parser` با `ignoreAttributes:false, parseTagValue:false, trimValues:true, processEntities:true`
2. برای هر `<item>`: تیتر (تا ۳۵۰) + لینک https (≤۲۰۴۸) الزامی؛ بدون آن‌ها رد می‌شود.
3. حذف تکرار: `seen` روی url و guid.
4. **شناسهٔ خبر** = `sha256(guid ‖ url).slice(0,16)`
5. **دسته**: اولین `<category>` → متن پاک‌شده (تا ۸۰) → **شناسهٔ دسته = sha256(برچسب.toLocaleLowerCase("fa")).slice(0,12)**؛ بدون دسته → «بدون دسته‌بندی»
6. تاریخ `pubDate` → ISO؛ نامعتبر → null
7. عکس: اولین `enclosure` با type تصویری (یا بدون type)
8. مرتب‌سازی: `publishedAt` نزولی (تاریخ null = 0 → انتها)
9. سقف ۱۰۰ خبر + شمارش دسته‌ها (فقط از ۱۰۰تای نهایی)

**پاک‌سازی متن (`plainText`)**: حذف کنترل‌کاراکترها و کاراکترهای bidi-control → حذف `<script>/<style>` → تبدیل `<br>/</p>/…` به فاصله یا newline → حذف همهٔ تگ‌ها → نرمال‌سازی فاصله‌ها → برش بر اساس کاراکتر (Array.from — درست با surrogate pairs).
**decodeHtmlEntities**: regex فقط ۱۲ entity نامی (`amp, lt, gt, quot, apos, nbsp, ndash, mdash, hellip, rsquo, lsquo, rdquo, ldquo`) + entityهای عددی. بقیه entityهای HTML (مثل `laquo`) دست‌نخورده می‌مانند.

### F.2 کش فید (`loadNewsFeed`)

```
خواندن cache[key=FEED_CACHE_KEY]
اگر !forceRefresh و cache تازه‌تر از ۱۲ دقیقه → همان (stale:false)
وگرنه فچ RSS (timeout 12s):
  موفق → ذخیره در cache و برگرداندن
  ناموفق → اگر cache قدیمی هست: برگرداندن با stale:true
            وگرنه UserError «😕 خبرها الان نمی‌رسن…»
```

- `getNewsFeed()` با `inFlight` Map درخواست‌های همزمان را ادغام می‌کند (فقط در مقیاس یک instance؛ در serverless چندنمونه‌ای ناقص است).
- `refreshNewsFeed()` = forceRefresh:true.

### F.3 وضعیت کاربر (JSON در جدول cache)

```
news-state:iranintl:{userId} = { favoriteIds: hex16[] (≤100), readIds: (≤300), deliveredIds: (≤500) }
news-pref:iranintl:{userId}  = { selected: hex12[], draftSelected?: hex12[], alertsEnabled?: boolean }
```

- `validIds`: فیلتر regex `^[a-f0-9]{16}$` + حذف تکرار + `slice(-limit)` (نگه‌داشتن آخرین‌ها).
- **الگوی نوشتن: read-modify-write بدون تراکنش/قفل** — دو درخواست همزمان می‌توانند آپدیت یکدیگر را از بین ببرند (lost update).
- `setNewsSelection`: اگر انتخاب خالی شود، `alertsEnabled` هم خاموش می‌شود (به‌صورت ضمنی).
- `beginNewsCategoryDraft`: draft = کپی selection فعلی؛ `toggleNewsCategoryDraft`: فقط draft؛ save: commit؛ cancel: بازگشت به selection قبلی.

### F.4 مکان‌نما اعلان و الگوریتم diff (کرون)

```
cursor = cache["news:alerts:cursor:v1"].ids (آخرین ۱۰۰ شناسه)
اگر cursor خالی بود: فقط مقداردهی اولیه، بدون اعلان (جلوگیری از سیل خبرهای قدیمی)
newStories = فید جدید \ cursor
برای هر story در newStories:
  برای هر subscriber (alertsEnabled=true و selected غیرخالی):
    اگر story.categoryId ∈ subscriber.selected و story.id ∉ deliveredIds:
      ارسال (sendPhoto با fallback به message در خطای 400) + markNewsDelivered
    خطای 403 (کاربر بلاک کرده) → setNewsAlertsEnabled(false) خودکار
    خطای دیگر → ثبت logOperationalError و ادامه
در پایان: اگر خطای تحویلی بود → پرتاب خطا (cursor به‌روز نمی‌شود → تلاش مجدد در اجرای بعدی)
وگرنه setNewsAlertCursor(currentIds)
```

- **idempotency**: deliveredIds جلوی ارسال تکراری در retryها را می‌گیرد.
- متن اعلان = همان کارت (`formatNewsItem(story, 0, 1, ...)`) ← شمارندهٔ «۱ از ۱»!

### F.5 صفحه‌بندی و پیمایش کارت

- فهرست: صفحه‌بندی ساده با اندازهٔ ثابت ۵؛ شماره صفحه داخل callback_data.
- کارت: قبلی/بعدی با **شناسهٔ خبر همسایه** (نه ایندکس) → اگر فید عوض شده باشد، id پیدا نشود → بازگشت امن به فهرست/خانه.
- دکمهٔ «فهرست خبرها» در کارت: `Math.floor(index / NEWS_PAGE_SIZE)` — صفحهٔ تخمینی از روی ایندکس در آرایهٔ فیلترشده.

### F.6 قالب‌بندی RTL

- تیتر و دسته در `\u2067…\u2069` (RLI/PDI) — جداسازی جهت.
- شماره‌ها با `\u200f` (RLM).
- اعداد: `toLocaleString("fa-IR-u-nu-latn")` (واژه‌های فارسی، ارقام لاتین — انتخاب سبکی ثابت).
- تاریخ: `fa-IR-u-nu-latn` با `timeZone: Asia/Tehran`.
- HTML فقط با `escapeHtml` (سه‌تایی `& < >`) — کافی برای parse_mode HTML.

---

## G. تحلیل کارایی و مقیاس

| سناریو | هزینهٔ فعلی | ریسک |
|--------|------------|------|
| باز کردن فهرست | ۱ خواندن cache فید + ۱ خواندن user state + (برای unread) ۱ خواندن pref | سبک |
| باز کردن کارت | ۱ خواندن state + ۱ نوشتن state (markRead) + حداکثر ۱ ویرایش رسانه | سبک؛ ۳ نوشتن DB در بدترین حالت (delete+send) |
| toggle ذخیره | ۱ read + ۱ write کامل JSON | سبک |
| **کرون اعلان** | **به‌ازای هر (خبر × مشترک): ۱ خواندن user state** + به‌ازای هر ارسال: ۱ نوشتن | ⚠️ **گلوگاه اصلی**: ۱۰۰ خبر جدید × ۱۰۰ مشترک = ۱۰٬۰۰۰ کوئری متوالی در تابع ۶۰ثانیه‌ای → قطعاً timeout. فقط چون کرون روزانه است و delta کوچک است، فعلاً کار می‌کند |
| `getNewsAlertSubscribers` | `LIKE 'news-pref:iranintl:%'` روی کل جدول cache | ⚠️ اسکن ترتیبی؛ cache جدول عمومی است و رشد می‌کند |
| `news:refresh` | فچ اجباری RSS در هر کلیک | سوءاستفادهٔ احتمالی نسبت به منبع (فقط throttle عمومی) |
| نوشتن user state | read-modify-write بدون قفل | race condition (ایندکس G-۲) |

- تعداد round-tripهای DB برای هر تعامل کاربر: معمولاً ۱–۳ (خوب).
- در یک پیام کرون، حلقه‌ها **کاملاً سریالی** (`for…for…await`) — بدون batch و بدون رعایت محدودیت نرخ تلگرام (۳۰ پیام/ثانیه). با زیادشدن مشترکان، یا timeout می‌شود یا 429 می‌گیرد.

---

## H. کاتالوگ ایرادات (با شدت و شاهد)

### H.1 صحت (Correctness) — شدت بالا

| # | ایراد | شاهد | اثر |
|---|-------|------|-----|
| B1 | **شناسهٔ دسته از hash برچسب ساخته می‌شود** (`sha256(label.toLowerCase("fa"))[0:12]`) — اگر منبع املا/نام دسته را تغییر دهد، شناسه عوض می‌شود | news/index.ts:127 | انتخاب‌ها و اعلان‌های همهٔ کاربران برای آن دسته **بی‌صدا می‌میرند**؛ کاربر با alertsEnabled=true هیچ‌وقت خبری نمی‌گیرد و هیچ هشداری هم نمی‌بیند |
| B2 | **race condition در وضعیت کاربر**: read-modify-write بدون تراکنش/قفل | updateNewsUserState (news/index.ts:274) | گم‌شدن آپدیت همزمان (مثلاً markRead + favorite هم‌زمان) |
| B3 | **ناسازگاری نمایش از کارت عکس به فهرست**: `showNewsList` با `editOrReply` روی پیام عکس شکست می‌خورد و پیام جدید می‌فرستد بدون حذف کارت عکس (برخلاف `renderNewsScreen` که عکس را حذف می‌کند) | bot.ts:470→editOrReply در برابر bot.ts:415 | شلوغ‌شدن چت؛ کارت عکس قدیمی با دکمه‌های فعال باقی می‌ماند |
| B4 | شمارندهٔ «۱ از ۱» در پیام اعلان | cron: `formatNewsItem(story, 0, 1)` | متن بی‌معنی برای notification |
| B5 | `categoryFor` فقط **اولین** دستهٔ آیتم را برمی‌دارد (حلقهٔ `for` بلافاصله return می‌کند) | news/index.ts:121 | خبرهای چنددسته‌ای فقط در یک دسته دیده می‌شوند؛ فیلتر/اعلان ناقص |
| B6 | `decodeHtmlEntities` فقط ۱۲ entity نامی را می‌شناسد | news/index.ts:76 | متن نمایشی می‌تواند entity خام (مثل `&laquo;`) داشته باشد |
| B7 | مستندات با کد نمی‌خواند: README «ساعت ۰۰:۰۰ UTC» ولی vercel.json `30 4 * * *` (۰۴:۳۰ UTC) | README:60 / vercel.json | سردرگمی نگهداری |

### H.2 تجربهٔ کاربری (UX) — شدت متوسط

| # | ایراد | شاهد |
|---|-------|------|
| U1 | صفحهٔ خانهٔ خبر **دکمهٔ بازگشت به منوی اصلی ندارد** (کارت خبر `🏠 منو` دارد؛ خانه نه) | newsHomeKb (bot.ts:160) |
| U2 | راهنمای «روی عنوان هر خبر بزن تا کاملش رو بخونی» **گمراه‌کننده** است: در فهرست، تیترها متن ساده‌اند و دکمه‌ها «📰 خبر N» هستند؛ در کارت هم لینک «خبر کامل» وجود ندارد و فقط چکیدهٔ فید نمایش داده می‌شود | newsHomeText (bot.ts:200) |
| U3 | دکمه‌های فهرست بدون تیتر داخلی‌اند («📰 خبر ۱») — ارجاع شماره به متن، بار شناختی اضافه | showNewsList (bot.ts:507) |
| U4 | **لینک منبع خبر نمایش داده نمی‌شود** — کاربر نمی‌تواند به خبر اصلی برود/اشتراک بگذارد | README:61 (عمدی) — نقطهٔ تصمیم |
| U5 | در صفحهٔ دسته‌ها، «انتخاب همه/هیچ» نیست؛ برای دسته‌های زیاد اسکرول طولانی | newsCategoriesKb |
| U6 | عنوان «تازه‌ها» مفهوم «خوانده‌نشده در دسته‌های من» است، نه «تازه»؛ با هشدار روزانه هم‌معنا نیست | newsListTitle |
| U7 | اگر دسته‌ای از فید حذف/تغییرنام شود، id قدیمی در انتخاب کاربر می‌ماند و فقط هنگام toggle پیام خطا می‌آید؛ پاک‌سازی خودکار نیست | toggleNewsCategoryDraft |

### H.3 کارایی/مقیاس — شدت متوسط تا بالا

| # | ایراد | شاهد |
|---|-------|------|
| P1 | کرون: ۱ خواندن DB به‌ازای هر جفت (خبر، مشترک) + ارسال سریالی؛ سقف ۶۰s | cron/news/route.ts:59–80 |
| P2 | `getNewsAlertSubscribers` با LIKE روی جدول cache بدون ایندکس مناسب | news/index.ts:304 |
| P3 | همه‌چیز در جدول عمومی `cache` به‌صورت JSON blob (فید، cursor، وضعیت و ترجیحات هر کاربر) — بدون schema تحلیلی/ایندکس | schema.ts:59 |
| P4 | `inFlight` فقط در مقیاس یک instance کار می‌کند (serverless چندنمونه‌ای) | news/index.ts:229 |
| P5 | `news:refresh` فچ اجباری در هر کلیک | bot.ts:918 |
| P6 | تست mock در `scripts/test-bot-integration.mjs` نام جدول‌های `news_items/news_reads/news_favorites/news_user_settings/news_category_draft/news_selection` را دارد — با معماری واقعی (همه در `cache`) ناهماهنگ است | test-bot-integration.mjs:502 |

### H.4 کد مرده/بی‌استفاده — شدت پایین

| # | مورد | شاهد |
|---|------|------|
| D1 | فیلد `url` خبر هرگز نمایش داده نمی‌شود | NewsStory.url |
| D2 | هندلرهای legacy بدون UI: `news:all\|show`, `news:unread`, `news:favorites`, `news:history`, `news:view`, `news:open:{id}` | bot.ts:956–1024, 1045, 1109 |
| D3 | پارامترهای بلااستفادهٔ `_categories` | news/index.ts:330, 334, 361 |
| D4 | حلقهٔ بی‌اثر در `categoryFor` | news/index.ts:121 |
| D5 | `news:page:*` و `news:list:*` دقیقاً یک رفتار دارند (تفکیک زائد) | bot.ts:898, 908 |
| D6 | کل چکیده با `<b>` بولد نمایش داده می‌شود (انتخاب عجیب تایپوگرافی) | formatNewsItem |

### H.5 امنیت (وضعیت نسبتاً خوب)

✅ `CRON_SECRET` با `timingSafeEqual` · ✅ `escapeHtml` · ✅ `safeUrl` فقط https و ≤۲۰۴۸ · ✅ اعتبارسنجی regex شناسه‌ها · ✅ اعتبار دسته هنگام toggle · ✅ فلگ قابلیت + rate-limit عمومی.
⚠️ نکته: URL عکس از فید گرفته و مستقیم به تلگرام داده می‌شود (SSRF معکوس نیست؛ ولی URL غیرقابل‌اعتماد از فید می‌تواند تصویر نامناسب بیاورد — فیلتر محتوا نداریم).

---

## I. پیشنهادهای بهبود (اولویت‌بندی‌شده)

### اولویت ۱ — رفع ایرادهای بی‌صدا (قبل از هر قابلیت جدید)

1. **B1 — شناسهٔ پایدار دسته**: شناسه را از برچسب جدا کن (slug نرمال‌شده با نگاشت alias، یا جدول دسته‌ها با id پایدار). مهاجرت: هنگام تغییر برچسب، selection/اعلان‌های کاربران حفظ شود + cleanup خودکار idهای منقضی (رفع U7).
2. **B2 — اتمیک‌بودن وضعیت کاربر**: تراکنش/`SELECT … FOR UPDATE` یا `jsonb` read-modify-write با قفل سطح ردیف؛ یا مهاجرت به جدول‌های نرمال (دقیقاً همان نام‌هایی که harness تست انتظارشان را دارد: `news_reads`, `news_favorites` …).
3. **B3 — یکدست‌کردن انتقال صفحه‌ها**: `showNewsList` (و حالت خالی) هم از `renderNewsScreen` استفاده کنند تا کارت عکس قبل از پیام متنی حذف شود.

### اولویت ۲ — UX کم‌هزینه

4. دکمهٔ `🏠 منوی اصلی` به `newsHomeKb` (رفع U1).
5. دکمهٔ `🌐 منبع خبر` (url) در کارت — یا حداقل تصمیم صریح؛ اگر نمایش نمی‌دهید، متن راهنما (U2) را اصلاح کنید: «شمارهٔ هر خبر رو بزن…».
6. تیتر ۶۴کاراکتری داخل دکمه‌های فهرست به‌جای «📰 خبر N» (رفع U3) — با fallback به شماره برای تیترهای بلند.
7. حذف «۱ از ۱» در متن اعلان (B4) — پارامتر `total` اختیاری شود.
8. `select all` / `clear` در صفحهٔ دسته‌ها (U5).

### اولویت ۳ — مقیاس و قابلیت اطمینان

9. **بازنویسی حلقهٔ کرون**: یک کوئری برای همهٔ وضعیت‌های مشترکان (`WHERE key LIKE …` یک‌جا)، صف ارسال با محدودیت نرخ (≤۲۵ پیام/ثانیه)، وقفه‌بندی بر اساس بودجهٔ زمانی، ادامه در اجرای بعدی با cursor (الگوی mediaBudget پروژه الهام‌بخش است).
10. ایندکس/جدول اختصاصی برای subscriberها (ستون `alerts_enabled`, `selected`) به‌جای LIKE روی cache.
11. debounce برای `news:refresh` (مثلاً احترام به باقی‌ماندهٔ TTL کمتر از ۱ دقیقه).
12. مستندسازی یا بازنشستگی هندلرهای legacy (D2/D5) — پیشنهاد: نگه‌داری با کامنت «فقط سازگاری با پیام‌های قدیمی».

### اولویت ۴ — قابلیت‌های جدید (در صورت تأیید طراح)

13. **چند منبعی**: افزودن فیدهای فارسی‌زبان دیگر (BBC فارسی، یورونیوز فارسی، تسنیم/مهر برای داخل) با وزن‌دهی + dedupe متنی (hash نرمال‌شده تیتر) — نام‌های key کش (`news:rss:iranintl:v1`) از همین حالا باید به‌صورت `news:rss:{source}:{v}` نرمال شوند (الان مهاجرت‌پذیرند).
14. **جست‌وجوی خبر** (هم‌پای بخش قیمت ارز): فیلتر روی تیتر/چکیدهٔ کش‌شده؛ حداقل «جست‌وجو در ۱۰۰ خبر اخیر».
15. **اشتراک‌گذاری**: دکمهٔ `share` (t.me share url با لینک خبر) یا `switch_inline_query`.
16. هشدار کلیدواژه (مثل هشدار قیمت): «هر خبر با کلمهٔ X بهم بگو».
17. کرون چندبار در روز (در پلن فعلی Vercel محدودیت cron روزانه وجود دارد — بررسی طرح لازم است) یا اعلان push از وبهوک RSS با PubSubHubbub.

---

## J. پوشش تست فعلی (شکاف‌ها)

| تست | وضعیت |
|-----|-------|
| `scripts/test-bot-integration.mjs` | فقط خبر را **mock** می‌کند (`lib/news` را با توابع خالی جایگزین می‌کند) — هیچ رفتار واقعی خبر را نمی‌آزماید |
| تست واحد `parseRssFeed` | ❌ وجود ندارد (تجزیهٔ XML/HTML، حذف تگ، entity، برش متن، حذف تکرار، مرتب‌سازی، شناسه‌ها — همه بدون تست) |
| تست `formatNewsItem` / سقف‌های کپشن ۱۰۲۴/۴۰۹۶ | ❌ |
| تست الگوریتم diff اعلان (cursor/deliveredIds) | ❌ |
| تست race وضعیت کاربر | ❌ |
| تست صفحه‌بندی/پیمایش قبلی-بعدی | ❌ |

> پیشنهاد: حداقل یک `scripts/test-news-engine.mjs` (الگوی `test-music-engine.mjs`) با نمونه RSS واقعی ذخیره‌شده (fixture) + قطعیت‌های جدولی برای هر الگوریتم بخش F.

---

## K. جمع‌بندی برای بازبین

- بخش از نظر **معماری تمیز** است: جدایی کامل داده (`lib/news`) / UI (`lib/bot`) / اعلان (کرون)، مدیریت خطای فارسی، fallback کش، اعتبارسنجی ورودی‌ها، RTL دقیق.
- بزرگ‌ترین ریسک‌های واقعی: **(1)** شکست بی‌صدای اعلان‌ها با تغییر برچسب دسته‌ها، **(2)** race در وضعیت کاربر، **(3)** سقف زمانی/تعدادی کرون با رشد کاربران، **(4)** تک‌منبعی بودن.
- بزرگ‌ترین فرصت‌های محصول: نمایش منبع/اشتراک‌گذاری، جست‌وجو، چندمنبعی، هشدار کلیدواژه.
- تصمیم‌های باز (نیازمند نظر طراح): نمایش لینک منبع (فعلاً عمداً مخفی)، مهاجرت وضعیت کاربر از JSON در `cache` به جداول نرمال، و سطح پشتیبانی از پیام‌های قدیمی (هندلرهای legacy).

---

*تاریخ گزارش: ۲۰۲۶-۱۲-۱۳ · شاخه: `arena/8facd46a-telegram-bot` · مبنای کد: `c0bd081`*
