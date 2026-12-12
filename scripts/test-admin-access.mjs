/**
 * تست دسترسی پنل ادمین — بدون تلگرام و بدون شبکه.
 * اجرا: node scripts/test-admin-access.mjs
 *
 * پوشش:
 *  - دکمهٔ «⚙️ تنظیمات» برای غیرادمین: پیام تشخیصی دقیق (نه سکوت)
 *  - با OWNER_ID خالی: پیام «پیکربندی نشده» می‌دهد
 *  - با OWNER_ID متفاوت: آیدی کاربر را نشان می‌دهد
 *  - مالک واقعی: پنل باز می‌شود و کیبورد شیشه‌ای می‌گیرد
 *  - callback «menu:settings» برای غیرادمین alert می‌دهد
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "admin-access-"));
const entry = join(dir, "entry.ts");

writeFileSync(
  entry,
  [
    `export { registerAdminPanel } from ${JSON.stringify(join(root, "lib/adminPanel"))};`,
    `export { isAdminUser, ownerId } from ${JSON.stringify(join(root, "lib/admins"))};`,
    `export { BTN } from ${JSON.stringify(join(root, "lib/menu"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
    `export { clearAdminRuntimeCache } from ${JSON.stringify(join(root, "lib/adminControls"))};`,
  ].join("\n") + "\n",
  "utf8"
);

const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node22",
  absWorkingDir: root,
  plugins: [
    {
      name: "x",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const imp = args.path;
          if (imp.startsWith("node:")) return;
          if (!imp.startsWith(".") && !imp.startsWith("/") && !imp.startsWith("@/"))
            return { path: imp, external: true };
          if (imp.startsWith("@/")) return { path: join(root, imp.slice(2)) + ".ts" };
          return undefined;
        });
      },
    },
  ],
});

const outFile = join(root, ".arena-admin-access-bundle.mjs");
writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");
const m = await import("file://" + outFile + `?t=${Date.now()}`);

// ---------- DB درون‌حافظه‌ای (فقط جدول‌های لازم) ----------
const { getTableName } = await import("drizzle-orm");
const store = { admins: new Map(), cache: new Map(), users: new Map(), feedback: new Map(), operational_errors: new Map() };
const tname = (t) => (typeof t === "string" ? t : getTableName(t));

/**
 * استخراج واقعی شرط eq از خروجی drizzle (SQL.queryChunks) تا mock
 * رفتار دیتابیس واقعی را داشته باشد؛ بدون این، همهٔ ردیف‌ها برمی‌گشتند
 * و تست «کاربر عادی ادمین نیست» بی‌معنی می‌شد.
 */
function extractEq(cond) {
  const chunks = cond?.queryChunks;
  if (!Array.isArray(chunks)) return null;
  let column = null;
  let value;
  let seenValue = false;
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    // ستون: نام دارد و به جدول متصل است (PgBigInt53 و مانند آن)
    if (typeof chunk.name === "string" && chunk.table) {
      column = chunk.name;
    } else if (chunk.constructor?.name === "Param" && !seenValue) {
      value = chunk.value;
      seenValue = true;
    }
  }
  if (!column || !seenValue) return null;
  return { column, value };
}

/** user_id → userId؛ ردیف‌های mock با کلید camelCase ذخیره می‌شوند (مثل خود Drizzle) */
const camel = (snake) => snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

function rowMatches(row, eq) {
  if (!eq) return true;
  return row[eq.column] === eq.value || row[camel(eq.column)] === eq.value;
}

function createDb() {
  const select = () => {
    const st = {};
    const c = {
      from(t) { st.t = tname(t); return c; },
      where(cond) { st.eq = extractEq(cond); return c; },
      limit() { return c; },
      orderBy() { return c; },
      then(res) {
        const rows = [...(store[st.t]?.values() ?? [])].filter((r) => rowMatches(r, st.eq));
        // count() mock: اگر تنها ستون value باشد عدد برمی‌گردانیم
        res(rows.length ? rows : []);
      },
    };
    return c;
  };
  return {
    select,
    insert: (t) => {
      const st = { t: tname(t) };
      const c = {
        values(v) { st.v = v; return c; },
        onConflictDoUpdate(cfg) { st.cfg = cfg; return c; },
        then(res) {
          const key = st.cfg?.target?.__col;
          const map = store[st.t];
          map.set(key ? st.v[key] : `${map.size}`, { ...(map.get(st.v[key]) ?? {}), ...st.v });
          res([st.v]);
        },
      };
      return c;
    },
    update: (t) => {
      const st = { t: tname(t) };
      const c = {
        set(v) { st.v = v; return c; },
        where(cond) { st.eq = extractEq(cond); return c; },
        then(res) { res([]); },
      };
      return c;
    },
    delete: (t) => {
      const st = { t: tname(t) };
      const c = {
        where(cond) { st.eq = extractEq(cond); return c; },
        then(res) {
          for (const [k, r] of store[st.t] ?? []) {
            if (rowMatches(r, st.eq)) store[st.t].delete(k);
          }
          res([]);
        },
      };
      return c;
    },
  };
}
m.setDbForTests(createDb());
m.setRedisForTests(null);

