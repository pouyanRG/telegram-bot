import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = await mkdtemp(join(process.cwd(), ".news-test-"));
try {
  const out = join(dir, "news.mjs");
  await build({ entryPoints: ["lib/news/index.ts"], outfile: out, bundle: true,
    packages: "external", platform: "node", format: "esm", logLevel: "silent" });
  const { parseRssFeed, formatNewsItem, normalizeNewsSearch } = await import(pathToFileURL(out));
  const feed = parseRssFeed(`<rss><channel>
    <item><title>سلام &amp; خبر</title><link>https://example.com/1</link><guid>one</guid><category>ایران</category><category>اقتصاد</category><description><![CDATA[<script>bad()</script><p>متن خبر</p>]]></description></item>
    <item><title>duplicate</title><link>https://example.com/1</link></item>
  </channel></rss>`);
  assert.equal(feed.stories.length, 1);
  assert.equal(feed.stories[0].description, "متن خبر");
  assert.equal(feed.stories[0].categoryIds.length, 2);
  assert.equal(feed.categories.length, 2);
  assert.equal(normalizeNewsSearch("ي كِتاب"), normalizeNewsSearch("ی کتاب"));
  const entities = parseRssFeed(`<rss><channel><item><title><![CDATA[&laquo;خبر&raquo; &zwnj;]]></title><link>https://example.com/2</link></item></channel></rss>`);
  assert.ok(entities.stories[0].title.includes("«خبر»"));
  const story = { ...feed.stories[0], title: "😀".repeat(350), description: "😀 & متن ".repeat(300), category: "اقتصاد" };
  for (const limit of [1024, 4096]) {
    const html = formatNewsItem(story, 0, 1, limit);
    const text = html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    assert.ok(text.length <= limit, `${text.length} exceeds ${limit}`);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text));
    assert.ok(!html.includes("۱ از ۱"));
  }
  console.log("News parser and UTF-16 formatting tests passed.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
