/**
 * تست‌های Fallback مستقیم و بدون کلید (`ig-web-fallback`) برای دانلودر اینستاگرام.
 *
 * اجرا: node scripts/test-instagram-fallback.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".ig-fallback-test-"));

const ENV_KEYS = ["IG_WEB_FALLBACK", "IG_POLARIS_DOC_ID", "IG_FALLBACK_DOC_ID"];

let failures = 0;
let passed = 0;

try {
  const entry = join(dir, "entry.ts");
  writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(join(root, "lib/downloader/providers"))};`,
      `export * from ${JSON.stringify(join(root, "lib/downloader/pipeline"))};`,
      `export * from ${JSON.stringify(join(root, "lib/downloader/instagramFallback"))};`,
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
  const mod = await import(pathToFileURL(outFile).href);

  const {
    setDownloaderFetchForTests,
    resolveDownloaderFromText,
    fetchInstagramWebFallback,
    shortcodeToMediaId,
    extractInstagramMediaFromHtml,
    isInstagramWebFallbackEnabled,
    InstagramDiagnosticsSession,
    setDbForTests,
    setRedisForTests,
  } = mod;

  setDbForTests?.(null);
  setRedisForTests?.(null);

  function makeSession(mediaTypeHint, shortcode) {
    return new InstagramDiagnosticsSession({
      mediaTypeHint,
      shortcode,
      managedByPipeline: true,
    });
  }

  function jsonRes(obj, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
    });
  }

  function htmlRes(html, status = 200, extraHeaders = {}) {
    return new Response(html, {
      status,
      headers: { "content-type": "text/html; charset=utf-8", ...extraHeaders },
    });
  }

  function getHeader(init, name) {
    if (!init?.headers) return "";
    if (init.headers instanceof Headers) return init.headers.get(name) ?? "";
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(init.headers)) {
      if (k.toLowerCase() === lower) return String(v);
    }
    return "";
  }

  function clearEnv() {
    for (const k of ENV_KEYS) delete process.env[k];
  }

  async function withCapturedLogs(fn) {
    const raw = [];
    const origInfo = console.info;
    const origWarn = console.warn;
    console.info = (...args) => raw.push({ level: "info", text: args.map(String).join(" ") });
    console.warn = (...args) => raw.push({ level: "warn", text: args.map(String).join(" ") });
    try {
      const result = await fn();
      const events = [];
      for (const r of raw) {
        try {
          const parsed = JSON.parse(r.text);
          if (parsed && typeof parsed.event === "string" && parsed.event.startsWith("instagram_")) {
            events.push({ ...parsed, _level: r.level });
          }
        } catch {
          // نادیده گرفتن لاگ‌های غیر JSON
        }
      }
      return { result, raw, events };
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
    }
  }

  async function test(name, fn) {
    clearEnv();
    setDownloaderFetchForTests(null);
    try {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    } catch (err) {
      failures++;
      console.error(`FAIL: ${name}`);
      console.error(err);
    } finally {
      clearEnv();
      setDownloaderFetchForTests(null);
    }
  }

  // 1. تبدیل shortcode به media_id (مثال رسمی yt-dlp)
  await test("1. shortcodeToMediaId converts standard and >28-char private shortcodes", () => {
    assert.equal(shortcodeToMediaId("aye83DjauH"), "482584233761418119");
    assert.equal(shortcodeToMediaId(`aye83DjauH${"a".repeat(28)}`), "482584233761418119");
    assert.equal(shortcodeToMediaId(""), null);
    assert.equal(shortcodeToMediaId("bad/code!"), null);
  });

  // 2. کلید خاموش IG_WEB_FALLBACK=0
  await test("2. IG_WEB_FALLBACK=0 disables fallback with zero extra fetches", async () => {
    process.env.IG_WEB_FALLBACK = "0";
    assert.equal(isInstagramWebFallbackEnabled(), false);
    let calls = 0;
    setDownloaderFetchForTests(async () => {
      calls++;
      return new Response("forbidden", { status: 403 });
    });

    const { result, events } = await withCapturedLogs(() =>
      fetchInstagramWebFallback(
        "https://www.instagram.com/reel/OffCode1234/",
        "OffCode1234",
        "reel",
        undefined,
        makeSession("reel", "OffCode1234")
      )
    );
    assert.equal(result, null);
    assert.equal(calls, 0);
    assert.equal(events.length, 0);
  });

  // 3. موفقیت Provider اصلی -> fallback اصلاً اجرا نمی‌شود
  await test("3. primary provider win skips web fallback completely", async () => {
    const urls = [];
    setDownloaderFetchForTests(async (url, init) => {
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/graphql/query")) {
        return jsonRes({
          data: {
            xdt_shortcode_media: {
              shortcode: "WinCode1234",
              is_video: true,
              video_url: "https://video.cdninstagram.com/primary.mp4",
            },
          },
        });
      }
      return new Response("no", { status: 403 });
    });

    const { result, events } = await withCapturedLogs(() =>
      resolveDownloaderFromText("https://www.instagram.com/reel/WinCode1234/")
    );
    assert.equal(result.kind, "resolved");
    assert.equal(result.media.provider, "ig-graphql");
    assert.equal(urls.some((u) => u.includes("/api/graphql")), false);
    assert.equal(urls.some((u) => u.includes("get_ruling_for_content")), false);
    const summary = events.find((e) => e.event === "instagram_request_summary");
    assert.equal(summary.fallback, null);
  });

  // 4. شکست هر 3 Provider اصلی -> موفقیت page_crawler با data-sjs (xig_polaris_media)
  await test("4. page_crawler extracts xig_polaris_media.if_not_gated_logged_out from data-sjs", async () => {
    const sjsPayload = {
      require: [
        [
          "ScheduledServerJS",
          "handle",
          null,
          [
            {
              __bbox: {
                result: {
                  data: {
                    xig_polaris_media: {
                      if_not_gated_logged_out: {
                        media_type: 2,
                        product_type: "clips",
                        video_duration: 14.5,
                        user: { username: "creator", full_name: "Creator Name" },
                        caption: { text: "hello reel" },
                        image_versions2: {
                          candidates: [{ url: "https://scontent.cdninstagram.com/thumb.jpg", width: 720, height: 1280 }],
                        },
                        video_versions: [
                          { url: "https://video.cdninstagram.com/low.mp4", width: 480, height: 854 },
                          { url: "https://video.cdninstagram.com/hd.mp4", width: 720, height: 1280 },
                          { url: "https://video.cdninstagram.com/hd.mp4", width: 720, height: 1280 },
                        ],
                      },
                    },
                  },
                },
              },
            },
          ],
        ],
      ],
    };

    setDownloaderFetchForTests(async (url, init) => {
      const method = init?.method ?? "GET";
      const ua = getHeader(init, "User-Agent");
      if (method === "GET" && url === "https://www.instagram.com/p/CrawlerWin1/" && ua.startsWith("TelegramBot")) {
        return htmlRes(`<html><script type="application/json" data-sjs>${JSON.stringify(sjsPayload)}</script></html>`);
      }
      return new Response("no", { status: 403 });
    });

    const { result, events } = await withCapturedLogs(() =>
      resolveDownloaderFromText("https://www.instagram.com/reel/CrawlerWin1/")
    );
    assert.equal(result.kind, "resolved");
    assert.equal(result.media.provider, "ig-web-fallback");
    assert.equal(result.media.authorHandle, "creator");
    assert.equal(result.media.caption, "hello reel");
    assert.equal(result.media.durationSec, 14.5);
    assert.equal(result.media.items.length, 1);
    assert.equal(result.media.items[0].type, "video");
    assert.equal(result.media.items[0].url, "https://video.cdninstagram.com/hd.mp4");
    assert.equal(result.media.items[0].headers?.Referer, "https://www.instagram.com/");
    assert.equal(result.media.fallbacks.length, 1);
    assert.equal(result.media.fallbacks[0].url, "https://video.cdninstagram.com/low.mp4");

    const fb = events.find((e) => e.event === "instagram_fallback_result");
    const summary = events.find((e) => e.event === "instagram_request_summary");
    assert.equal(fb.correlationId, summary.correlationId);
    assert.equal(fb.winningAttempt, "page_crawler");
    assert.equal(summary.winnerProvider, "ig-web-fallback");
    assert.equal(summary.outcome, "resolved");
    assert.equal(summary.fallback.winningAttempt, "page_crawler");
  });

  // 5. استخراج og:video و decode شدن &amp; وقتی data-sjs نباشد
  await test("5. extracts og:video:secure_url with &amp; decoding and twitter fallback", () => {
    const html = `
      <html><head>
        <meta content="https://video.cdninstagram.com/v.mp4?a=1&amp;b=2" property="og:video:secure_url" />
        <meta name="twitter:player:stream" content="https://video.cdninstagram.com/v2.mp4?x=1&amp;y=2" />
        <meta property="og:image" content="https://scontent.cdninstagram.com/c.jpg" />
        <meta property="og:description" content="cap" />
      </head></html>`;
    const { media, inspection } = extractInstagramMediaFromHtml(html, "OgVideo1234", "reel");
    assert.ok(media);
    assert.equal(media.items[0].url, "https://video.cdninstagram.com/v.mp4?a=1&b=2");
    assert.equal(media.fallbacks[0].url, "https://video.cdninstagram.com/v2.mp4?x=1&y=2");
    assert.equal(media.coverUrl, "https://scontent.cdninstagram.com/c.jpg");
    assert.equal(inspection.hasOgVideo, true);
    assert.equal(inspection.hasTwitterPlayerStream, true);
  });

  // 6. ریلز یا ویدیو بدون لینک ویدیو نباید به‌صورت عکس تامبنیل برگردانده شود
  await test("6. video/reel missing video_versions is NOT downgraded to a static photo", () => {
    const html = `<script data-sjs>${JSON.stringify({
      xig_polaris_media: {
        if_not_gated_logged_out: {
          media_type: 2,
          image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/only-thumb.jpg", width: 720, height: 1280 }] },
          video_dash_manifest: "<MPD></MPD>",
        },
      },
    })}</script>`;
    const { media, inspection } = extractInstagramMediaFromHtml(html, "NoVid123456", "reel");
    assert.equal(media, null);
    assert.equal(inspection.hasIfNotGated, true);
    assert.equal(inspection.hasVideoVersions, false);
    assert.equal(inspection.hasDashManifest, true);
  });

  // 7. کاروسل ترکیبی (ویدیو + عکس) در xig_polaris_media
  await test("7. carousel_media returns mixed video and photo slides and skips broken video slide", () => {
    const html = `<script data-sjs>${JSON.stringify({
      xig_polaris_media: {
        if_not_gated_logged_out: {
          carousel_media: [
            { media_type: 2, video_versions: [{ url: "https://video.cdninstagram.com/1.mp4", width: 720, height: 720 }] },
            { media_type: 2, image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/skip.jpg", width: 720, height: 720 }] } },
            { media_type: 1, image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/2.jpg", width: 1080, height: 1080 }] } },
          ],
        },
      },
    })}</script>`;
    const { media } = extractInstagramMediaFromHtml(html, "Caro1234567", "post");
    assert.ok(media);
    assert.equal(media.items.length, 2);
    assert.equal(media.items[0].type, "video");
    assert.equal(media.items[1].type, "photo");
  });

  // 8. هدایت صفحهٔ مرورگر به لاگین -> برداشت LSD و csrftoken -> موفقیت polaris_graphql
  await test("8. harvests LSD from login page and csrftoken from ruling_check, then resolves via polaris_graphql", async () => {
    let seenGqlHeaders = null;
    let seenGqlBody = null;

    setDownloaderFetchForTests(async (url, init) => {
      const ua = getHeader(init, "User-Agent");
      if (url.includes("/p/aye83DjauH/") && ua.startsWith("TelegramBot")) {
        return new Response(null, { status: 302, headers: { location: "/accounts/login/" } });
      }
      if (url.includes("/p/aye83DjauH/") && ua.includes("Chrome/")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://www.instagram.com/accounts/login/",
            "set-cookie": "mid=MID_VAL_1; Path=/; Secure",
          },
        });
      }
      if (url === "https://www.instagram.com/accounts/login/") {
        return htmlRes('<script id="__eqmc">{"l":"LSD_FRESH_TOKEN"}</script>');
      }
      if (url.includes("/api/v1/web/get_ruling_for_content/")) {
        return jsonRes(
          { status: "ok" },
          200,
          { "set-cookie": "csrftoken=CSRF_FRESH_99; Path=/; Secure" }
        );
      }
      if (url === "https://www.instagram.com/api/graphql") {
        seenGqlHeaders = init.headers;
        seenGqlBody = new URLSearchParams(String(init.body));
        return jsonRes({
          data: {
            xig_polaris_media: {
              if_not_gated_logged_out: {
                media_type: 2,
                video_versions: [{ url: "https://video.cdninstagram.com/polaris.mp4", width: 720, height: 1280 }],
              },
            },
          },
        });
      }
      return new Response("no", { status: 404 });
    });

    const session = makeSession("reel", "aye83DjauH");
    const { result: media, events } = await withCapturedLogs(() =>
      fetchInstagramWebFallback("https://www.instagram.com/reel/aye83DjauH/", "aye83DjauH", "reel", undefined, session)
    );
    assert.ok(media);
    assert.equal(media.items[0].url, "https://video.cdninstagram.com/polaris.mp4");
    assert.equal(seenGqlHeaders.get("x-fb-lsd"), "LSD_FRESH_TOKEN");
    assert.equal(seenGqlHeaders.get("x-csrftoken"), "CSRF_FRESH_99");
    assert.ok(seenGqlHeaders.get("cookie").includes("csrftoken=CSRF_FRESH_99"));
    assert.ok(seenGqlHeaders.get("cookie").includes("mid=MID_VAL_1"));
    assert.equal(seenGqlBody.get("doc_id"), "27130156389949648");
    assert.equal(seenGqlBody.get("variables"), JSON.stringify({ media_id: "482584233761418119" }));

    const fb = events.find((e) => e.event === "instagram_fallback_result");
    assert.equal(fb.winningAttempt, "polaris_graphql");
    assert.equal(fb.attempts.find((a) => a.attempt === "page_crawler").failureReason, "login_redirect");
    assert.equal(fb.attempts.find((a) => a.attempt === "page_browser").redirectedToLogin, true);
  });

  // 9. graphql_with_tokens و reel_embed (فقط برای ریلز)
  await test("9. graphql_with_tokens uses harvested tokens and reel_embed runs only for reels", async () => {
    setDownloaderFetchForTests(async (url, init) => {
      const ua = getHeader(init, "User-Agent");
      if (url.includes("/p/ReelEmb1234/") && ua.includes("Chrome/")) {
        return htmlRes('<html>["LSD",[],{"token":"LSD_1"}]</html>');
      }
      if (url === "https://www.instagram.com/reel/ReelEmb1234/embed/captioned/") {
        return htmlRes(
          '<html>"contextJSON":"{\\"gql_data\\":{\\"shortcode_media\\":{\\"is_video\\":true,\\"video_url\\":\\"https://video.cdninstagram.com/reelemb.mp4\\"}}}"</html>'
        );
      }
      return new Response("no", { status: 403 });
    });

    const { result: media, events } = await withCapturedLogs(() =>
      fetchInstagramWebFallback(
        "https://www.instagram.com/reel/ReelEmb1234/",
        "ReelEmb1234",
        "reel",
        undefined,
        makeSession("reel", "ReelEmb1234")
      )
    );
    assert.ok(media);
    assert.equal(media.items[0].url, "https://video.cdninstagram.com/reelemb.mp4");
    const fb = events.find((e) => e.event === "instagram_fallback_result");
    assert.equal(fb.winningAttempt, "reel_embed");
    assert.ok(fb.attempts.some((a) => a.attempt === "graphql_with_tokens" && a.httpStatus === 403));

    // برای post نباید reel_embed اجرا شود و بدون توکن graphql_with_tokens باید skip شود
    const seen = [];
    setDownloaderFetchForTests(async (url) => {
      seen.push(url);
      return new Response("no", { status: 403 });
    });
    const postRun = await withCapturedLogs(() =>
      fetchInstagramWebFallback(
        "https://www.instagram.com/p/PostOnly123/",
        "PostOnly123",
        "post",
        undefined,
        makeSession("post", "PostOnly123")
      )
    );
    assert.equal(postRun.result, null);
    assert.equal(seen.some((u) => u.includes("/reel/PostOnly123/embed/")), false);
    const postFb = postRun.events.find((e) => e.event === "instagram_fallback_result");
    assert.equal(
      postFb.attempts.find((a) => a.attempt === "graphql_with_tokens").failureReason,
      "skipped_no_tokens"
    );
  });

  // 10. تشخیص محتوای محدودشده (ruling_check) و مسدودسازی redirect به دامنه غیرمجاز/IP خصوصی
  await test("10. detects restricted content and blocks non-Instagram / private redirects", async () => {
    setDownloaderFetchForTests(async (url) => {
      if (url.includes("/p/Restr123456/")) {
        return new Response(null, { status: 302, headers: { location: "https://evil.example.com/phish" } });
      }
      if (url.includes("get_ruling_for_content")) {
        return jsonRes({ status: "ok", title: "Restricted Video", description: "You must be 18+" });
      }
      return new Response("no", { status: 403 });
    });

    const { result, events } = await withCapturedLogs(() =>
      fetchInstagramWebFallback(
        "https://www.instagram.com/reel/Restr123456/",
        "Restr123456",
        "reel",
        undefined,
        makeSession("reel", "Restr123456")
      )
    );
    assert.equal(result, null);
    const fb = events.find((e) => e.event === "instagram_fallback_result");
    assert.equal(fb.isRestricted, true);
    assert.equal(fb.failureReason, "restricted_content");
    assert.equal(fb.attempts[0].failureReason, "unsafe_redirect_url");

    // ورودی غیر اینستاگرام
    let fetched = 0;
    setDownloaderFetchForTests(async () => {
      fetched++;
      return new Response("ok");
    });
    const bad = await fetchInstagramWebFallback("https://example.com/reel/AbCd1234/", "AbCd1234", "reel");
    assert.equal(bad, null);
    assert.equal(fetched, 0);
  });

  // 11. abort قبلی و timeout تلاش
  await test("11. respects pre-aborted signal and per-attempt timeout", async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    setDownloaderFetchForTests(async () => {
      calls++;
      return new Response("ok");
    });
    const r1 = await fetchInstagramWebFallback(
      "https://www.instagram.com/reel/Abt12345678/",
      "Abt12345678",
      "reel",
      ac.signal
    );
    assert.equal(r1, null);
    assert.equal(calls, 0);

    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const keepalive = setInterval(() => {}, 50);
    try {
      setDownloaderFetchForTests(
        async (_u, init) =>
          new Promise((_res, rej) => {
            init.signal.addEventListener("abort", () => {
              rej(new DOMException("timeout", "TimeoutError"));
            });
          })
      );
      const run = await withCapturedLogs(async () => {
        const p = fetchInstagramWebFallback(
          "https://www.instagram.com/p/Slow1234567/",
          "Slow1234567",
          "post",
          undefined,
          makeSession("post", "Slow1234567")
        );
        for (let i = 0; i < 6; i++) {
          await Promise.resolve();
          await Promise.resolve();
          mock.timers.tick(4_100);
        }
        return await p;
      });
      assert.equal(run.result, null);
      const fb = run.events.find((e) => e.event === "instagram_fallback_result");
      assert.ok(fb.attempts[0].timedOut);
      assert.equal(fb.attempts[0].abortSource, "provider_timeout");
    } finally {
      clearInterval(keepalive);
      mock.timers.reset();
    }
  });

  // 12. عدم نشت اطلاعات حساس، URL، shortcode، mediaId، doc_id، appId و توکن‌ها در لاگ‌ها
  await test("12. zero secret/URL/shortcode/token/docId/appId leakage in logs", async () => {
    process.env.IG_POLARIS_DOC_ID = "777666555444333";
    process.env.IG_FALLBACK_DOC_ID = "111222333444555";
    setDownloaderFetchForTests(async (url, init) => {
      if (url.includes("/p/aye83DjauH/") && getHeader(init, "User-Agent").includes("Chrome/")) {
        return htmlRes(
          '<html><script id="__eqmc">{"l":"SECRET_LSD_999"}</script><meta property="og:image" content="https://cdn.example.com/SECRET_IMG.jpg"></html>',
          200,
          { "set-cookie": "csrftoken=SECRET_CSRF_888; sessionid=SECRET_SID_777" }
        );
      }
      if (url.includes("get_ruling_for_content")) {
        return jsonRes({ status: "fail", title: "Restricted SECRET_RULING" });
      }
      return new Response("SECRET_BODY_ERR", { status: 403 });
    });

    const { raw } = await withCapturedLogs(() =>
      resolveDownloaderFromText("https://www.instagram.com/secret_user/reel/aye83DjauH/?igsh=SECRET_IGSH")
    );
    const joined = raw.map((r) => r.text).join("\n");
    for (const forbidden of [
      "SECRET_",
      "secret_user",
      "aye83DjauH",
      "482584233761418119",
      "777666555444333",
      "111222333444555",
      "936619743392459",
      "https://",
      "http://",
    ]) {
      assert.equal(joined.includes(forbidden), false, `leaked: ${forbidden}`);
    }
  });

  // 13. تیک‌تاک کاملاً بی‌تأثیر است
  await test("13. TikTok requests never trigger Instagram web fallback", async () => {
    const seen = [];
    setDownloaderFetchForTests(async (url) => {
      seen.push(url);
      return new Response("no", { status: 403 });
    });
    const { result, events } = await withCapturedLogs(() =>
      resolveDownloaderFromText("https://www.tiktok.com/@user/video/7312345678901234567")
    );
    assert.equal(result.kind, "not-found");
    assert.equal(events.length, 0);
    assert.equal(seen.some((u) => u.includes("instagram.com")), false);
  });

  console.log(`\nSummary: ${passed} passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
