/**
 * تست UX بخش دانلودر با یک Context جعلی — بدون تلگرام واقعی و بدون شبکه.
 * اجرا: node scripts/test-downloader-ux.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "downloader-ux-"));
const entry = join(dir, "entry.ts");

writeFileSync(
  entry,
  [
    `export { registerDownloader, handleDownloaderText, sendDownloaderGuide } from ${JSON.stringify(
      join(root, "lib/downloader/handler")
    )};`,
    `export { parseDownloaderLink } from ${JSON.stringify(join(root, "lib/downloader/types"))};`,
    `export { mainMenu, downloaderMenu, BTN } from ${JSON.stringify(join(root, "lib/menu"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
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

const outFile = join(root, ".arena-downloader-ux-bundle.mjs");
writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");
const m = await import("file://" + outFile + `?t=${Date.now()}`);

// ---------- زیرساخت جعلی ----------
const redisStore = new Map();
m.setRedisForTests({
  async get(k) {
    return redisStore.has(k) ? redisStore.get(k) : null;
  },
  async set(k, v) {
    redisStore.set(k, v);
    return "OK";
  },
  async del(...keys) {
    let n = 0;
    for (const k of keys) if (redisStore.delete(k)) n++;
    return n;
  },
});

const dbStore = { downloader_cache: new Map(), cache: new Map() };
const { getTableName } = await import("drizzle-orm");
const tableName = (t) => (typeof t === "string" ? t : getTableName(t));
function makeDb() {
  const chainSelect = () => {
    const st = {};
    const c = {
      from(t) {
        st.t = tableName(t);
        return c;
      },
      where(cond) {
        st.eq = cond?.__eq;
        return c;
      },
      limit() {
        return c;
      },
      then(res) {
        const rows = [...(dbStore[st.t]?.values() ?? [])].filter(
          (r) => !st.eq || r[st.eq.column] === st.eq.value
        );
        res(rows);
      },
    };
    return c;
  };
  const chainInsert = (t) => {
    const st = { t: tableName(t) };
    const c = {
      values(v) {
        st.v = v;
        return c;
      },
      onConflictDoUpdate(cfg) {
        st.cfg = cfg;
        return c;
      },
      then(res) {
        const key = st.cfg?.target?.__col;
        const map = dbStore[st.t];
        map.set(key ? st.v[key] : `${map.size}`, { ...(map.get(st.v[key]) ?? {}), ...st.v });
        res([st.v]);
      },
    };
    return c;
  };
  return {
    select: chainSelect,
    insert: (t) => chainInsert(t),
    update: (t) => {
      const st = { t: tableName(t) };
      const c = {
        set(v) {
          st.v = v;
          return c;
        },
        where(cond) {
          st.eq = cond?.__eq;
          return c;
        },
        then(res) {
          for (const [k, r] of dbStore[st.t] ?? []) {
            if (!st.eq || r[st.eq.column] === st.eq.value) dbStore[st.t].set(k, { ...r, ...st.v });
          }
          res([]);
        },
      };
      return c;
    },
    delete: (t) => {
      const st = { t: tableName(t) };
      const c = {
        where(cond) {
          st.eq = cond?.__eq;
          return c;
        },
        then(res) {
          for (const [k, r] of dbStore[st.t] ?? []) {
            if (!st.eq || r[st.eq.column] === st.eq.value) dbStore[st.t].delete(k);
          }
          res([]);
        },
      };
      return c;
    },
  };
}
m.setDbForTests(makeDb());

// ---------- رکورد همه‌ی فراخوانی‌ها ----------
function createFakeCtx({ userId = 1, text = "" } = {}) {
  const log = [];
  const reply = async (msg, extra) => {
    log.push({ op: "reply", msg, extra });
    return { message_id: log.length };
  };
  const ctx = {
    from: { id: userId, first_name: "Test" },
    chat: { id: userId },
    message: { message_id: 100, text },
    api: {
      deleteMessage: async () => log.push({ op: "deleteStatus" }),
      editMessageText: async (_c, _m, txt) => {
        log.push({ op: "editStatus", txt });
      },
    },
    reply,
    replyWithChatAction: async () => log.push({ op: "chatAction" }),
    replyWithVideo: async (_f, extra) => {
      log.push({ op: "video", extra });
      return { video: { file_id: "VIDEO_FILE_ID", width: 720, height: 1280 } };
    },
    replyWithPhoto: async (_f, extra) => {
      log.push({ op: "photo", extra });
      return { photo: [{ file_id: "PHOTO_FILE_ID", width: 1080, height: 1080 }] };
    },
    answerCallbackQuery: async () => log.push({ op: "answerCb" }),
    deleteMessage: async () => log.push({ op: "deleteMessage" }),
    log,
  };
  return ctx;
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

// ثبت هندلرها روی یک bot جعلی
const handlers = { hears: new Map(), callbacks: new Map() };
const fakeBot = {
  hears: (label, fn) => handlers.hears.set(label, fn),
  callbackQuery: (data, fn) => handlers.callbacks.set(data, fn),
};
m.registerDownloader(fakeBot);

await test("منو: نام جدید دکمهٔ دانلودر در منوی اصلی وجود دارد", () => {
  assert.equal(m.BTN.downloader, "⚡️ دانلودر  Instagram & TikTok");
  const menu = m.mainMenu(false);
  const flat = menu.keyboard.flat();
  assert.ok(flat.includes(m.BTN.downloader), "دکمهٔ دانلودر باید در منو باشد");
  const dm = m.downloaderMenu();
  assert.deepEqual(dm.keyboard, [[m.BTN.cancel]], "منوی دانلودر فقط دکمهٔ لغو دارد");
});

await test("منو: ثبت هندلر دکمه و callback", () => {
  assert.ok(handlers.hears.has(m.BTN.downloader));
  assert.ok(handlers.callbacks.has("menu:downloader"));
  assert.ok(handlers.callbacks.has("downloader:cancel"));
});

await test("ورود: پیام راهنما + منوی لغو ارسال می‌شود", async () => {
  const ctx = createFakeCtx();
  await m.sendDownloaderGuide(ctx);
  const last = ctx.log.at(-1);
  assert.equal(last.op, "reply");
  assert.match(last.msg, /اینستاگرام/);
  assert.match(last.msg, /تیک‌تاک/);
  assert.deepEqual(last.extra.reply_markup.keyboard, [[m.BTN.cancel]]);
});

await test("لینک نامعتبر در حالت دانلودر: پیام راهنما، بدون کرش", async () => {
  const ctx = createFakeCtx({ text: "https://example.com/abc" });
  await m.handleDownloaderText(ctx);
  const last = ctx.log.at(-1);
  assert.equal(last.op, "reply");
  assert.match(last.msg, /اینستاگرام|تیک‌تاک/);
});

console.log(failures ? `\n${failures} تست ناموفق` : "\n✅ همهٔ تست‌های UX موفق");
process.exit(failures ? 1 : 0);
