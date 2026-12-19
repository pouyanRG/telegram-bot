/**
 * اندازه‌گیری کیفیت واقعی موزیک روی اینترنت واقعی — روی ماشین خودتان اجرا کنید:
 *   node scripts/measure-real-quality.mjs
 *   node scripts/measure-real-quality.mjs --songs "Artist - Title;Artist2 - Title2"
 *
 * برای هر آهنگ (پیش‌فرض ۵ آهنگ: ۲ خارجی مشهور، ۱ کمتر شناخته‌شده، ۲ فارسی):
 *   1) جست‌وجوی یوتیوب (برای URL و مدت) + resolve واقعی چندprovider با پرچم off
 *      → «انتخاب قدیمی» دقیقاً همان چیزی است که pipeline امروز انتخاب می‌کند.
 *   2) providerهای تکمیلی (جیوساون/سایت‌های فارسی) که ممکن است در مسابقه نباشند.
 *   3) probe واقعی هر کاندیدا (درخواست Range کوچک + FFprobe) → codec، bit_rate،
 *      sample_rate، اندازه، «≈» برای تخمین، امتیاز کیفیت (گام ۳).
 *   4) «انتخاب جدید» = بیشترین امتیاز کیفیت (در تساوی: rank قدیمی).
 *
 * خروجی: measure-real-quality-report.md (جدول به‌ازای هر آهنگ + خلاصهٔ ادعای ۳۲۰
 * در برابر اندازهٔ واقعی). کلیدها فقط از .env.local/.env خوانده و هرگز چاپ نمی‌شوند.
 */
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();

// ---------- آرگومان‌ها ----------
const songArgIndex = process.argv.indexOf("--songs");
const songs = songArgIndex > -1 && process.argv[songArgIndex + 1]
  ? process.argv[songArgIndex + 1].split(";").map((s) => s.trim()).filter(Boolean)
  : [
      "Daft Punk - Get Lucky",
      "Adele - Rolling in the Deep",
      "Boards of Canada - Roygbiv",
      "ابی - یکی بود یکی نبود",
      "گوگوش - منم منم",
    ];

// ---------- بارگذاری env (فقط نام‌ها؛ مقادیر هرگز چاپ نمی‌شوند) ----------
function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[match[1]] === undefined && value) process.env[match[1]] = value;
  }
}
loadEnvFile(join(root, ".env.local"));
loadEnvFile(join(root, ".env"));

