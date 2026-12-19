/**
 * تست کامل رندر پنل ادمین با Context جعلی — بدون تلگرام.
 * اجرا: node scripts/test-admin-render.mjs
 *
 * هدف: هر خطای احتمالی در showSettings (HTML، کوئری، دکمه‌ها) قبل از
 * رسیدن به کاربر گرفته شود.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".admin-render-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const entry = join(dir, "e.ts");

writeFileSync(
  entry,
  [
    `export { registerAdminPanel } from ${JSON.stringify(join(root, "lib/adminPanel"))};`,
    `export { BTN, mainMenu } from ${JSON.stringify(join(root, "lib/menu"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
    `export { clearAdminRuntimeCache } from ${JSON.stringify(join(root, "lib/adminControls"))};`,
    `export { clearAdminPanelStatsCacheForTests } from ${JSON.stringify(join(root, "lib/adminPanelStatsCache"))};`,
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
const mod = await import(`file://${out}`);
const {
  registerAdminPanel,
  BTN,
  setDbForTests,
  setRedisForTests,
  clearAdminRuntimeCache,
  clearAdminPanelStatsCacheForTests,
} = mod;

// ---------- دیتابیس جعلی ----------
const OWNER = 8358596161;
// isOwner() مقدار OWNER_ID را می‌خواند؛ در محیط تست باید ست شود
process.env.OWNER_ID = String(OWNER);

const store = {
  admins: new Map(),
  users: new Map([[OWNER, { id: OWNER, telegramId: OWNER, username: "owner", firstName: "Tester", isBanned: false, banUntil: null, proUntil: null }]]),
  feedback: new Map([[1, {
    id: 1,
    userId: OWNER,
    message: "Please improve this feature.",
    status: "pending",
    handledBy: null,
    handledAt: null,
    createdAt: new Date("2025-01-01T00:00:00Z"),
  }]]),
  operational_errors: new Map([[1, { id: 1, resolvedAt: null }]]),
  cache: new Map(),
};

/** خواندن شرط eq از زنجیرهٔ drizzle */
function extractEq(cond) {
  const chunks = cond?.queryChunks ?? [];
  let column;
  let value;
  let seenValue = false;
  for (const ch of chunks) {
    if (ch && typeof ch === "object") {
      if (ch.constructor?.name === "Param" && !seenValue) {
        value = ch.value;
        seenValue = true;
      } else if (ch.name && ch.table && !column) {
        column = ch.name;
      }
    }
  }
  if (!column || !seenValue) return null;
  return { column, value };
}

const camel = (snake) => snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const rowMatches = (row, eq) =>
  !eq || row[eq.column] === eq.value || row[camel(eq.column)] === eq.value;

function makeQuery(tableName) {
  const st = { t: tableName, eq: null, where: false };
  const rowsOf = () => [...(store[st.t]?.values() ?? [])].filter((r) => rowMatches(r, st.eq));
  const q = {
    from(t) {
      st.t = t?.[Symbol.for("drizzle:Name")] ?? st.t;
      return q;
    },
    where(cond) {
      st.where = true;
      st.eq = extractEq(cond) ?? st.eq;
      return q;
    },
    limit: async () => rowsOf(),
    orderBy: () => q,
    then(resolve, reject) {
      try {
        const rows = rowsOf();
        // شمارش: یک ستون با نام value
        const isCount = Object.keys(rows[0] ?? { value: 0 }).length === 1;
        resolve(isCount && rows.length === 0 ? [] : rows);
      } catch (e) {
        reject(e);
      }
    },
  };
  return q;
}

/**
 * select(): هر ستونِ خواسته‌شده را از ردیف‌ها برمی‌گرداند.
 * count() در drizzle یک SQL expression است؛ در mock تشخیص می‌دهیم که
 * کوئری فقط شمارش می‌خواهد و عدد برمی‌گردانیم.
 */
function makeSelect() {
  let tableName = "users";
  let eq = null;
  let isCount = false;

  const rows = () => [...(store[tableName]?.values() ?? [])].filter((r) => rowMatches(r, eq));

  const q = {
    from(table) {
      tableName = table?.[Symbol.for("drizzle:Name")] ?? tableName;
      return q;
    },
    where(cond) {
      eq = extractEq(cond) ?? eq;
      return q;
    },
    limit: () => q,
    offset: () => q,
    orderBy: () => q,
    then(resolve, reject) {
      try {
        const matched = rows();
        resolve(isCount ? [{ value: matched.length }] : matched);
      } catch (e) {
        reject(e);
      }
    },
  };

  return { q, markCount: () => (isCount = true) };
}

