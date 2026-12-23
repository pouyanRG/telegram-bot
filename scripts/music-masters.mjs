/**
 * ابزار انبار مستر — همان کد ربات، بدون محدودیت ۶۰ ثانیه‌ای سرورلس.
 *
 *   npm run music:masters -- verify  <file|folder>          فقط بررسی؛ به دیتابیس و انبار دست نمی‌زند
 *   npm run music:masters -- import  <folder> --source own  ورود کتابخانهٔ خودتان
 *   npm run music:masters -- work    [--limit 20]           پردازش صف ارتقا از منابع رسمی
 *
 * گزینه‌های import:
 *   --source <name>         نام منشأ که کنار مستر ثبت می‌شود (اجباری)
 *   --accept-inconclusive   قطعهٔ بسیار آرامی که طیفش قابل قضاوت نیست هم پذیرفته شود
 *
 * هویت از تگ‌های artist/title/isrc فایل و در نبودشان از نام «Artist - Title.flac» می‌آید.
 */
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AUDIO_FILE = /\.(?:flac|wav|m4a|alac)$/i;

async function loadBotCode() {
  const outDir = join(root, "node_modules", ".cache", "music-masters");
  await mkdir(outDir, { recursive: true });
  const outfile = join(outDir, `cli-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { ingestMaster, claimUpgradeJob, processUpgradeJob } from "./lib/music/masterIngest";
        export { configuredMasterSources } from "./lib/music/masterSources";
        export { isMasterStorageConfigured } from "./lib/music/masterStorage";
        export { verifyMaster, MasterRejectedError } from "./lib/music/losslessMaster";
        export { normalizeIsrc } from "./lib/music/types";
        export { runFfprobeJson } from "./lib/ffmpeg";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile,
    logLevel: "error",
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(outfile, { force: true });
  }
}

async function audioFiles(target) {
  if ((await stat(target)).isFile()) return [target];
  const entries = await readdir(target, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && AUDIO_FILE.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

async function readIdentity(bot, path) {
  const { json } = await bot.runFfprobeJson(path, { timeoutMs: 20_000 });
  const tags = {};
  for (const [key, value] of Object.entries(json?.format?.tags ?? {})) tags[key.toLowerCase()] = String(value).trim();
  const [, fileArtist, fileTitle] = /^(.+?)\s+-\s+(.+)$/.exec(basename(path, extname(path))) ?? [];
  const artist = tags.artist || fileArtist;
  const title = tags.title || fileTitle;
  if (!artist || !title) throw new Error("no artist/title in tags or file name");
  return { artist, title, isrc: bot.normalizeIsrc(tags.isrc ?? tags.tsrc) };
}

function describe(verified) {
  const { codec, sampleRate, bitDepth, measuredKbps, spectral, identityCheck } = verified;
  return `${codec} ${sampleRate}Hz/${bitDepth}bit ${measuredKbps}kbps, spectrum=${spectral.verdict}, identity=${identityCheck}`;
}

async function main() {
  const { positionals: [command, target], values } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: "string" },
      limit: { type: "string", default: "20" },
      "accept-inconclusive": { type: "boolean", default: false },
    },
  });
  for (const file of [".env.local", ".env"]) {
    try { process.loadEnvFile(join(root, file)); } catch { /* فایل env اختیاری است */ }
  }
  const usage = "usage: music-masters verify <path> | import <folder> --source <name> [--accept-inconclusive] | work [--limit N]";
  if (!["verify", "import", "work"].includes(command) || (command !== "work" && !target)) throw new Error(usage);
  if (command === "import" && !values.source) throw new Error(usage);

  const bot = await loadBotCode();
  if (command !== "verify" && !bot.isMasterStorageConfigured()) throw new Error("MASTER_STORE_* is not configured");

  if (command === "work") {
    if (bot.configuredMasterSources().length === 0) throw new Error("no lossless source is configured (JAMENDO_CLIENT_ID)");
    for (let i = 0; i < Number(values.limit); i++) {
      const job = await bot.claimUpgradeJob();
      if (!job) break;
      const outcome = await bot.processUpgradeJob(job);
      console.log(outcome.status === "done" ? "✅" : "⏭ ", `${outcome.artist} - ${outcome.title}:`, outcome.source ?? outcome.error);
    }
    return 0;
  }

  let rejected = 0;
  for (const path of await audioFiles(resolve(target))) {
    try {
      const identity = await readIdentity(bot, path);
      const acceptInconclusive = values["accept-inconclusive"];
      const verified = command === "verify"
        ? await bot.verifyMaster(path, { expected: identity, acceptInconclusive })
        : (await bot.ingestMaster({ path, identity, origin: { source: values.source, sourceRef: basename(path) }, acceptInconclusive })).verified;
      console.log("✅", `${identity.artist} - ${identity.title}: ${describe(verified)}`);
    } catch (error) {
      rejected++;
      console.log("❌", `${basename(path)}: ${error instanceof Error ? error.message : error}`);
      // خطای زیرساخت برای همهٔ فایل‌ها تکرار می‌شود؛ فقط «رد شدن فایل» دلیل ادامه دادن است.
      if (command === "import" && !(error instanceof bot.MasterRejectedError) && !/no artist\/title/.test(String(error))) throw error;
    }
  }
  return rejected ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
);
