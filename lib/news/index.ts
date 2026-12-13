import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { decodeHTML } from "entities";
import { eq, like, inArray, gte, and, desc } from "drizzle-orm";
import { UserError } from "../errors";
import { getDb } from "../db";
import { cache } from "../schema";

const FEED_URL = "https://www.iranintl.com/feed";
const FEED_CACHE_KEY = "news:rss:iranintl:v1";
const PREFERENCES_KEY = (userId: number) => `news-pref:iranintl:${userId}`;
const USER_STATE_KEY = (userId: number) => `news-state:iranintl:${userId}`;
const STORY_KEY = (id: string) => `news-story:iranintl:${id}`;
const ALERT_CURSOR_KEY = "news:alerts:cursor:v1";
const FEED_TTL_MS = 12 * 60_000;
const MAX_STORIES = 100;
const DEFAULT_CATEGORY = "بدون دسته‌بندی"; // داده: در شناسهٔ هش‌شده و پیکربندی‌های ذخیره‌شده استفاده می‌شود

export type NewsStory = {
  id: string;
  title: string;
  description: string;
  url: string;
  imageUrl: string | null;
  publishedAt: string | null;
  categoryId: string;
  categoryIds?: string[];
  category: string;
};

export type NewsCategory = { id: string; label: string; count: number };
export type NewsFeed = {
  stories: NewsStory[];
  categories: NewsCategory[];
  updatedAt: string;
  stale: boolean;
};

type CachedFeed = Pick<NewsFeed, "stories" | "categories">;
export type NewsUserState = {
  favoriteIds: string[];
  readIds: string[];
  deliveredIds: string[];
};
type XmlRecord = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
});

function text(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(" ");
  if (!value || typeof value !== "object") return "";
  const record = value as XmlRecord;
  return text(record["#text"] ?? record.__cdata ?? "");
}

function attribute(value: unknown, name: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  return text((value as XmlRecord)[`@_${name}`]);
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}


function plainText(value: unknown, maxLength: number, preserveParagraphs = false) {
  const clean = decodeHTML(text(value))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])\s*>/gi, preserveParagraphs ? "\n" : " ")
    .replace(/<[^>]*>/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(preserveParagraphs ? "\n\n" : " ");
  return Array.from(clean).slice(0, maxLength).join("");
}

function safeUrl(value: string) {
  try {
    const url = new URL(value, FEED_URL);
    return url.protocol === "https:" && url.href.length <= 2048 ? url.href : null;
  } catch {
    return null;
  }
}

function categoryFor(value: unknown) {
  for (const candidate of asArray(value)) {
    const label = plainText(candidate, 80) || DEFAULT_CATEGORY;
    const id = createHash("sha256")
      .update(label.toLocaleLowerCase("fa"))
      .digest("hex")
      .slice(0, 12);
    return { id, label };
  }
  const id = createHash("sha256").update(DEFAULT_CATEGORY).digest("hex").slice(0, 12);
  return { id, label: DEFAULT_CATEGORY };
}

function enclosureUrl(value: unknown) {
  for (const enclosure of asArray(value)) {
    const url = safeUrl(attribute(enclosure, "url"));
    const type = attribute(enclosure, "type");
    if (url && (!type || type.toLowerCase().startsWith("image/"))) return url;
  }
  return null;
}

