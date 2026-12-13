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
  const errorsFile = join(dir, "errors.mjs");
  await build({ entryPoints: ["lib/news/delivery-errors.ts"], outfile: errorsFile, bundle: true,
    platform: "node", format: "esm", logLevel: "silent" });
  const errors = await import(pathToFileURL(errorsFile));
  assert.equal(errors.isPermanentNewsDeliveryError(Object.assign(new Error("Forbidden"), { error_code: 403 })), true);
  assert.equal(errors.isPermanentNewsDeliveryError(Object.assign(new Error("Bad Request: chat not found"), { error_code: 400 })), true);
  assert.equal(errors.isPermanentNewsDeliveryError(Object.assign(new Error("failed to get HTTP URL content"), { error_code: 400 })), false);
  assert.equal(errors.newsDeliveryRetrySeconds({ error_code: 429, parameters: { retry_after: 45 } }, 1), 45);
  const { parseRssFeed, formatNewsItem, formatNewsRelativeTime, formatNewsTitle, normalizeNewsSearch, mergeNewsCategories } = await import(pathToFileURL(out));
  const feed = parseRssFeed(`<rss><channel>
    <item><title>سلام &amp; خبر</title><link>https://example.com/1</link><guid>one</guid><category>ایران</category><category>اقتصاد</category><description><![CDATA[<script>bad()</script><p>متن خبر</p>]]></description></item>
    <item><title>duplicate</title><link>https://example.com/1</link></item>
  </channel></rss>`);
  assert.equal(formatNewsRelativeTime("2025-01-01T00:00:00Z", Date.parse("2025-01-01T02:00:00Z")), "2 ساعت پیش");
  assert.equal(feed.stories.length, 1);
  const duplicates = parseRssFeed(`<rss><channel><item><title>یک</title><link>https://example.com/a/?utm_source=x</link></item><item><title>دو</title><link>https://example.com/a?ref=x</link></item></channel></rss>`);
  assert.equal(duplicates.stories.length, 1, "tracking URL variants deduplicate without changing old IDs");
  assert.equal(feed.stories[0].description, "متن خبر");
  assert.equal(feed.stories[0].categoryIds.length, 2);
  assert.equal(feed.categories.length, 2);
  assert.equal(normalizeNewsSearch("ي كِتاب"), normalizeNewsSearch("ی کتاب"));
  const entities = parseRssFeed(`<rss><channel><item><title><![CDATA[&laquo;خبر&raquo; &zwnj;]]></title><link>https://example.com/2</link></item></channel></rss>`);
  assert.ok(entities.stories[0].title.includes("«خبر»"));
  const old = parseRssFeed(`<rss><channel><item><title>خبر</title><link>https://example.com/3</link><category>كتاب</category></item></channel></rss>`);
  const fresh = parseRssFeed(`<rss><channel><item><title>خبر</title><link>https://example.com/3</link><category>کتاب</category></item></channel></rss>`);
  const merged = mergeNewsCategories({ entries: {} }, old.categories, fresh);
  assert.equal(merged.feed.categories.length, 1);
  assert.equal(merged.feed.stories[0].categoryId, old.categories[0].id);
  assert.ok(Object.values(merged.registry.entries)[0].aliases.includes(fresh.categories[0].id));
  const renamed = parseRssFeed(`<rss><channel><item><title>خبر</title><link>https://example.com/3</link><category>ادبیات</category></item></channel></rss>`);
  const unconfigured = mergeNewsCategories(JSON.parse(JSON.stringify(merged.registry)), [], renamed);
  assert.equal(unconfigured.feed.categories.length, 2);
  const remapped = mergeNewsCategories(JSON.parse(JSON.stringify(unconfigured.registry)), [], renamed, { "ادبیات": "کتاب" });
  assert.equal(remapped.feed.stories[0].categoryId, old.categories[0].id);
  assert.equal(remapped.feed.categories.length, 1);
  const simple = { ...feed.stories[0], title: "تیتر", description: "پاراگراف اول\n\nپاراگراف دوم", category: "ایران", publishedAt: null };
  assert.equal(formatNewsItem(simple, 2, 20), "<b>\u2067تیتر\u2069</b>\n\n\n<blockquote><b>پاراگراف اول\n\nپاراگراف دوم</b></blockquote>\n<b>🕒 بدون زمان</b>\n\n🏷 \u2067ایران\u2069\n\n\n3 از 20");
  assert.ok(!formatNewsItem(simple, 0, 1, 4096, false).includes("1 از 1"));
  assert.ok(formatNewsItem(simple, 0, 1).includes("<blockquote><b>پاراگراف اول\n\nپاراگراف دوم</b></blockquote>"));
  assert.ok(!formatNewsItem({ ...simple, description: "" }, 0, 1).includes("<blockquote>"));
  assert.ok(formatNewsItem({ ...simple, description: "الف < ب & ج" }, 0, 1).includes("<blockquote><b>الف &lt; ب &amp; ج</b></blockquote>"));
  const withDigits = { ...simple, title: "خبر ۱۲", description: "سال ۱۴۰۵ و عدد ٣", category: "جهان ۲" };
  const rendered = formatNewsItem(withDigits, 0, 1);
  assert.ok(rendered.includes("خبر 12"));
  assert.ok(rendered.includes("سال 1405 و عدد 3"));
  assert.ok(rendered.includes("جهان 2"));
  assert.ok(formatNewsTitle("تیتر ۱۲٣").includes("تیتر 123"));
  assert.equal(withDigits.description, "سال ۱۴۰۵ و عدد ٣", "display conversion must not modify stored content");
  const story = { ...feed.stories[0], title: "😀".repeat(350), description: "😀 & متن ".repeat(300), category: "اقتصاد" };
  for (const limit of [1024, 4096]) {
    const html = formatNewsItem(story, 0, 1, limit);
    const text = html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    assert.ok(text.length <= limit, `${text.length} exceeds ${limit}`);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text));
    assert.ok(html.includes("1 از 1"));
  }
  console.log("News parser and UTF-16 formatting tests passed.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
