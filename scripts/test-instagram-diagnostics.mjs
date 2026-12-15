/**
 * تست‌های Diagnostic Logging برای دانلودر اینستاگرام (GraphQL، Embed، Mirror).
 *
 * اجرا: node scripts/test-instagram-diagnostics.mjs
 *
 * پوشش:
 *  - ثبت لاگ مستقل برای هر سه Provider + خلاصهٔ درخواست با Correlation ID مشترک
 *  - یکتا بودن Correlation ID بین درخواست‌های مختلف
 *  - ثبت دقیق نام Provider، مدت اجرا، HTTP status، علت شکست، empty response، parse failure،
 *    timeout/abort، وضعیت Provider هنگام پایان Race Window و علت نهایی شکست
 *  - پایان Race Window (8000ms) با mock.timers بدون تغییر زمان‌بندی واقعی
 *  - ثبت late settlement برای Providerهایی که پس از پایان Race Window کامل می‌شوند
 *  - تشخیص timeout ددلاین pipeline و لینک کوتاه (/share/reel/...)
 *  - تأیید عدم تغییر رفتار دانلودر (ترتیب Providerها، خروجی، ادغام fallback،
 *    و رفتار فعلی all_settled_last_null)
 *  - عدم ثبت اطلاعات حساس (Cookie، Token، Authorization، لینک کامل، shortcode خام،
 *    آدرس CDN، هدر Location و پیام خام خطا)
 *  - عدم تولید لاگ اینستاگرام برای درخواست‌های تیک‌تاک یا لینک‌های نامعتبر
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".ig-diag-test-"));

let failures = 0;
let passed = 0;

try {
  const entry = join(dir, "entry.ts");
  writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(join(root, "lib/downloader/types"))};`,
      `export * from ${JSON.stringify(join(root, "lib/downloader/providers"))};`,
      `export * from ${JSON.stringify(join(root, "lib/downloader/pipeline"))};`,
      `export * from ${JSON.stringify(join(root, "lib/downloader/instagramDiagnostics"))};`,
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
        name: "alias-and-externals",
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

  const outFile = join(dir, "bundle.mjs");
  writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");
  const m = await import(pathToFileURL(outFile).href);

  // Redis/DB خالی برای عبور بدون خطا در resolveDownloaderFromText
  const emptyChain = {
    from: () => emptyChain,
    where: () => emptyChain,
    limit: () => emptyChain,
    then: (resolve) => resolve([]),
  };
  m.setDbForTests({ select: () => emptyChain });
  m.setRedisForTests({ async get() { return null; } });

  const IG_VIDEO = {
    data: {
      xdt_shortcode_media: {
        is_video: true,
        video_url: "https://scontent.cdninstagram.com/v/reel.mp4?oh=SECRET_SUCCESS_SIG",
        display_url: "https://scontent.cdninstagram.com/v/cover.jpg?oh=SECRET_COVER_SIG",
        video_duration: 14.2,
        dimensions: { width: 1080, height: 1920 },
        owner: { username: "secret_author_handle", full_name: "Secret Author" },
        edge_media_to_caption: { edges: [{ node: { text: "SECRET_CAPTION_TEXT" } }] },
      },
    },
  };

  const IG_EMBED_HTML = `<html><script>{"contextJSON":${JSON.stringify(
    JSON.stringify({ gql_data: IG_VIDEO.data })
  )}}</script></html>`;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  function jsonRes(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }

  async function captureLogs(fn) {
    const rawLines = [];
    const events = [];
    const origInfo = console.info;
    const origWarn = console.warn;

    const record = (level, args) => {
      const text = args.map((a) => String(a)).join(" ");
      rawLines.push({ level, text });
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.event === "string" && parsed.event.startsWith("instagram_")) {
          events.push({ level, data: parsed, raw: text });
        }
      } catch {
        // خروجی غیراینستاگرامی
      }
    };

    console.info = (...args) => record("info", args);
    console.warn = (...args) => record("warn", args);
    try {
      const value = await fn({ rawLines, events });
      return { value, rawLines, events };
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
    }
  }

  function byEvent(events, name) {
    return events.filter((e) => e.data.event === name).map((e) => e.data);
  }

  function providerMap(events) {
    const map = new Map();
    for (const ev of byEvent(events, "instagram_provider_result")) {
      map.set(ev.provider, ev);
    }
    return map;
  }

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (err) {
      failures++;
      console.error(`  ❌ ${name}\n     ${err?.stack || err?.message || err}`);
    } finally {
      m.setDownloaderFetchForTests(null);
      mock.timers.reset();
    }
  }

  console.log("\nتست‌های Diagnostic Logging اینستاگرام:");

  // 1. Success (early win via GraphQL) + late settlement + correlation ID
  await test("موفقیت با early win در GraphQL: لاگ مستقل هر سه Provider + late settlement + Correlation ID مشترک", async () => {
    const embedGate = deferred();
    const mirrorGate = deferred();
    const callOrder = [];

    m.setDownloaderFetchForTests(async (url, init) => {
      callOrder.push({ url, method: init?.method ?? "GET" });
      if (url.includes("/graphql/query")) return jsonRes(IG_VIDEO);
      if (url.includes("/embed/captioned/")) {
        await embedGate.promise;
        return new Response("<html>login</html>", { status: 429 });
      }
      if (init?.method === "HEAD") {
        await mirrorGate.promise;
        return new Response(null, { status: 200 });
      }
      return jsonRes({ videos: ["https://cdn.example.com/m.mp4"] });
    });

    const { value, events } = await captureLogs(async () => {
      const res = await m.resolveDownloaderFromText(
        "https://www.instagram.com/reel/C8xYz12AbCd/?igsh=abc"
      );
      return res;
    });

    assert.equal(value.kind, "resolved");
    assert.equal(value.media.provider, "ig-graphql");
    assert.equal(value.media.items[0].type, "video");

    // ترتیب شروع Providerها نباید تغییر کرده باشد: GraphQL -> Embed -> Mirror
    assert.equal(callOrder.length, 3);
    assert.match(callOrder[0].url, /\/graphql\/query$/);
    assert.match(callOrder[1].url, /\/embed\/captioned\/$/);
    assert.equal(callOrder[2].method, "HEAD");

    const providerLogs = byEvent(events, "instagram_provider_result");
    const summaries = byEvent(events, "instagram_request_summary");
    assert.equal(providerLogs.length, 3, "باید دقیقاً ۳ لاگ مستقل Provider ثبت شود");
    assert.equal(summaries.length, 1, "باید دقیقاً ۱ لاگ خلاصهٔ درخواست ثبت شود");

    const cid = summaries[0].correlationId;
    assert.match(cid, UUID_RE);
    for (const ev of providerLogs) {
      assert.equal(ev.correlationId, cid, "Correlation ID باید در همهٔ لاگ‌ها مشترک باشد");
      assert.equal(ev.mediaTypeHint, "reel");
      assert.equal(typeof ev.durationMs, "number");
      assert.ok(ev.durationMs >= 0);
    }

    const pm = providerMap(events);
    const gql = pm.get("ig-graphql");
    assert.equal(gql.statusAtRaceEnd, "succeeded_winner");
    assert.equal(gql.httpStatus, 200);
    assert.equal(gql.failureReason, null);
    assert.equal(gql.emptyResponse, false);
    assert.equal(gql.parseFailure, false);
    assert.equal(gql.timedOut, false);
    assert.equal(gql.aborted, false);
    assert.equal(gql.itemCount, 1);
    assert.equal(gql.hasVideo, true);

    const emb = pm.get("ig-embed");
    assert.equal(emb.statusAtRaceEnd, "pending");
    assert.equal(emb.settled, false);
    assert.equal(emb.inFlightAttempt, "browser");

    const mir = pm.get("ig-mirror");
    assert.equal(mir.statusAtRaceEnd, "pending");
    assert.equal(mir.settled, false);
    assert.equal(mir.inFlightAttempt, "head_probe");

    assert.equal(summaries[0].outcome, "resolved");
    assert.equal(summaries[0].resolutionReason, "resolved");
    assert.equal(summaries[0].raceEndReason, "early_win");
    assert.equal(summaries[0].winnerProvider, "ig-graphql");
    assert.equal(summaries[0].finalFailureReason, null);
    assert.equal(summaries[0].providers["ig-graphql"].statusAtRaceEnd, "succeeded_winner");
    assert.equal(summaries[0].providers["ig-embed"].statusAtRaceEnd, "pending");
    assert.equal(summaries[0].providers["ig-mirror"].statusAtRaceEnd, "pending");

    // پس از پایان Race Window، اگر Embed و Mirror کامل شوند باید late settlement ثبت شود
    const lateCapture = await captureLogs(async () => {
      embedGate.resolve();
      mirrorGate.resolve();
      await flushMicrotasks(15);
    });
    const lateLogs = byEvent(lateCapture.events, "instagram_provider_late_settlement");
    assert.equal(lateLogs.length, 2);
    for (const ev of lateLogs) {
      assert.equal(ev.correlationId, cid);
      assert.equal(ev.statusAtRaceEnd, "pending");
      assert.equal(ev.settledAfterRaceEnd, true);
    }
    const lateEmbed = lateLogs.find((e) => e.provider === "ig-embed");
    assert.equal(lateEmbed.lateOutcome, "failed");
    assert.equal(lateEmbed.httpStatus, 429);
    assert.equal(lateEmbed.attemptCount, 2);

    const lateMirror = lateLogs.find((e) => e.provider === "ig-mirror");
    assert.equal(lateMirror.lateOutcome, "succeeded");
    assert.equal(lateMirror.httpStatus, 200);
  });

  // 2. Distinct correlation IDs across requests
  await test("درخواست‌های مجزا Correlation ID یکتا می‌گیرند", async () => {
    m.setDownloaderFetchForTests(async (url) => {
      if (url.includes("/graphql/query")) return new Response(null, { status: 403 });
      if (url.includes("/embed/captioned/")) return new Response(null, { status: 403 });
      return new Response(null, { status: 403 });
    });

    const a = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.instagram.com/reel/SameCode123/")
    );
    const b = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.instagram.com/reel/SameCode123/")
    );
    const sumA = byEvent(a.events, "instagram_request_summary")[0];
    const sumB = byEvent(b.events, "instagram_request_summary")[0];
    assert.notEqual(sumA.correlationId, sumB.correlationId);
    assert.equal(sumA.mediaHash, sumB.mediaHash, "mediaHash برای shortcode یکسان باید برابر باشد");
    assert.equal(sumA.finalFailureReason, "all_providers_http_error");
  });

  // 3. Mixed failure reasons: HTTP error, empty response, parse failure
  await test("شکست ترکیبی: HTTP status، empty response و parse failure برای هر Provider", async () => {
    m.setDownloaderFetchForTests(async (url, init) => {
      if (url.includes("/graphql/query")) {
        return new Response("<html>rate limited</html>", {
          status: 429,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/embed/captioned/")) {
        const ua = String(init?.headers?.["User-Agent"] ?? "");
        if (ua.startsWith("facebookexternalhit")) {
          return new Response('<html>{"contextJSON":"{broken"}</html>', {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response("   ", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.instagram.com/accounts/login/" },
        });
      }
      return new Response("", { status: 200, headers: { "content-type": "application/json" } });
    });

    const { value, events } = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.instagram.com/reel/FailMix1234/")
    );
    assert.equal(value.kind, "not-found");
    assert.equal(value.reason, "media_not_found");

    const pm = providerMap(events);
    const gql = pm.get("ig-graphql");
    assert.equal(gql.httpStatus, 429);
    assert.equal(gql.contentType, "text/html");
    assert.equal(gql.failureReason, "http_error");
    assert.equal(gql.emptyResponse, false);
    assert.equal(gql.parseFailure, false);

    const emb = pm.get("ig-embed");
    assert.equal(emb.attemptCount, 2);
    assert.equal(emb.attempts[0].attempt, "browser");
    assert.equal(emb.attempts[0].emptyResponse, true);
    assert.equal(emb.attempts[0].parseFailure, false);
    assert.equal(emb.attempts[0].failureReason, "empty_response");
    assert.equal(emb.attempts[1].attempt, "facebook_preview");
    assert.equal(emb.attempts[1].emptyResponse, false);
    assert.equal(emb.attempts[1].parseFailure, true);
    assert.equal(emb.attempts[1].failureReason, "json_parse_error");
    assert.equal(emb.parseFailure, true);
    assert.equal(emb.failureReason, "json_parse_error");

    const mir = pm.get("ig-mirror");
    assert.equal(mir.attemptCount, 2);
    assert.equal(mir.attempts[0].attempt, "head_probe");
    assert.equal(mir.attempts[0].httpStatus, 302);
    assert.equal(mir.attempts[0].locationKind, "non_mp4");
    assert.equal(mir.attempts[0].failureReason, "non_mp4_redirect");
    assert.equal(mir.attempts[1].attempt, "ddinstagram_api");
    assert.equal(mir.attempts[1].emptyResponse, true);
    assert.equal(mir.attempts[1].failureReason, "empty_response");
    assert.equal(mir.emptyResponse, true);

    const summary = byEvent(events, "instagram_request_summary")[0];
    assert.equal(summary.outcome, "failed");
    assert.equal(summary.resolutionReason, "media_not_found");
    assert.equal(summary.finalFailureReason, "all_providers_failed");
  });

  // 4. GraphQL specific payloads + UTF-8 BOM compatibility
  await test("GraphQL: تفکیک پاسخ خالی، JSON خراب، login_required، graphql_error، نبود media/video_url و BOM", async () => {
    const cases = [
      {
        body: "",
        ct: "application/json",
        expect: { emptyResponse: true, parseFailure: false, failureReason: "empty_response" },
      },
      {
        body: "<!doctype html><html>login</html>",
        ct: "text/html; charset=utf-8",
        expect: {
          emptyResponse: false,
          parseFailure: true,
          failureReason: "json_parse_error",
          contentType: "text/html",
        },
      },
      {
        body: JSON.stringify({ require_login: true, status: "fail" }),
        ct: "application/json",
        expect: { emptyResponse: false, parseFailure: false, failureReason: "login_required" },
      },
      {
        body: JSON.stringify({ errors: [{ message: "secret token=XYZ", code: 1675004 }] }),
        ct: "application/json",
        expect: { failureReason: "graphql_error", graphqlErrorCode: 1675004 },
      },
      {
        body: JSON.stringify({ data: { xdt_shortcode_media: null } }),
        ct: "application/json",
        expect: { failureReason: "missing_media_node" },
      },
      {
        body: JSON.stringify({ data: { xdt_shortcode_media: { is_video: true } } }),
        ct: "application/json",
        expect: { failureReason: "missing_video_url" },
      },
    ];

    for (const c of cases) {
      m.setDownloaderFetchForTests(
        async () => new Response(c.body, { status: 200, headers: { "content-type": c.ct } })
      );
      const { value, events } = await captureLogs(() => m.fetchInstagramGraphQL("GqlCase123"));
      assert.equal(value, null);
      const ev = byEvent(events, "instagram_provider_result")[0];
      assert.equal(ev.statusAtRaceEnd, "not_in_race");
      assert.equal(ev.httpStatus, 200);
      assert.equal(ev.failureReason, c.expect.failureReason);
      if (c.expect.emptyResponse !== undefined) assert.equal(ev.emptyResponse, c.expect.emptyResponse);
      if (c.expect.parseFailure !== undefined) assert.equal(ev.parseFailure, c.expect.parseFailure);
      if (c.expect.contentType !== undefined) assert.equal(ev.contentType, c.expect.contentType);
      if (c.expect.graphqlErrorCode !== undefined) {
        assert.equal(ev.attempts[0].graphqlErrorCode, c.expect.graphqlErrorCode);
        assert.ok(!events[0].raw.includes("XYZ"));
      }
    }

    // سازگاری با UTF-8 BOM (همانند Response.prototype.json)
    m.setDownloaderFetchForTests(
      async () =>
        new Response("\uFEFF" + JSON.stringify(IG_VIDEO), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    const bom = await captureLogs(() => m.fetchInstagramGraphQL("BomCase123"));
    assert.ok(bom.value);
    assert.equal(bom.value.provider, "ig-graphql");
  });

  // 5. Embed login wall fallback + Mirror paths
  await test("Embed: تشخیص loginWallHint و fallback به facebook_preview؛ Mirror: unsafe redirect و no_valid_media_items", async () => {
    m.setDownloaderFetchForTests(async (_url, init) => {
      const ua = String(init?.headers?.["User-Agent"] ?? "");
      if (ua.startsWith("facebookexternalhit")) {
        return new Response(IG_EMBED_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response('<html><a href="/accounts/login/">Log in</a></html>', {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const emb = await captureLogs(() => m.fetchInstagramEmbed("EmbFb12345"));
    assert.ok(emb.value);
    const embEv = byEvent(emb.events, "instagram_provider_result")[0];
    assert.equal(embEv.failureReason, null);
    assert.equal(embEv.attemptCount, 2);
    assert.equal(embEv.attempts[0].failureReason, "missing_context_json");
    assert.equal(embEv.attempts[0].loginWallHint, true);
    assert.equal(embEv.attempts[1].ok, true);

    // Mirror: unsafe redirect در head_probe و لیست خالی در ddinstagram_api
    m.setDownloaderFetchForTests(async (_url, init) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/private.mp4" },
        });
      }
      return jsonRes({ videos: [], images: [] });
    });
    const mir = await captureLogs(() => m.fetchInstagramMirror("MirEmpty123"));
    assert.equal(mir.value, null);
    const mirEv = byEvent(mir.events, "instagram_provider_result")[0];
    assert.equal(mirEv.attempts[0].locationKind, "unsafe");
    assert.equal(mirEv.attempts[0].failureReason, "unsafe_redirect_url");
    assert.equal(mirEv.attempts[1].failureReason, "no_valid_media_items");
    assert.ok(!mir.events[0].raw.includes("127.0.0.1"));

    // Mirror: JSON خراب در ddinstagram_api
    m.setDownloaderFetchForTests(async (_url, init) => {
      if (init?.method === "HEAD") return new Response(null, { status: 404 });
      return new Response("{invalid", { status: 200, headers: { "content-type": "application/json" } });
    });
    const mirBad = await captureLogs(() => m.fetchInstagramMirror("MirBad1234"));
    assert.equal(mirBad.value, null);
    const mirBadEv = byEvent(mirBad.events, "instagram_provider_result")[0];
    assert.equal(mirBadEv.parseFailure, true);
    assert.equal(mirBadEv.failureReason, "json_parse_error");

    // Mirror: موفقیت از طریق HEAD redirect به mp4
    m.setDownloaderFetchForTests(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example.com/direct.mp4?token=SECRET_MP4_TOKEN" },
      })
    );
    const mirOk = await captureLogs(() => m.fetchInstagramMirror("MirOk12345"));
    assert.ok(mirOk.value);
    assert.equal(mirOk.value.rank, 60);
    const mirOkEv = byEvent(mirOk.events, "instagram_provider_result")[0];
    assert.equal(mirOkEv.httpStatus, 302);
    assert.equal(mirOkEv.attempts[0].locationKind, "mp4");
    assert.ok(!mirOk.events[0].raw.includes("SECRET_MP4_TOKEN"));
  });

  // 6. Abort vs Timeout vs Network error
  await test("تفکیک Abort، Timeout، کد خطای تایم‌اوت شبکه و خطای شبکه", async () => {
    const ac = new AbortController();
    m.setDownloaderFetchForTests(async (_url, init) => {
      return await new Promise((_res, rej) => {
        if (init?.signal?.aborted) {
          rej(new DOMException("The operation was aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener("abort", () => {
          rej(new DOMException("The operation was aborted", "AbortError"));
        });
      });
    });

    const link = m.parseDownloaderLink("https://www.instagram.com/reel/AbortTest1/");
    const aborted = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link, ac.signal);
      ac.abort();
      return await p;
    });
    assert.equal(aborted.value, null);
    for (const ev of byEvent(aborted.events, "instagram_provider_result")) {
      assert.equal(ev.aborted, true);
      assert.equal(ev.timedOut, false);
      assert.equal(ev.abortSource, "caller_signal");
      assert.equal(ev.failureReason, "aborted");
      assert.equal(ev.statusAtRaceEnd, "aborted");
    }
    assert.equal(
      byEvent(aborted.events, "instagram_request_summary")[0].finalFailureReason,
      "all_providers_aborted"
    );

    // TimeoutError با AbortSignal.timeout (تایمر AbortSignal.timeout در Node به‌تنهایی unref است)
    m.setDownloaderFetchForTests(async (_url, init) => {
      return await new Promise((_res, rej) => {
        if (init?.signal?.aborted) {
          rej(init.signal.reason ?? new DOMException("Timed out", "TimeoutError"));
          return;
        }
        init?.signal?.addEventListener("abort", () => {
          rej(init.signal.reason ?? new DOMException("Timed out", "TimeoutError"));
        });
      });
    });
    const keepAlive = setTimeout(() => {}, 200);
    const timedOut = await captureLogs(() =>
      m.fetchInstagramGraphQL("Timeout123", AbortSignal.timeout(25))
    ).finally(() => clearTimeout(keepAlive));
    assert.equal(timedOut.value, null);
    const toEv = byEvent(timedOut.events, "instagram_provider_result")[0];
    assert.equal(toEv.timedOut, true);
    assert.equal(toEv.failureReason, "timeout");
    assert.equal(toEv.abortSource, "caller_signal");

    // کد خطای تایم‌اوت و شبکه
    m.setDownloaderFetchForTests(async () => {
      const err = new TypeError("fetch failed");
      err.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
      throw err;
    });
    const netTo = await captureLogs(() => m.fetchInstagramGraphQL("NetTo12345"));
    const netToEv = byEvent(netTo.events, "instagram_provider_result")[0];
    assert.equal(netToEv.timedOut, true);
    assert.equal(netToEv.aborted, false);
    assert.equal(netToEv.failureReason, "timeout");
    assert.equal(netToEv.attempts[0].errorCode, "UND_ERR_CONNECT_TIMEOUT");

    m.setDownloaderFetchForTests(async () => {
      const err = new TypeError("fetch failed");
      err.cause = { code: "ECONNRESET" };
      throw err;
    });
    const netErr = await captureLogs(() => m.fetchInstagramGraphQL("NetErr1234"));
    const netErrEv = byEvent(netErr.events, "instagram_provider_result")[0];
    assert.equal(netErrEv.timedOut, false);
    assert.equal(netErrEv.aborted, false);
    assert.equal(netErrEv.failureReason, "network_error");
    assert.equal(netErrEv.attempts[0].errorCode, "ECONNRESET");
  });

  // 7. Pipeline deadline timeout without duplicate summaries
  await test("تایم‌اوت ددلاین pipeline: ثبت request_deadline_timeout بدون تکرار لاگ", async () => {
    m.setDownloaderFetchForTests(async (_url, init) => {
      return await new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          rej(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const { value, events } = await captureLogs(async () => {
      const res = await m.resolveDownloaderFromText(
        "https://www.instagram.com/reel/Deadline123/",
        { deadlineMs: 40 }
      );
      await flushMicrotasks(15);
      return res;
    });

    assert.equal(value.kind, "not-found");
    assert.equal(value.reason, "timeout");

    const providerLogs = byEvent(events, "instagram_provider_result");
    const summaries = byEvent(events, "instagram_request_summary");
    assert.equal(providerLogs.length, 3);
    assert.equal(summaries.length, 1, "نباید پس از abort شدن خلاصهٔ تکراری ثبت شود");
    for (const ev of providerLogs) {
      assert.equal(ev.statusAtRaceEnd, "pending");
      assert.equal(ev.timedOut, true);
      assert.equal(ev.aborted, true);
      assert.equal(ev.abortSource, "request_deadline");
      assert.equal(ev.failureReason, "request_deadline_timeout");
    }
    assert.equal(summaries[0].resolutionReason, "timeout");
    assert.equal(summaries[0].finalFailureReason, "request_deadline_timeout");
    assert.equal(summaries[0].stage, "provider_race");
  });

  // 8. Race Window expiration (8000ms) with mock.timers
  await test("پایان Race Window (8000ms): انتخاب Embed موفق و ثبت pending برای Mirror کند", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const mirrorGate = deferred();

    m.setDownloaderFetchForTests(async (url, init) => {
      if (url.includes("/graphql/query")) return new Response(null, { status: 403 });
      if (url.includes("/embed/captioned/")) {
        return new Response(IG_EMBED_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (init?.method === "HEAD") {
        await mirrorGate.promise;
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });

    const link = m.parseDownloaderLink("https://www.instagram.com/reel/RaceWin123/");
    const { value, events } = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link);
      await flushMicrotasks(10);
      mock.timers.tick(8000);
      return await p;
    });

    assert.ok(value);
    assert.equal(value.provider, "ig-embed");
    const pm = providerMap(events);
    assert.equal(pm.get("ig-graphql").statusAtRaceEnd, "failed");
    assert.equal(pm.get("ig-embed").statusAtRaceEnd, "succeeded_winner");
    assert.equal(pm.get("ig-mirror").statusAtRaceEnd, "pending");
    assert.equal(pm.get("ig-mirror").durationMs, 8000);

    const summary = byEvent(events, "instagram_request_summary")[0];
    assert.equal(summary.raceEndReason, "race_window_timeout");
    assert.equal(summary.raceWindowMs, 8000);
    assert.equal(summary.outcome, "resolved");
    assert.equal(summary.finalFailureReason, null);
  });

  await test("پایان Race Window (8000ms) بدون نتیجه: partial_pending و all_pending", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const link = m.parseDownloaderLink("https://www.instagram.com/reel/RaceFail12/");

    // partial pending
    m.setDownloaderFetchForTests(async (url) => {
      if (url.includes("/graphql/query")) return new Response(null, { status: 500 });
      return await new Promise(() => {});
    });
    const partial = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link);
      await flushMicrotasks(10);
      mock.timers.tick(8000);
      return await p;
    });
    assert.equal(partial.value, null);
    assert.equal(
      byEvent(partial.events, "instagram_request_summary")[0].finalFailureReason,
      "race_window_timeout_partial_pending"
    );

    // all pending
    m.setDownloaderFetchForTests(() => new Promise(() => {}));
    const allPending = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link);
      await flushMicrotasks(10);
      mock.timers.tick(8000);
      return await p;
    });
    assert.equal(allPending.value, null);
    assert.equal(
      byEvent(allPending.events, "instagram_request_summary")[0].finalFailureReason,
      "race_window_timeout_all_pending"
    );
  });

  // 9. Exact behavior preservation: all_settled_last_null + normal merge
  await test("حفظ رفتار فعلی دانلودر: گزارش دقیق discarded_lower_rank_result_on_last_null بدون تغییر خروجی", async () => {
    const gqlGate = deferred();
    const mirrorGate = deferred();

    m.setDownloaderFetchForTests(async (url, init) => {
      if (url.includes("/graphql/query")) {
        await gqlGate.promise;
        return new Response(null, { status: 403 });
      }
      if (url.includes("/embed/captioned/")) {
        return new Response(IG_EMBED_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (init?.method === "HEAD") {
        await mirrorGate.promise;
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });

    const link = m.parseDownloaderLink("https://www.instagram.com/reel/LastNull12/");
    const { value, events } = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link);
      await flushMicrotasks(10);
      gqlGate.resolve();
      await flushMicrotasks(10);
      mirrorGate.resolve();
      return await p;
    });

    // خروجی دقیقاً مثل کد قبلی باید null بماند
    assert.equal(value, null);
    const pm = providerMap(events);
    assert.equal(pm.get("ig-embed").statusAtRaceEnd, "succeeded_discarded");
    assert.equal(pm.get("ig-graphql").statusAtRaceEnd, "failed");
    assert.equal(pm.get("ig-mirror").statusAtRaceEnd, "failed");
    const summary = byEvent(events, "instagram_request_summary")[0];
    assert.equal(summary.raceEndReason, "all_settled_last_null");
    assert.equal(summary.resultsCount, 1);
    assert.equal(summary.finalFailureReason, "discarded_lower_rank_result_on_last_null");
  });

  await test("حفظ رفتار فعلی دانلودر: ادغام fallback وقتی آخرین Provider نتیجه می‌دهد", async () => {
    const embedGate = deferred();
    const mirrorGate = deferred();

    m.setDownloaderFetchForTests(async (url, init) => {
      if (url.includes("/graphql/query")) return new Response(null, { status: 403 });
      if (url.includes("/embed/captioned/")) {
        await embedGate.promise;
        return new Response(IG_EMBED_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (init?.method === "HEAD") {
        await mirrorGate.promise;
        return new Response(null, { status: 200 });
      }
      return jsonRes({ videos: ["https://cdn.example.com/mirror-fallback.mp4"] });
    });

    const link = m.parseDownloaderLink("https://www.instagram.com/reel/MergeOk123/");
    const { value, events } = await captureLogs(async () => {
      const p = m.resolveMultiProviderMedia(link);
      await flushMicrotasks(10);
      mirrorGate.resolve();
      await flushMicrotasks(10);
      embedGate.resolve();
      return await p;
    });

    assert.ok(value);
    assert.equal(value.provider, "ig-embed");
    assert.ok(value.fallbacks.some((f) => f.url.includes("mirror-fallback.mp4")));
    const pm = providerMap(events);
    assert.equal(pm.get("ig-embed").statusAtRaceEnd, "succeeded_winner");
    assert.equal(pm.get("ig-mirror").statusAtRaceEnd, "succeeded_fallback");
    assert.equal(pm.get("ig-graphql").statusAtRaceEnd, "failed");
    assert.equal(byEvent(events, "instagram_request_summary")[0].raceEndReason, "all_settled");
  });

  // 10. Short URL (/share/reel/...) diagnostics
  await test("لینک کوتاه /share/reel/: ثبت شکست 429 و موفقیت redirect با Correlation ID مشترک", async () => {
    m.setDownloaderFetchForTests(async () => new Response(null, { status: 429 }));
    const failedShare = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.instagram.com/share/reel/SECRET_SHARE_1/")
    );
    assert.equal(failedShare.value.kind, "not-found");
    assert.equal(failedShare.value.reason, "invalid_link");
    assert.equal(byEvent(failedShare.events, "instagram_provider_result").length, 0);
    const failSum = byEvent(failedShare.events, "instagram_request_summary")[0];
    assert.equal(failSum.stage, "short_url_resolve");
    assert.equal(failSum.finalFailureReason, "short_url_resolve_failed");
    assert.equal(failSum.shortUrl.httpStatus, 429);
    assert.equal(failSum.shortUrl.failureReason, "http_error");
    assert.ok(!failedShare.events[0].raw.includes("SECRET_SHARE_1"));

    // redirect موفق به reel
    m.setDownloaderFetchForTests(async (url) => {
      if (url.includes("/share/reel/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.instagram.com/reel/ResolvedSh1/" },
        });
      }
      if (url.includes("/graphql/query")) return jsonRes(IG_VIDEO);
      return new Response(null, { status: 404 });
    });
    const okShare = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.instagram.com/share/reel/SECRET_SHARE_2/")
    );
    assert.equal(okShare.value.kind, "resolved");
    const okSum = byEvent(okShare.events, "instagram_request_summary")[0];
    assert.equal(okSum.mediaTypeHint, "reel");
    assert.equal(okSum.shortUrl.ok, true);
    assert.equal(okSum.shortUrl.hops, 1);
    assert.ok(okSum.mediaHash);
    assert.equal(byEvent(okShare.events, "instagram_provider_result").length, 3);
    assert.ok(!okShare.events.some((e) => e.raw.includes("SECRET_SHARE_2") || e.raw.includes("ResolvedSh1")));
  });

  // 11. Sensitive data must never leak into logs
  await test("امنیت: عدم ثبت Cookie، Token، Authorization، لینک کامل، shortcode خام و پیام خام خطا", async () => {
    const prevDocId = process.env.IG_GRAPHQL_DOC_ID;
    process.env.IG_GRAPHQL_DOC_ID = "999888777666555";
    try {
      m.setDownloaderFetchForTests(async (url, init) => {
        if (url.includes("/graphql/query")) {
          return new Response(
            JSON.stringify({
              checkpoint_url: "https://www.instagram.com/challenge/?token=SECRET_CHECKPOINT",
              message: "checkpoint_required",
              token: "SECRET_BODY_TOKEN",
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json; token=SECRET_CT_TOKEN",
                "set-cookie": "sessionid=SECRET_COOKIE_123; csrftoken=SECRET_CSRF_456",
                authorization: "Bearer SECRET_BEARER_789",
              },
            }
          );
        }
        if (url.includes("/embed/captioned/")) {
          const err = new Error(
            "failed https://www.instagram.com/secret_user_99/reel/XyZ987Secret/?token=SECRET_ERR_URL Cookie: sid=SECRET_ERR_COOKIE Authorization: Bearer SECRET_ERR_AUTH"
          );
          err.name = "BadName token=SECRET_ERR_NAME";
          err.code = "BAD CODE token=SECRET_ERR_CODE";
          throw err;
        }
        if (init?.method === "HEAD") {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://www.instagram.com/accounts/login/?next=SECRET_LOC_NEXT&cookie=SECRET_LOC_COOKIE",
            },
          });
        }
        return new Response("<html><input name=csrf value=SECRET_HTML_CSRF></html>", {
          status: 200,
          headers: { "content-type": "text/html; boundary=SECRET_BOUNDARY" },
        });
      });

      const failRun = await captureLogs(() =>
        m.resolveDownloaderFromText(
          "https://www.instagram.com/secret_user_99/reel/XyZ987Secret/?igsh=SECRET_IGSH_VAL&token=SECRET_URL_TOKEN&sessionid=SECRET_URL_SESSION"
        )
      );

      // اجرای موفق برای بررسی عدم نشت URL ویدیو، کپشن و نام کاربری
      m.setDownloaderFetchForTests(async (url) => {
        if (url.includes("/graphql/query")) return jsonRes(IG_VIDEO);
        return new Response(null, { status: 404 });
      });
      const okRun = await captureLogs(() =>
        m.resolveDownloaderFromText(
          "https://www.instagram.com/secret_user_99/reel/XyZ987Secret/?token=SECRET_URL_TOKEN"
        )
      );

      const allText = [...failRun.events, ...okRun.events].map((e) => e.raw).join("\n");
      assert.ok(allText.length > 0);

      const forbidden = [
        "secret_user_99",
        "XyZ987Secret",
        "https://",
        "http://",
        "SECRET_",
        "secret_author_handle",
        "Secret Author",
        "AVqbxe3J_YA",
        "936619743392459",
        "999888777666555",
        "sessionid",
        "csrftoken",
        "Bearer",
      ];
      for (const needle of forbidden) {
        assert.ok(
          !allText.includes(needle),
          `مقدار حساس نباید در لاگ ظاهر شود: ${needle}`
        );
      }

      // اطمینان از اینکه errorName و errorCode نامعتبر به null تبدیل شده‌اند
      const embFail = providerMap(failRun.events).get("ig-embed");
      assert.equal(embFail.attempts[0].errorName, null);
      assert.equal(embFail.attempts[0].errorCode, null);
    } finally {
      if (prevDocId === undefined) delete process.env.IG_GRAPHQL_DOC_ID;
      else process.env.IG_GRAPHQL_DOC_ID = prevDocId;
    }
  });

  // 12. No Instagram diagnostic logs for TikTok or invalid links
  await test("عدم تولید لاگ اینستاگرام برای تیک‌تاک و لینک‌های نامعتبر", async () => {
    m.setDownloaderFetchForTests(async (url) => {
      if (url.includes("tikwm.com")) {
        return jsonRes({
          code: 0,
          data: { id: "738192837465102", play: "https://v16.tiktok.com/nowm.mp4" },
        });
      }
      return new Response(null, { status: 404 });
    });

    const tt = await captureLogs(() =>
      m.resolveDownloaderFromText("https://www.tiktok.com/@khaby.lame/video/738192837465102")
    );
    assert.equal(tt.value.kind, "resolved");
    assert.equal(tt.events.length, 0, "برای تیک‌تاک نباید لاگ اینستاگرام ثبت شود");

    const invalid = await captureLogs(() =>
      m.resolveDownloaderFromText("https://example.com/reel/12345/")
    );
    assert.equal(invalid.value.kind, "not-found");
    assert.equal(invalid.events.length, 0);
  });

  // 13. ig-embed facebook_preview embedInspection for missing_video_url variants
  await test("ig-embed (facebook_preview): تشخیص دقیق انواع missing_video_url و مرحلهٔ شکست بدون درخواست اضافه", async () => {
    const makeEmbedHtml = (gqlData, headExtra = "") =>
      `<html><head>${headExtra}</head><body><script>{"contextJSON":${JSON.stringify(
        JSON.stringify({ gql_data: gqlData })
      )}}</script></body></html>`;

    const variants = [
      {
        label: "undefined",
        node: { is_video: true, display_url: "https://scontent.xx/c.jpg" },
        hasVideoUrl: false,
        videoUrlType: "undefined",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_missing",
      },
      {
        label: "null",
        node: { is_video: true, video_url: null },
        hasVideoUrl: false,
        videoUrlType: "null",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_missing",
      },
      {
        label: "empty_string",
        node: { is_video: true, video_url: "   " },
        hasVideoUrl: false,
        videoUrlType: "empty_string",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_empty_string",
      },
      {
        label: "number",
        node: { is_video: true, video_url: 42 },
        hasVideoUrl: false,
        videoUrlType: "number",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_not_string",
      },
      {
        label: "object",
        node: { is_video: true, video_url: { url: "https://scontent.xx/v.mp4?token=SECRET_OBJ" } },
        hasVideoUrl: false,
        videoUrlType: "object",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_not_string",
      },
      {
        label: "protocol_relative",
        node: { is_video: true, video_url: "//scontent.xx/v/reel.mp4?token=SECRET_PROTO" },
        hasVideoUrl: true,
        videoUrlType: "string",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_rejected_by_isSafeHttpUrl",
      },
      {
        label: "private_ip",
        node: { is_video: true, video_url: "http://127.0.0.1/reel.mp4?token=SECRET_PRIV" },
        hasVideoUrl: true,
        videoUrlType: "string",
        isSafeHttpUrlResult: false,
        failedStage: "video_url_rejected_by_isSafeHttpUrl",
      },
    ];

    for (const v of variants) {
      let fetchCount = 0;
      m.setDownloaderFetchForTests(async (_url, init) => {
        fetchCount++;
        const ua = String(init?.headers?.["User-Agent"] ?? "");
        if (ua.startsWith("facebookexternalhit")) {
          return new Response(makeEmbedHtml({ shortcode_media: v.node }), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response('<html><a href="/accounts/login/">login</a></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      });

      const { value, events } = await captureLogs(() => m.fetchInstagramEmbed("EmbVar1234"));
      assert.equal(value, null, `${v.label}: خروجی باید null بماند`);
      assert.equal(fetchCount, 2, `${v.label}: نباید درخواست شبکهٔ اضافه ارسال شود`);

      const ev = byEvent(events, "instagram_provider_result")[0];
      assert.equal(ev.attempts[0].attempt, "browser");
      assert.equal(ev.attempts[0].embedInspection, undefined, "browser نباید embedInspection داشته باشد");

      const fb = ev.attempts[1];
      assert.equal(fb.attempt, "facebook_preview");
      assert.equal(fb.failureReason, "missing_video_url");
      const insp = fb.embedInspection;
      assert.ok(insp, `${v.label}: embedInspection باید ثبت شود`);
      assert.equal(insp.hasShortcodeMedia, true);
      assert.equal(insp.mediaNodeKey, "shortcode_media");
      assert.equal(insp.isVideo, true);
      assert.equal(insp.hasVideoUrl, v.hasVideoUrl, v.label);
      assert.equal(insp.videoUrlType, v.videoUrlType, v.label);
      assert.equal(insp.isSafeHttpUrlResult, v.isSafeHttpUrlResult, v.label);
      assert.equal(insp.failedStage, v.failedStage, v.label);
      assert.equal(insp.hasVideoVersions, false);
      assert.equal(insp.hasDashInfo, false);
      assert.equal(insp.hasDashManifest, false);
      assert.equal(insp.hasOgVideo, false);
      assert.equal(insp.hasTwitterPlayerStream, false);
      assert.ok(!events[0].raw.includes("SECRET_"), `${v.label}: نشت دادهٔ حساس`);
      assert.ok(!events[0].raw.includes("127.0.0.1"), `${v.label}: نشت IP`);
      assert.ok(!events[0].raw.includes("scontent.xx"), `${v.label}: نشت URL`);
    }
  });

  // 14. ig-embed facebook_preview alternative fields, meta tags, mp4 refs, and other stages
  await test("ig-embed (facebook_preview): بررسی video_versions، dash_info، og:video، twitter:player:stream و .mp4 بدون نشت اطلاعات", async () => {
    const richHtml = `<html><head>
      <meta content='https://cdn.example.com/v/og_video.mp4?sig=SECRET_OG' property='og:video:secure_url' />
      <meta name="twitter:player:stream" content="https://cdn.example.com/v/tw_stream.mp4?cookie=SECRET_TW">
    </head><body><script>{"contextJSON":${JSON.stringify(
      JSON.stringify({
        gql_data: {
          xdt_shortcode_media: {
            is_video: true,
            video_url: null,
            video_versions: [{ url: "https://scontent.example.com/v/alt.mp4?token=SECRET_ALT" }],
            dash_info: {
              is_dash_eligible: true,
              video_dash_manifest: "<MPD>https://scontent.example.com/dash?token=SECRET_DASH</MPD>",
            },
          },
        },
      })
    )}}</script></body></html>`;

    m.setDownloaderFetchForTests(async (_url, init) => {
      const ua = String(init?.headers?.["User-Agent"] ?? "");
      if (ua.startsWith("facebookexternalhit")) {
        return new Response(richHtml, { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("<html>login</html>", { status: 200 });
    });

    const rich = await captureLogs(() => m.fetchInstagramEmbed("EmbRich123"));
    assert.equal(rich.value, null);
    const insp = byEvent(rich.events, "instagram_provider_result")[0].attempts[1].embedInspection;
    assert.deepEqual(insp, {
      hasShortcodeMedia: true,
      mediaNodeKey: "xdt_shortcode_media",
      isVideo: true,
      hasVideoUrl: false,
      videoUrlType: "null",
      hasVideoVersions: true,
      hasDashInfo: true,
      hasDashManifest: true,
      hasOgVideo: true,
      hasTwitterPlayerStream: true,
      hasMp4ReferenceInHtml: true,
      isSafeHttpUrlResult: false,
      failedStage: "video_url_missing",
    });
    const raw = rich.events[0].raw;
    for (const secret of ["SECRET_", "https://", "cdn.example.com", "scontent.example.com", "<MPD>"]) {
      assert.ok(!raw.includes(secret), `نباید در لاگ وجود داشته باشد: ${secret}`);
    }

    // جلوگیری از مثبت کاذب برای meta خالی، twitter:player (بدون :stream)، video/mp4 و accept=".mp4"
    const falsePosHtml = `<html><head>
      <meta property="og:video" content="">
      <meta name="twitter:player" content="https://example.com/iframe">
      <meta property="og:video:type" content="video/mp4">
    </head><body><input type="file" accept=".mp4" /><script>{"contextJSON":${JSON.stringify(
      JSON.stringify({
        gql_data: {
          shortcode_media: {
            is_video: true,
            video_versions: [],
            dash_info: { is_dash_eligible: false, video_dash_manifest: null },
          },
        },
      })
    )}}</script></body></html>`;

    const fp = m.inspectInstagramEmbedResponse(
      falsePosHtml,
      {
        shortcode_media: {
          is_video: true,
          video_versions: [],
          dash_info: { is_dash_eligible: false, video_dash_manifest: null },
        },
      },
      "missing_video_url"
    );
    assert.equal(fp.hasVideoVersions, false);
    assert.equal(fp.hasDashInfo, true);
    assert.equal(fp.hasDashManifest, false);
    assert.equal(fp.hasOgVideo, false);
    assert.equal(fp.hasTwitterPlayerStream, false);
    assert.equal(fp.hasMp4ReferenceInHtml, false);

    // شکست در extract_gql_data (gqlData = null) ولی وجود og:video در HTML
    const noGql = m.inspectInstagramEmbedResponse(
      '<html><meta property="og:video" content="https://cdn.xx/v.mp4"></html>',
      null,
      "missing_context_json"
    );
    assert.equal(noGql.hasShortcodeMedia, false);
    assert.equal(noGql.mediaNodeKey, "none");
    assert.equal(noGql.hasOgVideo, true);
    assert.equal(noGql.hasMp4ReferenceInHtml, true);
    assert.equal(noGql.failedStage, "extract_gql_data");

    // مراحل sidecar، photo و موفقیت
    assert.equal(
      m.inspectInstagramEmbedResponse("<html></html>", { shortcode_media: { is_video: false } }, "no_valid_media_items")
        .failedStage,
      "map_sidecar_items"
    );
    assert.equal(
      m.inspectInstagramEmbedResponse("<html></html>", { shortcode_media: { is_video: false } }, "missing_display_url")
        .failedStage,
      "map_photo_url"
    );

    const okRun = await captureLogs(async () => {
      m.setDownloaderFetchForTests(async (_url, init) => {
        const ua = String(init?.headers?.["User-Agent"] ?? "");
        if (ua.startsWith("facebookexternalhit")) {
          return new Response(IG_EMBED_HTML, { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("<html>login</html>", { status: 200 });
      });
      return await m.fetchInstagramEmbed("EmbOk12345");
    });
    assert.ok(okRun.value);
    const okInsp = byEvent(okRun.events, "instagram_provider_result")[0].attempts[1].embedInspection;
    assert.equal(okInsp.hasShortcodeMedia, true);
    assert.equal(okInsp.hasVideoUrl, true);
    assert.equal(okInsp.videoUrlType, "string");
    assert.equal(okInsp.isSafeHttpUrlResult, true);
    assert.equal(okInsp.hasMp4ReferenceInHtml, true);
    assert.equal(okInsp.failedStage, null);
    assert.ok(!okRun.events[0].raw.includes("SECRET_SUCCESS_SIG"));
  });

  console.log(
    failures === 0
      ? `\n✅ همهٔ ${passed} تست Diagnostic Logging اینستاگرام موفق`
      : `\n${failures} تست ناموفق از ${passed + failures}`
  );
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