export function parseRssFeed(xml: string): CachedFeed {
  const parsed = parser.parse(xml) as XmlRecord;
  const channel = (parsed.rss as XmlRecord | undefined)?.channel as XmlRecord | undefined;
  if (!channel || typeof channel !== "object") throw new Error("RSS channel is missing");

  const seen = new Set<string>();
  const stories: NewsStory[] = [];
  const labels = new Map<string, string>();
  for (const raw of asArray(channel.item)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as XmlRecord;
    const title = plainText(item.title, 350);
    const url = safeUrl(text(item.link));
    if (!title || !url) continue;

    const guid = text(item.guid);
    if (seen.has(url) || (guid && seen.has(guid))) continue;
    seen.add(url);
    if (guid) seen.add(guid);
    const identity = guid || url;

    const categories = asArray(item.category).map((value) => categoryFor(value));
    const uniqueCategories = [...new Map(categories.map((category) => [category.id, category])).values()];
    const category = uniqueCategories[0] ?? categoryFor(undefined);
    for (const entry of uniqueCategories.length ? uniqueCategories : [category]) labels.set(entry.id, entry.label);
    const date = Date.parse(text(item.pubDate));
    stories.push({
      id: createHash("sha256").update(identity).digest("hex").slice(0, 16),
      title,
      description: plainText(item.description, 700, true),
      url,
      imageUrl: enclosureUrl(item.enclosure),
      publishedAt: Number.isFinite(date) ? new Date(date).toISOString() : null,
      categoryId: category.id,
      categoryIds: uniqueCategories.length ? uniqueCategories.map((entry) => entry.id) : [category.id],
      category: category.label,
    });
  }

  stories.sort((a, b) => {
    const left = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const right = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return right - left;
  });
  const limitedStories = stories.slice(0, MAX_STORIES);
  const categoryCounts = new Map<string, NewsCategory>();
  for (const story of limitedStories) {
    for (const id of story.categoryIds ?? [story.categoryId]) {
      const category = categoryCounts.get(id);
      if (category) category.count += 1;
      else categoryCounts.set(id, { id, label: labels.get(id) ?? story.category, count: 1 });
    }
  }

  return {
    stories: limitedStories,
    categories: [...categoryCounts.values()].sort((a, b) => a.label.localeCompare(b.label, "fa")),
  };
}

function isCachedFeed(value: unknown): value is CachedFeed {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<CachedFeed>;
  return Array.isArray(data.stories) && Array.isArray(data.categories);
}

async function loadNewsFeed(forceRefresh = false, minRefreshInterval = 0): Promise<NewsFeed> {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, FEED_CACHE_KEY));
  const cached = isCachedFeed(row?.data) ? row.data : null;
  if (cached && Date.now() - row.updatedAt.getTime() < (forceRefresh ? minRefreshInterval : FEED_TTL_MS)) {
    return { ...cached, updatedAt: row.updatedAt.toISOString(), stale: false };
  }

  let fresh: CachedFeed;
  try {
    const response = await fetch(FEED_URL, {
      headers: {
        accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8",
        "user-agent": "TelegramBot RSS reader",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`RSS request failed with HTTP ${response.status}`);
    // Enforce the limit while streaming, not after allocating the entire body.
    const maxBytes = 2 * 1024 * 1024;
    const declared = Number(response.headers.get("content-length"));
    if (declared > maxBytes) throw new Error("RSS response is too large");
    if (!response.body) throw new Error("RSS response has no body");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error("RSS response is too large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    fresh = parseRssFeed(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch (error) {
    console.error("Iran International RSS refresh failed:", error instanceof Error ? error.message : "unknown");
    if (cached && row) {
      return { ...cached, updatedAt: row.updatedAt.toISOString(), stale: true };
    }
    throw new UserError("😕 خبرها الان نمی‌رسن.\nچند لحظه دیگه دوباره امتحان کن.");
  }

  const now = new Date();
  // A single bulk insert preserves available stories for search and for older
  // bookmarks; legacy IDs without a remaining story body cannot be recovered.
  const toArchive = new Map([...(cached?.stories ?? []), ...fresh.stories].map((story) => [story.id, story]));
  if (toArchive.size) {
    await getDb().insert(cache).values([...toArchive.values()].map((story) => ({
      key: STORY_KEY(story.id), data: story, updatedAt: now,
    }))).onConflictDoNothing();
  }
  await getDb()
    .insert(cache)
    .values({ key: FEED_CACHE_KEY, data: fresh, updatedAt: now })
    .onConflictDoUpdate({ target: cache.key, set: { data: fresh, updatedAt: now } });
  return { ...fresh, updatedAt: now.toISOString(), stale: false };
}

const inFlight = new Map<string, Promise<NewsFeed>>();

export function getNewsFeed() {
  const running = inFlight.get(FEED_CACHE_KEY);
  if (running) return running;
  const request = loadNewsFeed().finally(() => inFlight.delete(FEED_CACHE_KEY));
  inFlight.set(FEED_CACHE_KEY, request);
  return request;
}

export async function refreshNewsFeed(manual = false) {
  // Manual refresh shares a per-instance in-flight request; the DB timestamp
  // enforces the cooldown across instances after a successful fetch.
  if (!manual) return loadNewsFeed(true);
  const running = inFlight.get(FEED_CACHE_KEY);
  if (running) return running;
  const request = loadNewsFeed(true, 90_000).finally(() => inFlight.delete(FEED_CACHE_KEY));
  inFlight.set(FEED_CACHE_KEY, request);
  return request;
}

export async function getNewsAlertCursor(): Promise<string[] | null> {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, ALERT_CURSOR_KEY));
  const ids = (row?.data as { ids?: unknown } | undefined)?.ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : null;
}