const auditActions = [];
let adminSummaryExecutions = 0;
const dbMock = {
  select: (fields) => {
    const { q, markCount } = makeSelect();
    if (fields && typeof fields === "object" && "value" in fields) markCount();
    return q;
  },
  insert: (table) => ({
    values: (row) => {
      if (table?.[Symbol.for("drizzle:Name")] === "admin_audit_logs") auditActions.push(row);
      return {
        onConflictDoUpdate: () => ({ returning: async () => [], catch: async () => {} }),
        returning: async () => [],
      };
    },
  }),
  update: () => ({ set: () => ({ where: () => ({ catch: async () => {} }) }) }),
  delete: (table) => {
    const tableName = table?.[Symbol.for("drizzle:Name")];
    return {
      where: (condition) => {
        const eq = extractEq(condition);
        const remove = () => {
          const tableRows = store[tableName];
          if (!tableRows) return [];
          const deleted = [];
          for (const [key, row] of tableRows) {
            if (rowMatches(row, eq)) {
              tableRows.delete(key);
              deleted.push(row);
            }
          }
          return deleted;
        };
        return {
          returning: async () => remove(),
          then: (resolve, reject) => {
            try {
              resolve(remove());
            } catch (error) {
              reject(error);
            }
          },
        };
      },
    };
  },
  execute: async () => [{
    total_users: store.users.size,
    active_users: store.users.size,
    pending_feedback: [...store.feedback.values()].filter((row) => row.status === "pending").length,
    open_errors: [...store.operational_errors.values()].filter((row) => row.resolvedAt === null).length,
  }],
  transaction: async (fn) => {
    adminSummaryExecutions++;
    return fn(dbMock);
  },
};

setDbForTests(dbMock);
setRedisForTests(null);
clearAdminRuntimeCache?.();
clearAdminPanelStatsCacheForTests?.();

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

// ---------- ربات و Context جعلی ----------
const handlers = { hears: new Map(), callback: new Map(), on: [] };

const fakeBot = {
  hears(label, fn) {
    handlers.hears.set(label, fn);
  },
  callbackQuery(data, fn) {
    handlers.callback.set(data, fn);
  },
  on(evt, fn) {
    handlers.on.push({ evt, fn });
  },
  command() {},
  use() {},
};

registerAdminPanel(fakeBot);

async function invokeCallback(data, ctx) {
  let selected;
  for (const [matcher, handler] of handlers.callback) {
    const match = matcher instanceof RegExp ? data.match(matcher) : matcher === data ? [data] : null;
    if (match) selected = { handler, match };
  }
  assert.ok(selected, `callback handler not found for ${data}`);
  ctx.callbackQuery = { data };
  ctx.match = selected.match;
  await selected.handler(ctx);
}

function makeCtx(uid, { callback = false } = {}) {
  const replies = [];
  const edits = [];
  const ctx = {
    from: { id: uid, first_name: "tester" },
    chat: { id: uid, type: "private" },
    message: { message_id: 1, text: BTN.settings },
    callbackQuery: callback ? { data: "menu:settings" } : undefined,
    reply: async (text, opts) => {
      replies.push({ text, opts });
      return {};
    },
    replyWithPhoto: async (photo, opts) => {
      replies.push({ text: opts?.caption ?? "", opts, photo: true });
      return {};
    },
    editMessageText: async (text, opts) => {
      edits.push({ text, opts });
      return {};
    },
    answerCallbackQuery: async (arg) => {
      edits.push({ alert: arg });
      return {};
    },
    api: { deleteMessage: async () => {} },
  };
  return { ctx, replies, edits };
}

console.log("\nرندر پنل ادمین:");

await test("دکمهٔ تنظیمات برای مالک پیام می‌فرستد (بدون throw)", async () => {
  const handler = handlers.hears.get(BTN.settings);
  assert.ok(handler, "هندلر BTN.settings ثبت نشده");
  const { ctx, replies } = makeCtx(OWNER);
  const summaryExecutionsBefore = adminSummaryExecutions;
  await handler(ctx);
  assert.equal(adminSummaryExecutions - summaryExecutionsBefore, 1, "آمار خلاصه باید با یک aggregate query خوانده شود");
  assert.equal(replies.length, 1, "باید دقیقاً یک پیام بفرستد");
  assert.ok(
    !replies[0].text.includes("ادمین نیست"),
    `پیام غیرمنتظره: ${replies[0].text.slice(0, 120)}`
  );
});

