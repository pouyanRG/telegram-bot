/**
 * تست مسیریابی آپدیت‌ها بین پردازش درون‌درخواستی و after().
 * اجرا: node scripts/test-webhook-routing.mjs
 *
 * باگ واقعی که این تست می‌گیرد:
 * وقتی همهٔ آپدیت‌ها (حتی فشردن یک دکمه) با after() پردازش شوند و after()
 * اجرا نشود، تلگرام 200 گرفته و آپدیت را دوباره نمی‌فرستد و هیچ خطایی هم
 * ثبت نمی‌شود — نتیجه: دکمه کاملاً ساکت می‌ماند.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".webhook-routing-"));
const entry = join(dir, "e.ts");
writeFileSync(
  entry,
  `export { isHeavyUpdate, shouldProcessInline } from ${JSON.stringify(
    join(root, "lib/webhookRouting")
  )};\n`,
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
const { isHeavyUpdate, shouldProcessInline } = await import(`file://${out}`);

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${err?.message ?? err}`);
    failed++;
  }
};

const msg = (extra = {}, text) => ({
  update_id: 1,
  message: {
    message_id: 1,
    date: 0,
    chat: { id: 1, type: "private" },
    from: { id: 1, is_bot: false, first_name: "t" },
    ...(text ? { text } : {}),
    ...extra,
  },
});

console.log("\nمسیریابی آپدیت:");

test("دکمهٔ شیشه‌ای سبک است → inline", () => {
  const u = {
    update_id: 1,
    callback_query: {
      id: "1",
      from: { id: 1, is_bot: false, first_name: "t" },
      chat_instance: "x",
      data: "menu:settings",
    },
  };
  assert.equal(isHeavyUpdate(u), false);
  assert.equal(shouldProcessInline(u), true);
});

test("متن «⚙️ تنظیمات» سبک است → inline (باگ اصلی)", () => {
  const u = msg({}, "⚙️ تنظیمات");
  assert.equal(isHeavyUpdate(u), false, "فشردن دکمه نباید به after سپرده شود");
  assert.equal(shouldProcessInline(u), true);
});

test("ویس سنگین است → after", () => {
  const u = msg({ voice: { file_id: "a", duration: 5, file_size: 1000 } });
  assert.equal(isHeavyUpdate(u), true);
});

test("ویدیو مسیج سنگین است → after", () => {
  const u = msg({ video_note: { file_id: "a", length: 240, duration: 5, file_size: 1000 } });
  assert.equal(isHeavyUpdate(u), true);
});

test("عکس سنگین است → after", () => {
  const u = msg({ photo: [{ file_id: "a", width: 100, height: 100, file_size: 1000 }] });
  assert.equal(isHeavyUpdate(u), true);
});

test("استیکر سبک است → inline", () => {
  const u = msg({
    sticker: { file_id: "a", width: 512, height: 512, is_animated: false, is_video: false },
  });
  assert.equal(isHeavyUpdate(u), false);
});

test("آپدیت بدون پیام (مثل inline_query) سبک است", () => {
  assert.equal(shouldProcessInline({ update_id: 1 }), true);
});

console.log(failed === 0 ? "\n✅ همهٔ تست‌های مسیریابی وبهوک موفق" : `\n${failed} تست ناموفق`);
process.exit(failed === 0 ? 0 : 1);