export async function setNewsAlertCursor(ids: string[]) {
  const data = { ids: [...new Set(ids)].slice(0, MAX_STORIES) };
  await getDb()
    .insert(cache)
    .values({ key: ALERT_CURSOR_KEY, data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
}

function validIds(value: unknown, limit: number) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && /^[a-f0-9]{16}$/.test(id)))]
    .slice(-limit);
}

export async function getNewsUserState(userId: number): Promise<NewsUserState> {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, USER_STATE_KEY(userId)));
  const data = row?.data as Partial<NewsUserState> | undefined;
  return {
    favoriteIds: validIds(data?.favoriteIds, 100),
    readIds: validIds(data?.readIds, 300),
    deliveredIds: validIds(data?.deliveredIds, 500),
  };
}

// Serialize read/modify/write updates for a user, including concurrent webhooks.
async function updateNewsUserState(userId: number, update: (state: NewsUserState) => NewsUserState) {
  return getDb().transaction(async (tx) => {
    const key = USER_STATE_KEY(userId);
    await tx.insert(cache).values({ key, data: {} }).onConflictDoNothing();
    const [row] = await tx.select().from(cache).where(eq(cache.key, key)).for("update");
    const old = row?.data as Partial<NewsUserState> | undefined;
    const data = update({
      favoriteIds: validIds(old?.favoriteIds, 100),
      readIds: validIds(old?.readIds, 300),
      deliveredIds: validIds(old?.deliveredIds, 500),
    });
    await tx.update(cache).set({ data, updatedAt: new Date() }).where(eq(cache.key, key));
    return data;
  });
}

/** Preserve the story body independently of the rotating RSS feed. */
export async function archiveNewsStory(story: NewsStory) {
  await getDb().insert(cache).values({ key: STORY_KEY(story.id), data: story })
    .onConflictDoUpdate({ target: cache.key, set: { data: story, updatedAt: new Date() } });
}

export async function getArchivedNewsStories(ids: string[], current: NewsStory[]) {
  const wanted = validIds(ids, 300);
  if (!wanted.length) return [];
  const byId = new Map(current.map((story) => [story.id, story]));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length) {
    const rows = await getDb().select().from(cache).where(inArray(cache.key, missing.map(STORY_KEY)));
    for (const row of rows) {
      const story = row.data as NewsStory;
      if (story && STORY_KEY(story.id) === row.key && typeof story.title === "string") byId.set(story.id, story);
    }
  }
  return wanted.slice().reverse().flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
}

export function normalizeNewsSearch(value: string) {
  return value.toLowerCase().replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .replace(/[\u064b-\u065f\u0670ـ]/g, "").replace(/[\u200c\s]+/g, " ").trim();
}

export async function searchNewsStories(query: string, current: NewsStory[]) {
  const needle = normalizeNewsSearch(query).slice(0, 100);
  if (!needle) return [];
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await getDb().select().from(cache)
    .where(and(like(cache.key, "news-story:iranintl:%"), gte(cache.updatedAt, cutoff)))
    .orderBy(desc(cache.updatedAt)).limit(5000);
  const stories = new Map<string, NewsStory>();
  for (const story of [...current, ...rows.map((row) => row.data as NewsStory)]) {
    if (story && typeof story.id === "string" && typeof story.title === "string" && typeof story.description === "string") {
      stories.set(story.id, story);
    }
  }
  return [...stories.values()].filter((story) => normalizeNewsSearch(`${story.title} ${story.description}`).includes(needle))
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
}