await test("پیام پنل HTML متوازن دارد", async () => {
  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  await handler(ctx);
  const text = replies[0]?.text ?? "";
  const opens = (text.match(/<(b|i|code|blockquote)>/g) ?? []).length;
  const closes = (text.match(/<\/(b|i|code|blockquote)>/g) ?? []).length;
  assert.equal(opens, closes, `تگ باز/بسته برابر نیست:\n${text}`);
});

await test("کیبورد پنل ساخته می‌شود", async () => {
  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  await handler(ctx);
  const kb = replies[0]?.opts?.reply_markup;
  assert.ok(kb, `reply_markup ندارد؛ متن پیام: ${replies[0]?.text?.slice(0, 200)}`);
  const buttons = kb?.inline_keyboard ?? [];
  assert.ok(buttons.length > 0, "کیبورد خالی است");
});

await test("اگر یکی از کوئری‌ها خطا بدهد، پنل باز هم باز می‌شود", async () => {
  // دیتابیس را طوری خراب می‌کنیم که شمارش کاربران خطا بدهد
  const broken = {
    ...dbMock,
    execute: async () => {
      throw new Error("simulated summary query failure");
    },
    transaction: async (fn) => fn(broken),
  };
  setDbForTests(broken);
  clearAdminRuntimeCache?.();
  clearAdminPanelStatsCacheForTests?.();

  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  await handler(ctx);

  setDbForTests(dbMock);
  clearAdminRuntimeCache?.();
  clearAdminPanelStatsCacheForTests?.();

  assert.ok(replies.length >= 1, "با وجود خطای کوئری هم باید پیام بدهد");
  assert.ok(
    !replies[0].text.includes("ادمین نیست"),
    `نباید کاربر را غیرادمین بداند: ${replies[0].text.slice(0, 120)}`
  );
  assert.ok(
    replies[0].text.includes("پنل مدیریت"),
    `باید پنل را نشان دهد: ${replies[0].text.slice(0, 120)}`
  );
});


await test("کوئری گیرکرده (هرگز settle نمی‌شود) پنل را قفل نمی‌کند", async () => {
  // بدترین حالت: کوئری نه resolve می‌شود نه reject — مثل سرور پستگرسی که
  // پاسخ نمی‌دهد. پیش از این اصلاح، Promise.all برای همیشه معلق می‌ماند
  // و کاربر سکوت مطلق می‌دید (دقیقاً همان الگوی «profile و queries ثبت
  // شدند ولی render هرگز»).
  process.env.PANEL_QUERY_TIMEOUT_MS = "120";
  const hang = () =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") return () => {}; // هرگز settle نمی‌شود
          return () => hang();
        },
      }
    );
  const hanging = {
    ...dbMock,
    execute: () => hang(),
    transaction: (fn) => fn(hanging),
  };
  setDbForTests(hanging);
  clearAdminRuntimeCache?.();
  clearAdminPanelStatsCacheForTests?.();

  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  const t0 = Date.now();
  await handler(ctx);
  const elapsed = Date.now() - t0;

  setDbForTests(dbMock);
  clearAdminRuntimeCache?.();
  clearAdminPanelStatsCacheForTests?.();
  delete process.env.PANEL_QUERY_TIMEOUT_MS;

  assert.ok(elapsed < 3000, `پنل بیش از حد منتظر ماند: ${elapsed}ms`);
  assert.ok(replies.length >= 1, "با کوئری گیرکرده هم باید پیام بدهد");
});

await test("خطای ارسال تلگرام (GrammyError) کاربر را بی‌جواب نمی‌گذارد", async () => {
  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  const realReply = ctx.reply;
  let calls = 0;
  ctx.reply = async (text, opts) => {
    calls++;
    if (calls === 1) {
      // HTML نامعتبر / پیام ردشده
      const err = new Error("Bad Request: can't parse entities");
      err.name = "GrammyError";
      throw err;
    }
    return realReply(text, opts);
  };
  await handler(ctx);
  assert.ok(replies.length >= 1, "بعد از خطای تلگرام باید پیام جایگزین بفرستد");
});

