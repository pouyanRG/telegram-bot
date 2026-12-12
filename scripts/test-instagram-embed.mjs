/**
 * تست استخراج contextJSON از HTML اینستاگرام در هر سه سطح escape.
 * اجرا: node scripts/test-instagram-embed.mjs
 *
 * انگیزه: از IPهای دیتاسنتر، اینستاگرام به UA مرورگر «دیوار لاگین» می‌دهد و
 * contextJSON فقط با UA پیش‌نمایش فیسبوک و به شکل double-escaped برمی‌گردد.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(process.cwd(), ".ig-embed-test-"));
const entry = join(dir, "entry.ts");

writeFileSync(
  entry,
  `export { extractInstagramGqlData, fetchInstagramEmbed, setDownloaderFetchForTests } from ${JSON.stringify(
    join(root, "lib/downloader/providers")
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
      name: "alias",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const p = args.path;
          if (p.startsWith("node:") || p === "node:crypto") return { path: p, external: true };
          if (p.startsWith("@/")) return { path: join(root, p.slice(2)) + ".ts" };
          if (p.startsWith("/")) {
            // مسیر مطلق داخل پروژه: همان‌طور حل شود، هرگز external نشود
            return { path: p.endsWith(".ts") ? p : `${p}.ts` };
          }
          if (p.startsWith(".")) return { path: join(args.resolveDir, p) + (p.endsWith(".ts") ? "" : ".ts") };
          return { path: p, external: true };
        });
      },
    },
  ],
});

const out = join(dir, "bundle.mjs");
writeFileSync(out, bundled.outputFiles[0].text, "utf8");
const mod = await import(`file://${out}`);

const { extractInstagramGqlData, fetchInstagramEmbed, setDownloaderFetchForTests } = mod;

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

const MEDIA = {
  shortcode_media: {
    __typename: "XDTGraphVideo",
    is_video: true,
    video_url: "https://scontent.cdninstagram.com/v/t50/reel.mp4?_nc=1",
    display_url: "https://scontent.cdninstagram.com/v/t51/cover.jpg",
    video_duration: 12.5,
    dimensions: { width: 1080, height: 1920 },
    owner: { username: "nasa", full_name: "NASA" },
    edge_media_to_caption: { edges: [{ node: { text: "hello" } }] },
  },
};

const jsonOnce = JSON.stringify({ gql_data: MEDIA });

/** HTML واقعی‌شکل: contextJSON به‌صورت رشته‌ای داخل JSON صفحه */
function htmlWith(value, escapeLevels) {
  let payload = value;
  for (let i = 0; i < escapeLevels; i++) payload = JSON.stringify(payload);
  // payload الان یک رشتهٔ JSON است؛ همان را عیناً داخل صفحه می‌گذاریم
  return `<html><script>{"contextJSON":${payload},"other":1}</script></html>`;
}

console.log("\nاستخراج contextJSON:");

await test("escape سطح صفر (رشتهٔ ساده)", () => {
  const html = `<html>{"contextJSON":${JSON.stringify(jsonOnce)}}</html>`;
  const gql = extractInstagramGqlData(html);
  assert.ok(gql, "gql_data پیدا نشد");
  assert.equal(gql.shortcode_media.owner.username, "nasa");
});

await test("شکل واقعی embed (یک لایه escape داخل فایل)", () => {
  // همان ساختاری که از Vercel دیدیم: contextJSON یک رشتهٔ JSON داخل JSON صفحه
  const html = String.raw`<script>{"contextJSON":"{\"gql_data\":{\"shortcode_media\":{\"is_video\":true,\"video_url\":\"https://scontent.xx/reel.mp4?\",\"owner\":{\"username\":\"nasa\"}}}}"}</script>`;
  const gql = extractInstagramGqlData(html);
  assert.ok(gql, "gql_data پیدا نشد");
  assert.equal(gql.shortcode_media.owner.username, "nasa");
  assert.match(gql.shortcode_media.video_url, /reel\.mp4/);
});

await test("video_url دو بار escape شده", () => {
  const html = String.raw`<script>{"contextJSON":"{\"gql_data\":{\"shortcode_media\":{\"is_video\":true,\"video_url\":\"https:\\/\\/x\\/reel.mp4\"}}}"}</script>`;
  const gql = extractInstagramGqlData(html);
  assert.ok(gql, "gql_data پیدا نشد");
  assert.equal(gql.shortcode_media.is_video, true);
});

await test("escape دو سطح (double-escaped video_url)", () => {
  const once = JSON.stringify({ gql_data: MEDIA });
  const twice = JSON.stringify(once);
  const html = `<html>${`{"contextJSON":${twice}}`}</html>`;
  const gql = extractInstagramGqlData(html);
  assert.ok(gql, "gql_data پیدا نشد");
  assert.match(gql.shortcode_media.video_url, /reel\.mp4/);
});

await test("بدون contextJSON → null", () => {
  assert.equal(extractInstagramGqlData("<html>login wall</html>"), null);
});

await test("contextJSON خراب → null (بدون throw)", () => {
  assert.equal(extractInstagramGqlData('<html>{"contextJSON":"{broken"}</html>'), null);
});

console.log("\nرفتار fallback روی UA:");

await test("UA مرورگر دیوار لاگین می‌گیرد، UA فیسبوک contextJSON دارد", async () => {
  const fbHtml = `<html>{"contextJSON":${JSON.stringify(jsonOnce)}}</html>`;
  const calls = [];
  setDownloaderFetchForTests(async (_url, init) => {
    const ua = init?.headers?.["User-Agent"] ?? "";
    calls.push(ua);
    const isFb = String(ua).startsWith("facebookexternalhit");
    return new Response(isFb ? fbHtml : "<html>login required</html>", { status: 200 });
  });

  const media = await fetchInstagramEmbed("DeTUk4sDSp-");
  setDownloaderFetchForTests(null);

  assert.ok(media, "با fallback به UA فیسبوک باید نتیجه بدهد");
  assert.equal(media.items[0].type, "video");
  assert.match(media.items[0].url, /reel\.mp4/);
  assert.equal(media.authorHandle, "nasa");
  assert.equal(calls.length, 2, "باید هر دو UA امتحان شوند");
});

await test("هر دو UA شکست بخورند → null", async () => {
  setDownloaderFetchForTests(async () => new Response("<html>login</html>", { status: 200 }));
  const media = await fetchInstagramEmbed("DeTUk4sDSp-");
  setDownloaderFetchForTests(null);
  assert.equal(media, null);
});

console.log(
  failed === 0 ? "\n✅ همهٔ تست‌های embed اینستاگرام موفق" : `\n${failed} تست ناموفق`
);
process.exit(failed === 0 ? 0 : 1);