export async function markNewsRead(userId: number, storyId: string) {
  await updateNewsUserState(userId, (state) => ({
    ...state,
    readIds: validIds([...state.readIds, storyId], 300),
  }));
}

export async function toggleNewsFavorite(userId: number, storyId: string) {
  let favorited = false;
  await updateNewsUserState(userId, (state) => {
    const favorites = new Set(state.favoriteIds);
    if (favorites.has(storyId)) favorites.delete(storyId);
    else favorites.add(storyId);
    favorited = favorites.has(storyId);
    return { ...state, favoriteIds: validIds([...favorites], 100) };
  });
  return favorited;
}

export async function markNewsDelivered(userId: number, storyId: string) {
  await updateNewsUserState(userId, (state) => ({
    ...state,
    deliveredIds: validIds([...state.deliveredIds, storyId], 500),
  }));
}

export async function getNewsAlertSubscribers() {
  const rows = await getDb().select().from(cache).where(like(cache.key, "news-pref:iranintl:%"));
  return rows.flatMap((row) => {
    const match = /^news-pref:iranintl:(\d+)$/.exec(row.key);
    const data = row.data as { selected?: unknown; alertsEnabled?: unknown };
    const userId = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(userId) || userId <= 0 || data.alertsEnabled !== true) return [];
    const selected = validCategoryIds(data.selected);
    return selected.length ? [{ userId, selected }] : [];
  });
}

function validCategoryIds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && /^[a-f0-9]{12}$/.test(id)))];
}

async function getPreferences(userId: number) {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, PREFERENCES_KEY(userId)));
  return (row?.data as { selected?: unknown; draftSelected?: unknown; alertsEnabled?: unknown } | undefined) ?? {};
}

type NewsPreferences = { selected?: unknown; draftSelected?: unknown; alertsEnabled?: unknown };
async function updatePreferences(userId: number, update: (old: NewsPreferences) => NewsPreferences) {
  return getDb().transaction(async (tx) => {
    const key = PREFERENCES_KEY(userId);
    await tx.insert(cache).values({ key, data: {} }).onConflictDoNothing();
    const [row] = await tx.select().from(cache).where(eq(cache.key, key)).for("update");
    const data = update((row?.data as NewsPreferences | undefined) ?? {});
    await tx.update(cache).set({ data, updatedAt: new Date() }).where(eq(cache.key, key));
    return data;
  });
}

export async function changeNewsSelection(userId: number, action: "toggle" | "all" | "none", ids: string[]) {
  const safeIds = validCategoryIds(ids);
  return updatePreferences(userId, (old) => {
    const selected = new Set(validCategoryIds(old.selected));
    if (action === "toggle" && safeIds[0]) {
      if (selected.has(safeIds[0])) selected.delete(safeIds[0]); else selected.add(safeIds[0]);
    } else if (action === "all") {
      for (const id of safeIds) selected.add(id);
    } else if (action === "none") selected.clear();
    return { selected: [...selected], alertsEnabled: selected.size > 0 && old.alertsEnabled === true };
  });
}

export async function getNewsSelection(userId: number, _categories?: NewsCategory[]) {
  return validCategoryIds((await getPreferences(userId)).selected);
}