// ---------- باندل کردن ماژول‌های موردنیاز (مثل test-music-engine؛ در ریشهٔ repo تا node_modules پیدا شود) ----------
const outFile = join(root, ".arena-measure-bundle.mjs");
const entry = join(root, ".arena-measure-entry.ts");
const exportsOf = [
  `export { resolveMultiProviderAudio, searchSoundCloudMp3, searchJioSaavnMp3, multiProviderRank } from ${JSON.stringify(join(root, "lib/music/providers"))};`,
  `export { searchPersianMp3 } from ${JSON.stringify(join(root, "lib/music/persian"))};`,
  `export { searchYoutubeTrack } from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
  `export { probeCandidateQuality, qualityCompositeScore, clearQualityProbeCacheForTests } from ${JSON.stringify(join(root, "lib/music/qualityProbe"))};`,
  `export { isPersianText } from ${JSON.stringify(join(root, "lib/music/types"))};`,
];
writeFileSync(entry, exportsOf.join("\n") + "\n", "utf8");
// پاک‌سازی حتی وقتی build/import زودتر شکست بخورد (rmSync با force بی‌ضرر است)
const cleanupArtifacts = () => {
  rmSync(entry, { force: true });
  rmSync(outFile, { force: true });
};
process.on("exit", cleanupArtifacts);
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
      name: "external-deps",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const imp = args.path;
          if (imp.startsWith("node:")) return;
          if (!imp.startsWith(".") && !imp.startsWith("/") && !imp.startsWith("@/")) {
            return { path: imp, external: true };
          }
          if (imp.startsWith("@/")) {
            const resolved = join(root, imp.slice(2)).replace(/\.ts$/, "");
            return { path: existsSync(resolved) ? resolved : `${resolved}.ts` };
          }
          return undefined;
        });
      },
    },
  ],
});
writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");
const m = await import("file://" + outFile);

// ---------- ساکت‌کردن رویدادهای JSON داخلی؛ پیشرفت خودمان جداگانه چاپ می‌شود ----------
const origConsole = { info: console.info, warn: console.warn, error: console.error };
const quietJson = (...args) => {
  if (typeof args[0] === "string" && args[0].startsWith("{")) return; // رویداد ساخت‌یافتهٔ داخلی
  (args[0] === undefined ? origConsole.error : origConsole.info)(...args);
};
console.info = quietJson;
console.warn = quietJson;
console.error = quietJson;
const progress = (line) => origConsole.info(line);

function parseSong(song) {
  const idx = song.indexOf(" - ");
  if (idx <= 0) return { artist: "Unknown Artist", title: song };
  return { artist: song.slice(0, idx).trim(), title: song.slice(idx + 3).trim() };
}

async function timed(name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    return { name, ok: true, value, ms: Date.now() - started };
  } catch (error) {
    return { name, ok: false, error: error?.name ?? "error", ms: Date.now() - started };
  }
}

const fmtBytes = (n) => (typeof n === "number" ? n.toLocaleString("en-US") : "—");
const fmtKbps = (r) => (r ? `${r.estimated ? "≈" : ""}${r.bitRateKbps}` : "—");

const report = [];
const claimSummary = [];

try {
  for (const song of songs) {
    const { artist, title } = parseSong(song);
    const rawQuery = `${artist} ${title}`;
    const isPersian = m.isPersianText(rawQuery);
    progress(`\n♪ ${song}`);

    // 1) جست‌وجوی یوتیوب (بهترین تلاش) — برای URL مسابقه و مدت مرجع
    const yt = await timed("youtube-search", () => m.searchYoutubeTrack(rawQuery).catch(() => null));
    const ytResult = yt.ok ? yt.value : null;
    const track = {
      artist,
      title,
      isPersian,
      ...(ytResult?.youtubeUrl ? { youtubeUrl: ytResult.youtubeUrl } : {}),
      ...(Number(ytResult?.durationSec) > 0 ? { durationSec: ytResult.durationSec } : {}),
    };
    progress(`  youtube-search: ${ytResult?.youtubeUrl ? "yt URL پیدا شد" : "بدون yt URL"} (${yt.ms}ms)`);

    // 2) resolve واقعی با پرچم off → «انتخاب قدیمی» = رفتار امروزِ pipeline
    process.env.MUSIC_QUALITY_PROBE = "off";
    const race = await timed("resolve", () => m.resolveMultiProviderAudio(track, { rawQuery }));
    const raceCandidates = race.ok && race.value ? [race.value.primary, ...race.value.fallbacks] : [];
    const oldPick = race.ok && race.value ? race.value.primary : null;
    progress(`  resolve: ${raceCandidates.length} کاندیدا (${race.ms}ms)`);

    // 3) providerهای تکمیلی خارج از مسابقه (جیوساون وقتی strict هست، سایت‌های فارسی)
    const extras = await Promise.all([
      timed("jiosaavn", () => m.searchJioSaavnMp3(track, rawQuery)),
      ...(isPersian ? [timed("persian", () => m.searchPersianMp3(rawQuery))] : []),
    ]);
    for (const extra of extras) {
      progress(`  ${extra.name}: ${extra.ok && extra.value ? "کاندیدا" : "بدون نتیجه"} (${extra.ms}ms)`);
    }

    // اجتماع کاندیداها با حذف تکرار بر اساس URL
    const candidates = [];
    const seen = new Set();
    for (const c of [...raceCandidates, ...extras.map((e) => e.ok ? e.value : null)]) {
      if (c && c.mp3Url && !seen.has(c.mp3Url)) {
        seen.add(c.mp3Url);
        candidates.push(c);
      }
    }

    // 4) probe واقعی هر کاندیدا (Range + FFprobe)
    process.env.MUSIC_QUALITY_PROBE = "shadow";
    const rows = [];
    for (const candidate of candidates) {
      const result = await m.probeCandidateQuality(candidate);
      const score = m.qualityCompositeScore(candidate, result);
      rows.push({ candidate, result, score, rank: m.multiProviderRank(candidate) });
      progress(
        `  probe ${candidate.source}: ${result ? `${fmtKbps(result)} kbps (${result.codec ?? "?"}, ${result.probeMs}ms${result.estimated ? "، تخمین" : ""})` : "ناموفق"} → امتیاز ${Math.round(score)}`
      );
    }

    // 5) انتخاب جدید: بیشترین امتیاز کیفیت؛ در تساوی rank قدیمی (دقیقاً مثل on)
    let newPick = null;
    for (const row of rows) {
      if (!newPick) { newPick = row; continue; }
      if (row.score > newPick.score || (row.score === newPick.score && row.rank > newPick.rank)) newPick = row;
    }

    // جدول این آهنگ
    report.push(`\n## ${song}`);
    report.push(`- **انتخاب قدیمی (pipeline امروز):** ${oldPick ? `${oldPick.source} — ${oldPick.qualityLabel ?? "بدون برچسب"}` : "هیچ‌کدام"}`);
    report.push(`- **انتخاب جدید (کیفیت واقعی):** ${newPick ? `${newPick.candidate.source} — ${fmtKbps(newPick.result)} kbps` : "هیچ‌کدام"}`);
    report.push(`- زمان resolve: ${race.ms}ms${ytResult?.youtubeUrl ? " | با yt URL" : ""}`);
    report.push("");
    report.push("| provider | ادعا | codec | kbps | sample rate | size | تخمین | probe ms | rank | امتیاز |");
    report.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const row of rows) {
      const r = row.result;
      report.push(
        `| ${row.candidate.source} | ${row.candidate.qualityLabel ?? "—"} | ${r?.codec ?? "—"} | ${fmtKbps(r)} | ${r?.sampleRate ?? "—"} | ${fmtBytes(r?.totalBytes)} | ${r ? (r.estimated ? "بله" : "خیر") : "—"} | ${r?.probeMs ?? "—"} | ${row.rank} | ${Math.round(row.score)} |`
      );
      if (r && /320/.test(row.candidate.qualityLabel ?? "")) {
        claimSummary.push({ song, source: row.candidate.source, claimed: row.candidate.qualityLabel, measured: r.bitRateKbps, estimated: r.estimated });
      }
    }
    if (rows.length === 0) report.push("\n_هیچ کاندیدایی پیدا نشد (شبکه/کلیدها را بررسی کنید)._");
  }

  // خلاصه: ادعای ۳۲۰ در برابر اندازهٔ واقعی (شواهد claim C/B)
  report.unshift(
    "# گزارش اندازه‌گیری کیفیت واقعی موزیک",
    "",
    `تاریخ اجرا: ${new Date().toISOString()}`,
    "",
    "روش: resolve واقعی با `MUSIC_QUALITY_PROBE=off` (انتخاب قدیمی) + probe واقعی هر کاندیدا",
    "(درخواست Range ۲۵۶KB + FFprobe) + امتیاز کیفیت گام ۳ (`MUSIC_QUALITY_PROBE=shadow` فقط برای probe).",
    "ستون kbps با «≈» یعنی از اندازه÷مدت تخمین زده شده (moov انتهایی/نبود bit_rate).",
    "",
    "## خلاصهٔ ادعای «320kbps» در برابر اندازهٔ واقعی",
    "",
    "| آهنگ | provider | ادعا | اندازهٔ واقعی | تخمین |",
    "|---|---|---|---|---|",
    ...(claimSummary.length
      ? claimSummary.map((c) => `| ${c.song} | ${c.source} | ${c.claimed} | ${c.measured} kbps | ${c.estimated ? "بله" : "خیر"} |`)
      : ["| — | — | — | — | — |"]),
    "",
    "---",
    ""
  );

  const reportPath = join(root, "measure-real-quality-report.md");
  writeFileSync(reportPath, report.join("\n") + "\n", "utf8");
  progress(`\n✅ گزارش نوشته شد: ${reportPath}`);
} finally {
  Object.assign(console, origConsole);
  cleanupArtifacts();
}