await test("مسیر تنظیمات هرگز بی‌صدا شکست نمی‌خورد", async () => {
  // خطای غیرمنتظره در همان ابتدای کار: باید پیام داده شود
  const handler = handlers.hears.get(BTN.settings);
  const { ctx, replies } = makeCtx(OWNER);
  setDbForTests({
    ...dbMock,
    select: () => {
      throw new Error("unexpected boom");
    },
  });
  clearAdminRuntimeCache?.();
  await handler(ctx);
  setDbForTests(dbMock);
  clearAdminRuntimeCache?.();
  assert.ok(replies.length >= 1, `هیچ پیامی نفرستاد — سکوت مطلق`);
});

await test("feature ها با یک کوئری خوانده می‌شوند نه شش کوئری", async () => {
  let cacheSelects = 0;
  setDbForTests({
    ...dbMock,
    select: (fields) => {
      const q = dbMock.select(fields);
      const wrap = new Proxy(q, {
        get(target, prop) {
          if (prop === "from") {
            return (t) => {
              const name = t?.[Symbol.for("drizzle:Name")];
              if (name === "cache") cacheSelects++;
              return target.from(t);
            };
          }
          return Reflect.get(target, prop);
        },
      });
      return wrap;
    },
  });
  clearAdminRuntimeCache?.();
  const handler = handlers.hears.get(BTN.settings);
  const { ctx } = makeCtx(OWNER);
  await handler(ctx);
  setDbForTests(dbMock);
  clearAdminRuntimeCache?.();
  assert.ok(cacheSelects <= 2, `تعداد کوئری cache زیاد است: ${cacheSelects}`);
});

await test("کاربر بدون مجوز نمی‌تواند بازخورد را حذف کند", async () => {
  const { ctx, edits } = makeCtx(OWNER + 1, { callback: true });
  await invokeCallback("admin:fb:delete:confirm:1", ctx);
  assert.ok(store.feedback.has(1), "بازخورد نباید بدون مجوز حذف شود");
  assert.equal(edits.at(-1)?.alert?.show_alert, true, "باید پیام منع دسترسی نشان داده شود");
});

await test("حذف بازخورد نیازمند تأیید است و بعد از تأیید حذف می‌شود", async () => {
  const details = makeCtx(OWNER, { callback: true });
  await invokeCallback("admin:feedback:item:1", details.ctx);
  const detailButtons = details.edits.at(-1)?.opts?.reply_markup?.inline_keyboard?.flat() ?? [];
  assert.ok(
    detailButtons.some((button) => button.callback_data === "admin:fb:delete:1"),
    "دکمهٔ حذف در صفحهٔ جزئیات نیست"
  );

  const confirmation = makeCtx(OWNER, { callback: true });
  await invokeCallback("admin:fb:delete:1", confirmation.ctx);
  assert.match(confirmation.edits.at(-1)?.text ?? "", /قابل بازگشت نیست/);
  const confirmButtons = confirmation.edits.at(-1)?.opts?.reply_markup?.inline_keyboard?.flat() ?? [];
  assert.ok(
    confirmButtons.some((button) => button.callback_data === "admin:fb:delete:confirm:1"),
    "دکمهٔ تأیید حذف نیست"
  );
  assert.ok(store.feedback.has(1), "قبل از تأیید، بازخورد نباید حذف شود");

  const result = makeCtx(OWNER, { callback: true });
  await invokeCallback("admin:fb:delete:confirm:1", result.ctx);
  assert.equal(store.feedback.has(1), false, "بازخورد پس از تأیید حذف نشد");
  assert.match(result.edits.find((edit) => edit.alert)?.alert?.text ?? "", /حذف شد/);
  assert.match(result.edits.at(-1)?.text ?? "", /مدیریت بازخوردها/);
  assert.equal(auditActions.at(-1)?.action, "feedback.delete", "حذف باید در گزارش مدیریتی ثبت شود");
  assert.equal(auditActions.at(-1)?.targetId, null);
  assert.equal(auditActions.at(-1)?.details?.feedbackId, 1);
});

console.log(
  failed === 0 ? "\n✅ همهٔ تست‌های رندر پنل موفق" : `\n${failed} تست ناموفق`
);
process.exit(failed === 0 ? 0 : 1);