export async function setNewsSelection(userId: number, selected: string[], _categories?: NewsCategory[]) {
  const previous = await getPreferences(userId);
  const nextSelection = validCategoryIds(selected);
  const data = {
    selected: nextSelection,
    alertsEnabled: nextSelection.length > 0 && previous.alertsEnabled === true,
  };
  await getDb()
    .insert(cache)
    .values({ key: PREFERENCES_KEY(userId), data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
}

export async function beginNewsCategoryDraft(userId: number, categories: NewsCategory[]) {
  const selected = await getNewsSelection(userId, categories);
  const previous = await getPreferences(userId);
  const data = {
    selected: validCategoryIds(previous.selected),
    draftSelected: selected,
    alertsEnabled: previous.alertsEnabled === true,
  };
  await getDb()
    .insert(cache)
    .values({ key: PREFERENCES_KEY(userId), data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
}

export async function getNewsCategoryDraft(userId: number, _categories?: NewsCategory[]) {
  const preferences = await getPreferences(userId);
  const draft = Array.isArray(preferences.draftSelected) ? preferences.draftSelected : preferences.selected;
  return validCategoryIds(draft);
}

export async function getNewsAlertsEnabled(userId: number) {
  return (await getPreferences(userId)).alertsEnabled === true;
}

export async function setNewsAlertsEnabled(userId: number, enabled: boolean) {
  await updatePreferences(userId, (previous) => ({
    ...previous, selected: validCategoryIds(previous.selected), alertsEnabled: enabled,
  }));
}

export async function toggleNewsCategoryDraft(
  userId: number,
  categoryId: string,
  categories: NewsCategory[]
) {
  if (!categories.some((category) => category.id === categoryId)) {
    throw new UserError("🏷 این دسته دیگه تو فید نیست. فهرست رو دوباره باز کن.");
  }
  const selected = await getNewsCategoryDraft(userId, categories);
  const next = new Set(selected);
  if (next.has(categoryId)) next.delete(categoryId);
  else next.add(categoryId);
  const previous = await getPreferences(userId);
  const data = {
    selected: validCategoryIds(previous.selected),
    draftSelected: [...next],
    alertsEnabled: previous.alertsEnabled === true,
  };
  await getDb()
    .insert(cache)
    .values({ key: PREFERENCES_KEY(userId), data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
  return [...next];
}

export function formatNewsTitle(title: string, maxLength = 350) {
  const characters = Array.from(title.trim());
  let visibleTitle = characters.slice(0, maxLength).join("");
  if (characters.length > maxLength) {
    let boundary = maxLength;
    for (let index = maxLength - 1; index >= Math.floor(maxLength * 0.55); index -= 1) {
      if (/[\s\u200c،؛:!?؟-]/u.test(characters[index])) {
        boundary = index;
        break;
      }
    }
    visibleTitle = `${characters.slice(0, boundary).join("").trimEnd()}…`;
  }
  return `\u2067${escapeHtml(visibleTitle)}\u2069`;
}

// Limit by UTF-16 units without cutting an emoji surrogate pair in half.
function truncateNewsText(value: string, maxLength: number) {
  if (maxLength <= 0) return "";
  const input = value.trim();
  if (input.length <= maxLength) return input;
  if (maxLength === 1) return "…";
  let result = "";
  for (const character of input) {
    if (result.length + character.length > maxLength - 1) break;
    result += character;
  }
  const boundary = result.search(/[\s\u200c،؛:!?؟-][^\s\u200c،؛:!?؟-]*$/u);
  if (boundary >= result.length * 0.7) result = result.slice(0, boundary);
  return `${result.trimEnd()}…`;
}

export function formatNewsItem(
  story: NewsStory,
  _index: number,
  _total: number,
  maxLength = 4096
) {
  const published = story.publishedAt
    ? new Date(story.publishedAt).toLocaleString("fa-IR-u-nu-latn", {
        timeZone: "Asia/Tehran", dateStyle: "short", timeStyle: "short",
      })
    : "بدون زمان";
  // Budget the actual unescaped text, including RTL isolates and separators.
  const limit = Math.max(0, maxLength - 24);
  const title = truncateNewsText(story.title, Math.min(280, Math.floor(limit / 2)));
  const category = truncateNewsText(story.category, 80);
  const header = `\u2067${title}\u2069`;
  const footer = `🕒 ${published}\n🏷 \u2067${category}\u2069`;
  const available = Math.max(0, limit - header.length - footer.length - 4);
  const description = truncateNewsText(story.description, Math.min(550, available));
  return `<b>${escapeHtml(header)}</b>${description ? `\n\n${escapeHtml(description)}` : ""}\n\n${escapeHtml(footer)}`;
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
