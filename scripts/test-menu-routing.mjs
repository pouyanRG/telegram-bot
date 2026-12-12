/**
 * تست مسیریابی دکمه‌های منوی اصلی.
 * اجرا: node scripts/test-menu-routing.mjs
 *
 * باگ واقعی که این تست می‌گیرد:
 * دکمهٔ «⚙️ تنظیمات» وقتی OWNER_ID تنظیم نشده باشد، از هندلر خودش رد می‌شد
 * و به آخرین fallback متن (جستجوی ارز) می‌افتاد که جواب می‌داد
 * «👇 برای دیدن بخش‌ها از دکمه‌های پایین صفحه استفاده کن» — یعنی دکمه
 * عملاً کار نمی‌کرد. تور نجات MENU_SAFETY باید همیشه جواب بدهد.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".menu-routing-"));
const entry = join(dir, "e.ts");

writeFileSync(
  entry,
  [
    `export { BTN } from ${JSON.stringify(join(root, "lib/menu"))};`,
    `export { openAdminPanel } from ${JSON.stringify(join(root, "lib/adminPanel"))};`,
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
          const p = args.path;
          if (p.startsWith("node:")) return { path: p, external: true };
          if (p.startsWith("@/")) return { path: join(root, p.slice(2)) + ".ts" };
          if (p.startsWith("/")) return { path: p.endsWith(".ts") ? p : `${p}.ts` };
          if (p.startsWith(".")) {
            return { path: join(args.resolveDir, p) + (p.endsWith(".ts") ? "" : ".ts") };
          }
          return { path: p, external: true };
        });
      },
    },
  ],
});

const out = join(dir, "b.mjs");
writeFileSync(out, bundled.outputFiles[0].text, "utf8");
const { BTN, openAdminPanel, setDbForTests, setRedisForTests, clearAdminRuntimeCache } =
  await import(`file://${out}`);

// ---------- دیتابیس جعلی خالی ----------
const store = { users: new Map(), admins: new Map(), cache: new Map(), feedback: new Map() };

const extractEq = (cond) => {
  const chunks = cond?.queryChunks ?? [];
  let column;
  let value;
  let seen = false;
  for (const ch of chunks) {
    if (!ch || typeof ch !== "object") continue;
    if (ch.constructor?.name === "Param" && !seen) {
      value = ch.value;
      seen = true;
    } else if (ch.name && ch.table && !column) {
      column = ch.name;
    }
  }
  return column && seen ? { column, value } : null;
};

const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

function makeSelect(fields) {
  let tableName = "users";
  let eq = null;
  const isCount = fields && typeof fields === "object" && "value" in fields;
  const rows = () =>
    [...(store[tableName]?.values() ?? [])].filter(
      (r) => !eq || r[eq.column] === eq.value || r[camel(eq.column)] === eq.value
    );
  const q = {
    from(t) {
      tableName = t?.[Symbol.for("drizzle:Name")] ?? tableName;
      return q;
    },
    where(c) {
      eq = extractEq(c) ?? eq;
      return q;
    },
    limit: async () => rows(),
    orderBy: () => q,
    then: (res, rej) => {
      try {
        const m = rows();
        res(isCount ? [{ value: m.length }] : m);
      } catch (e) {
        rej(e);
      }
    },
  };
  return q;
}

const dbMock = {
  select: (f) => makeSelect(f),
  insert: () => ({
    values: () => ({
      onConflictDoUpdate: () => ({ returning: async () => [], catch: async () => {} }),
      returning: async () => [],
    }),
  }),
  update: () => ({ set: () => ({ where: () => ({ catch: async () => {} }) }) }),
  execute: async () => [],
  transaction: async (fn) => fn(dbMock),
};

setDbForTests(dbMock);
setRedisForTests(null);
clearAdminRuntimeCache?.();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${err?.message ?? err}`);
    failed++;
  }
}

const makeCtx = (uid) => {
  const replies = [];
  return {
    replies,
    ctx: {
      from: { id: uid, first_name: "t" },
      chat: { id: uid, type: "private" },
      message: { message_id: 1, text: BTN.settings },
      reply: async (text, opts) => {
        replies.push({ text, opts });
        return {};
      },
      replyWithChatAction: async () => {},
      api: { deleteMessage: async () => {} },
    },
  };
};

console.log("\nمسیریابی دکمهٔ تنظیمات:");

await test("برچسب دکمه همان چیزی است که هندلر می‌گیرد", () => {
  assert.equal(BTN.settings, "⚙️ تنظیمات");
});

await test("بدون OWNER_ID: openAdminPanel پیام تشخیصی می‌دهد، نه راهنمای ارز", async () => {
  delete process.env.OWNER_ID;
  const { ctx, replies } = makeCtx(555);
  await openAdminPanel(ctx);
  assert.equal(replies.length, 1, "باید یک پیام بدهد");
  const text = replies[0].text;
  assert.ok(text.includes("OWNER_ID"), `پیام باید به OWNER_ID اشاره کند: ${text}`);
  assert.ok(
    !text.includes("دکمه‌های پایین صفحه"),
    "نباید به fallback جستجوی ارز بیفتد"
  );
});

await test("با OWNER_ID: مالک پنل کامل می‌گیرد", async () => {
  process.env.OWNER_ID = "8358596161";
  const { ctx, replies } = makeCtx(8358596161);
  await openAdminPanel(ctx);
  const kb = replies[0]?.opts?.reply_markup;
  assert.ok(kb, `کیبورد ندارد؛ متن: ${replies[0]?.text?.slice(0, 150)}`);
  assert.ok((kb.inline_keyboard ?? []).length > 0, "کیبورد خالی است");
});

await test("غیرادمین: پیام آیدی خودش را نشان می‌دهد", async () => {
  process.env.OWNER_ID = "8358596161";
  const { ctx, replies } = makeCtx(999888777);
  await openAdminPanel(ctx);
  assert.ok(
    replies[0].text.includes("999888777"),
    `آیدی کاربر باید در پیام باشد: ${replies[0].text}`
  );
});

console.log(failed === 0 ? "\n✅ همهٔ تست‌های مسیریابی موفق" : `\n${failed} تست ناموفق`);
process.exit(failed === 0 ? 0 : 1);