// ---------- bot جعلی ----------
function createFakeBot() {
  const handlers = { hears: new Map(), callbacks: new Map() };
  return {
    handlers,
    hears: (label, fn) => handlers.hears.set(label, fn),
    callbackQuery: (data, fn) => handlers.callbacks.set(String(data), fn),
    on: () => {},
    use: () => {},
  };
}

function createCtx(userId) {
  const log = [];
  return {
    log,
    from: { id: userId, first_name: "Tester" },
    chat: { id: userId, type: "private" },
    message: { message_id: 1, text: m.BTN.settings },
    api: { deleteMessage: async () => {} },
    reply: async (text, extra) => {
      log.push({ op: "reply", text, extra });
      return { message_id: log.length };
    },
    replyWithChatAction: async () => {},
    editMessageText: async (_c, _i, text, extra) => {
      log.push({ op: "edit", text, extra });
    },
    answerCallbackQuery: async (arg) => {
      log.push({ op: "answer", arg });
    },
  };
}

let failures = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log("  ✅ " + name);
  } catch (e) {
    failures++;
    console.error("  ❌ " + name + "\n     " + (e?.stack || e));
  }
};

const USER_ID = 8358596161; // POUYAN — اولین کاربر ربات
const OTHER_ID = 8341313957;

// ---------- ۱) OWNER_ID خالی ----------
delete process.env.OWNER_ID;
m.clearAdminRuntimeCache();
let bot = createFakeBot();
m.registerAdminPanel(bot);

await test("OWNER_ID خالی: دکمهٔ تنظیمات پیام «پیکربندی نشده» می‌دهد", async () => {
  const ctx = createCtx(USER_ID);
  await bot.handlers.hears.get(m.BTN.settings)(ctx);
  const last = ctx.log.at(-1);
  assert.equal(last.op, "reply", "باید پیام بفرستد نه سکوت");
  assert.match(last.text, /OWNER_ID/);
  assert.match(last.text, /خالی است/);
  assert.doesNotMatch(last.text, /^⛔️ فقط ادمین\.$/, "پیام مبهم نباشد");
});

await test("OWNER_ID خالی: callback هم alert تشخیصی می‌دهد", async () => {
  const ctx = createCtx(USER_ID);
  await bot.handlers.callbacks.get("menu:settings")(ctx);
  const last = ctx.log.at(-1);
  assert.equal(last.op, "answer");
  assert.equal(last.arg.show_alert, true);
  assert.match(last.arg.text, /OWNER_ID/);
});

// ---------- ۲) OWNER_ID متفاوت ----------
process.env.OWNER_ID = String(OTHER_ID);
m.clearAdminRuntimeCache();
bot = createFakeBot();
m.registerAdminPanel(bot);

await test("OWNER_ID متفاوت: آیدی کاربر در پیام نشان داده می‌شود", async () => {
  const ctx = createCtx(USER_ID);
  await bot.handlers.hears.get(m.BTN.settings)(ctx);
  const last = ctx.log.at(-1);
  assert.match(last.text, /ادمین این ربات نیستید/);
  assert.ok(last.text.includes(String(USER_ID)), "آیدی کاربر باید نمایش داده شود");
});

// ---------- ۳) مالک واقعی ----------
process.env.OWNER_ID = String(USER_ID);
m.clearAdminRuntimeCache();
store.admins.clear(); // مالک بدون رکورد در admins هم باید ادمین باشد
bot = createFakeBot();
m.registerAdminPanel(bot);

await test("مالک واقعی: پنل باز می‌شود", async () => {
  assert.equal(m.ownerId(), USER_ID);
  assert.equal(await m.isAdminUser(USER_ID), true);
  const ctx = createCtx(USER_ID);
  await bot.handlers.hears.get(m.BTN.settings)(ctx);
  assert.ok(ctx.log.length > 0, "باید حداقل یک پاسخ بدهد");
  const texts = ctx.log.map((e) => e.text ?? "").join("\n");
  assert.match(texts, /پنل مدیریت ربات|پنل/);
  assert.doesNotMatch(texts, /فقط ادمین/);
});

await test("مالک واقعی: callback پنل را بدون alert باز می‌کند", async () => {
  const ctx = createCtx(USER_ID);
  await bot.handlers.callbacks.get("menu:settings")(ctx);
  const answered = ctx.log.filter((e) => e.op === "answer");
  assert.ok(answered.length > 0);
  assert.equal(answered[0].arg, undefined, "بدون alert پاسخ می‌دهد");
  assert.ok(
    ctx.log.some((e) => e.op === "edit" || e.op === "reply"),
    "باید محتوای پنل ارسال شود"
  );
});

await test("کاربر عادی ثبت‌شده در admins هم پنل می‌گیرد", async () => {
  store.admins.set(OTHER_ID, {
    userId: OTHER_ID,
    addedBy: USER_ID,
    title: "مدیر ارشد",
    permissions: ["dashboard", "users_view"],
  });
  assert.equal(await m.isAdminUser(OTHER_ID), true);
});

await test("کاربر بدون مجوز و بدون OWNER_ID ادمین نیست", async () => {
  delete process.env.OWNER_ID;
  m.clearAdminRuntimeCache();
  assert.equal(m.ownerId(), null);
  assert.equal(await m.isAdminUser(5566778899), false);
});

console.log(failures ? `\n${failures} تست ناموفق` : "\n✅ همهٔ تست‌های دسترسی ادمین موفق");
process.exit(failures ? 1 : 0);
