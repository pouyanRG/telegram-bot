/**
 * تست end-to-end مسیر واقعی دانلودر روی HTML واقعی سایت (نه mock).
 * اجرا: node scripts/tmp-verify-ig.mjs <shortcode>
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".verify-ig-"));
const entry = join(dir, "e.ts");
writeFileSync(entry, `export { fetchInstagramEmbed } from ${JSON.stringify(join(root, "lib/downloader/providers"))};\n`);

const r = await build({
  entryPoints: [entry], bundle: true, write: false, format: "esm",
  platform: "node", target: "node22", absWorkingDir: root,
  plugins: [{ name: "x", setup(b) { b.onResolve({ filter: /.*/ }, (a) => {
    const p = a.path;
    if (p.startsWith("node:")) return { path: p, external: true };
    if (p.startsWith("@/")) return { path: join(root, p.slice(2)) + ".ts" };
    if (p.startsWith("/")) return { path: p.endsWith(".ts") ? p : p + ".ts" };
    if (p.startsWith(".")) return { path: join(a.resolveDir, p) + (p.endsWith(".ts") ? "" : ".ts") };
    return { path: p, external: true };
  }); } }],
});
const out = join(dir, "b.mjs");
writeFileSync(out, r.outputFiles[0].text);
const { fetchInstagramEmbed } = await import("file://" + out);

const code = process.argv[2] ?? "DeTUk4sDSp-";
const media = await fetchInstagramEmbed(code);
if (!media) {
  console.log("❌ نتیجه null — دقیقاً همان خطای کاربر");
} else {
  console.log("✅ provider:", media.provider, "| author:", media.authorHandle);
  console.log("   items:", media.items.length, "| type:", media.items[0].type);
  console.log("   url:", media.items[0].url.slice(0, 70) + "…");
  console.log("   caption:", (media.caption ?? "").slice(0, 60));
  console.log("   duration:", media.durationSec);
}
