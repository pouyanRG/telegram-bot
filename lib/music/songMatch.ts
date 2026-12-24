/**
 * «آیا این نتیجه همان آهنگی است که کاربر خواسته؟»
 *
 * تنها مرجع تطبیق برای ساندکلاد و سایت‌های فارسی. اول با متن خود کاربر سنجیده می‌شود
 * و فقط اگر چیزی پیدا نشد با عنوان/خوانندهٔ شناسایی‌شده. بیت‌ریت در تطبیق هیچ نقشی
 * ندارد و فقط بین نسخه‌هایی که درستی‌شان یکسان است مقایسه می‌شود (compareSongs).
 */
import {
  classifyUserInput,
  cleanTrackQuery,
  isGenericMusicArtist,
  isLikelyPersianTrack,
  isPersianText,
  normalizeMusicText,
  parseArtistAndTitle,
  persianArtistNames,
  resolvePersianArtistAlias,
  type IdentifiedTrack,
  type SongVerdict,
  type SourcedMp3,
} from "./types";

// ───────────────────────── نرمال‌سازی و توکن ─────────────────────────

/** «Eᴅɪᴛ» و «Rᴇᴍɪx»: حروف کوچک‌بزرگِ تزئینی که NFKD بازشان نمی‌کند */
const SMALL_CAPS = "ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ";
const SMALL_CAPS_LATIN = "abcdefghijklmnopqrstuvwyz";

/** ی/ي/ى، ک/ك، همزه و اعراب، نیم‌فاصله، ارقام فارسی، اکسان‌ها و حروف تزئینی لاتین یک‌شکل می‌شوند. */
export function foldSongText(text: string): string {
  return normalizeMusicText(text.normalize("NFKD").replace(new RegExp(`[${SMALL_CAPS}]`, "g"), (c) => SMALL_CAPS_LATIN[SMALL_CAPS.indexOf(c)]))
    .replace(/[\u0300-\u036f\u0640]/g, "")
    .replace(/ى/g, "ی")
    .replace(/\u06d5/g, "ه")
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/['’‘`´]/g, "")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .toLowerCase();
}

export function songTokens(text: string): string[] {
  return foldSongText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

const words = (list: string) => new Set(songTokens(list));

/** واژه‌های جستجو/انتشار که هیچ‌وقت بخشی از نام آهنگ حساب نمی‌شوند */
const NOISE = words(
  "official audio video music lyrics lyric hd hq uhd 4k 8k topic visualizer clip mp3 m4a 320 128 download free vevo song track " +
  "دانلود آهنگ موزیک ترانه ویدیو ویدئو کلیپ رسمی کیفیت متن جدید"
);
/** نبودنشان در عنوان نتیجه، آن را رد نمی‌کند */
const OPTIONAL = words(
  "the and a an of by feat ft featuring with prod original version full single album deluxe edition mono stereo " +
  "remaster remastered و از با به نام بنام ی نسخه اصلی کامل قدیمی خواننده صدای اثر"
);

function requiredTokens(text: string): string[] {
  const all = songTokens(text);
  const meaningful = all.filter((token) => !NOISE.has(token));
  const required = meaningful.filter((token) => !OPTIONAL.has(token));
  return required.length ? required : meaningful.length ? meaningful : all;
}

// ───────────────────────── فارسی ↔ فینگلیش ─────────────────────────

const LATIN_OF: Record<string, string> = {
  ب: "b", پ: "p", ت: "t", ط: "t", ث: "s", س: "[sc]", ص: "s", ج: "(?:dj|j|g)", چ: "ch",
  ح: "h", ه: "h", خ: "(?:kh|x)", د: "d", ذ: "z", ز: "z", ض: "z", ظ: "z", ر: "r", ژ: "(?:zh|j)",
  ش: "sh", غ: "(?:gh|q|g)", ق: "(?:gh|q|g)", ف: "(?:ph|f)", ک: "(?:ck|k|c)", گ: "g", ل: "l",
  م: "m", ن: "n",
};
const VOWEL_LETTERS = /[اعویء]/;
const finglishCache = new Map<string, RegExp>();

/** املای لاتینِ ممکن برای یک واژهٔ فارسی: صامت‌ها ثابت، مصوت‌ها آزاد */
function finglishPattern(persian: string): RegExp {
  const cached = finglishCache.get(persian);
  if (cached) return cached;
  let pattern = "";
  let gap = "";
  const flushGap = (position: "start" | "middle" | "end") => {
    const most = gap.length + 2;
    if (gap.startsWith("و") && position === "start") pattern += `[vw][aeiouy]{0,${most}}`;
    else if (gap.includes("و")) pattern += `[aeiouyvw]{1,${most}}`;
    else if (/[یا]/.test(gap)) pattern += `[aeiouy]{1,${Math.max(3, most)}}`;
    else if (gap) pattern += "[aeiou]{0,3}";
    else if (position !== "start") pattern += position === "middle" ? "[aeiou]{0,2}" : "";
    gap = "";
  };
  const letters = [...persian];
  letters.forEach((letter, i) => {
    if (VOWEL_LETTERS.test(letter)) {
      gap += letter;
      return;
    }
    const last = i === letters.length - 1;
    flushGap(i === 0 || pattern === "" ? "start" : "middle");
    if (letter === "ه" && last && i > 0) pattern += "[ae]?h?";
    else pattern += LATIN_OF[letter] ? `(?:${LATIN_OF[letter]})+` : letter.replace(/[^\p{L}\p{N}]/gu, "\\$&");
  });
  if (gap) flushGap(pattern === "" ? "start" : "end");
  // کسرهٔ اضافه: «پوست شیر» ← Pooste Shir
  const compiled = new RegExp(`^${pattern}(?:y?e)?$`);
  if (finglishCache.size > 2000) finglishCache.clear();
  finglishCache.set(persian, compiled);
  return compiled;
}

/** یک کلید برای املاهای مختلف فینگلیش: taghdir/taqdir، kabe/kabeh، moein/moin */
function finglishKey(token: string): string {
  return token
    .replace(/q/g, "gh").replace(/kh/g, "x").replace(/w/g, "v")
    .replace(/oo|ou|u/g, "o").replace(/ee|ei|ie|y/g, "i").replace(/aa/g, "a")
    .replace(/(.)\1+/g, "$1")
    .replace(/(?:eh|ah|e|h)$/, "");
}

function sameToken(wanted: string, actual: string, persianContext: boolean): boolean {
  if (wanted === actual) return true;
  const wantedFa = isPersianText(wanted);
  if (wantedFa !== isPersianText(actual)) {
    return finglishPattern(wantedFa ? wanted : actual).test(wantedFa ? actual : wanted);
  }
  if (wantedFa || !persianContext || wanted.length < 4 || actual.length < 3) return false;
  const key = finglishKey(wanted);
  return key.length >= 3 && key === finglishKey(actual);
}

const withJoinedPairs = (tokens: string[]) => [...tokens, ...tokens.slice(1).map((token, i) => tokens[i] + token)];

/** کدام توکن‌های خواسته‌شده در این متن هستند؛ «می خوام» و «میخوام» یکی حساب می‌شوند. */
function coverage(wanted: string[], actualTokens: string[], persianContext: boolean): boolean[] {
  const pool = withJoinedPairs(actualTokens);
  const has = (token: string) => pool.some((actual) => sameToken(token, actual, persianContext));
  const covered = wanted.map(has);
  wanted.forEach((token, i) => {
    if (i > 0 && !(covered[i] && covered[i - 1]) && has(wanted[i - 1] + token)) covered[i] = covered[i - 1] = true;
  });
  return covered;
}

const ratio = (covered: boolean[]) => (covered.length ? covered.filter(Boolean).length / covered.length : 0);

// ───────────────────────── نسخه‌های دیگرِ همان آهنگ ─────────────────────────

export type SongVariant = "live" | "cover" | "instrument" | "vocals" | "acoustic" | "remix" | "speed" | "clip" | "album";

const phrase = (source: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, "u");
/** «Original/Album/Radio Version» خود آهنگ است؛ هر «... Version» دیگری ضبط دیگری است. */
const PLAIN_VERSION = "original|album|single|full|official|main|explicit|clean|radio|hq|hd|audio|studio|long|final|complete|fixed|mp3|lyrics?|video|quality";
/** «edit»ِ تنها قبلاً به‌عنوان ریمیکس رد شده؛ آنچه می‌ماند «Radio Edit» است */
const PLAIN_VERSION_WORDS = new Set([...PLAIN_VERSION.split("|"), "edit"]);
const VARIANTS: readonly (readonly [SongVariant, RegExp])[] = [
  ["live", phrase("live|liveaid|concert|consert|unplugged|کنسرت|لایو|اجرا|اجرای|اجرایی|زنده|تمرین|rehearsal")],
  ["cover", phrase("cover|covers|covered|coverd|tribute|parody|in the style of|originally performed|made famous|fan ?made|sound ?alike|" +
    "re ?recorded|arrange|arrangement|ai version|کاور|بازخوانی|بازسازی|هوش مصنوعی")],
  ["instrument", phrase(
    "instrumental|karaoke|backing track|minus one|violin|piano|guitar|fingerstyle|saxophone|sax|cello|flute|harp|kalimba|ukulele|" +
    "music box|string quartet|orchestral|drum|drums|santoor|santur|setar|ringtone|" +
    "بی ?کلام|کاراوکه|کارائوکه|کارایوکه|ویولن|ویالون|ویولون|پیانو|گیتار|سنتور|سه ?تار|تنبک|زنگ ?خور|زنگ موبایل"
  )],
  ["vocals", phrase("vocals? only|only vocals?|isolated vocals?|no vocals?|without vocals?|a ?cap+el+a|stems?|multitrack|اکاپلا|وکال")],
  ["acoustic", phrase("acoustic|آکوستیک|اکوستیک")],
  ["remix", phrase(
    "remix|remixed|remixes|rmx|mash ?up|bootleg|rework|flip|megamix|mixtape|extended|vip mix|(?<!original )mix|dj|type beat|" +
    "remake|retouch|refix|treat|hard ?style|hard ?te(?:k|kk|ch)|frenchcore|hood ?trap|phonk|dnb|drum (?:and|n) bass|" +
    `(?<!(?:radio|original|single|album|official) )edit|(?<!(?:${PLAIN_VERSION}) )(?:version|ver)|` +
    "ریمیکس|رمیکس|ریمکس|میکس|مش ?اپ|دی ?جی|ورژن(?! (?:اصلی|کامل|اورجینال))"
  )],
  ["speed", phrase("slowed|sped ?up|speed ?up|nightcore|daycore|reverb|8d|bass ?boost(?:ed)?|432 ?hz|chopped|pitched|اسلو|اسلوشده")],
  ["clip", phrase(
    "demo|unreleased|scratch|outtake|best part|preview|snippet|teaser|trailer|reaction|tutorial|lesson|loop|1 hour|one hour|10 hours|interview|podcast|short version|" +
    "دمو|تیزر|پیش ?نمایش|اموزش|قصه|داستان|تحلیل|پادکست|مصاحبه|گفتگو"
  )],
  ["album", phrase("full album|playlist|medley|greatest hits|best of|فول ?البوم|دانلود البوم|گلچین|پلی ?لیست|مجموعه اهنگ|همه اهنگ|تمام اهنگ|بهترین اهنگ|مدلی")],
];

export function songVariants(text: string): Set<SongVariant> {
  const folded = foldSongText(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return new Set(VARIANTS.filter(([, pattern]) => pattern.test(folded)).map(([kind]) => kind));
}

/**
 * «Blinding Lights x Flashing Lights» یا «Shape of You / The Greatest»: بخشی از عنوان نه نام
 * این آهنگ را دارد نه خواننده را، پس چند آهنگ در هم‌اند. «Post Malone x Swae Lee - Sunflower» نه.
 */
function mixesOtherSongs(request: SongRequest, candidate: SongCandidateText): boolean {
  const parts = candidate.title.split(/\s+(?:[x×✕+]|vs\.?|\/+)\s+/iu);
  if (parts.length < 2) return false;
  const uploader = (candidate.artists ?? []).flatMap((name) => songTokens(name ?? ""));
  return parts.some((part) => {
    const tokens = songTokens(part).filter((token) => !NOISE.has(token) && !OPTIONAL.has(token) && !/^\d+$/.test(token));
    if (!tokens.length) return false;
    const has = (wanted: string[]) => coverage(wanted, tokens, request.persian);
    return !request.songs.some((song) => has(song).every(Boolean)) &&
      !request.singers.some((singer) => has(singer).some(Boolean)) &&
      !tokens.every((token) => uploader.includes(token));
  });
}

const BRACKETS = /[([{][^)\]}]*[)\]}]/g;

/** «Blinding Lights (Coopex & EBEN & Tim Moyo)»: نام چند نفرِ دیگر در پرانتز، بدون feat، یعنی کاور یا ریمیکس. */
function creditsOtherPeople(request: SongRequest, title: string): boolean {
  const own = [...request.singers, ...request.songs].flat();
  return (title.match(BRACKETS) ?? []).some((group) =>
    /\s[&×x+]\s/iu.test(group) && !/\b(?:feat|ft|featuring|with|prod|from|original|soundtrack)\b/i.test(group) &&
    !coverage(own, songTokens(group), request.persian).some(Boolean)
  );
}

/** نام کانال هم لو می‌دهد (Piano Covers، Nightcore…)، ولی «Live Nation» یا «DJ» نه. */
const UPLOADER_VARIANTS = new Set<SongVariant>(["cover", "instrument", "speed"]);
/** واژه‌هایی که خودشان اسمِ نسخه‌اند؛ «کنسرت» کاربر با «Live» نتیجه برآورده می‌شود. */
const isVariantWord = (token: string) => songVariants(token).size > 0;

// ───────────────────────── خواستهٔ کاربر ─────────────────────────

export interface SongRequest {
  basis: "text" | "identity";
  /** مرز خواننده/آهنگ را فقط یوتیوب گفته و شاید برعکس باشد؛ هر دو نام باید بیرون پرانتز دیده شوند */
  splitUnsure?: boolean;
  /** نام‌های قابل‌قبول خواننده؛ خالی یعنی جدا از نام آهنگ شناخته نشده */
  singers: string[][];
  /** نام آهنگ؛ برای عنوان دوزبانه هر گروه خط به‌تنهایی کافی است */
  songs: string[][];
  /** خواننده‌های مهمان («ft. Pharrell Williams»)؛ بودنشان در عنوان، نسخه را عوض نمی‌کند */
  guests?: string[];
  /** نام اصلی خواننده برای هم‌ارزی لاتین/فارسی */
  singerName: string;
  variants: Set<SongVariant>;
  persian: boolean;
  /** نام و خواننده با نوشتار خود کاربر، برای وقتی که نتیجه نام درستی ندارد */
  display?: { artist: string; title: string };
  /** مرز خواننده/آهنگ از یوتیوب آمده و ممکن است جابه‌جا باشد (Billie Jean / Michael Jackson) */
  singerFromIdentity?: boolean;
}

/** نام خوانندهٔ معروف داخل متنِ بدون خط تیره */
function knownSingerIn(tokens: string[]): string[] {
  let best: string[] = [];
  for (const name of persianArtistNames()) {
    const parts = songTokens(name);
    if (parts.length <= best.length) continue;
    const at = tokens.findIndex((_, i) => parts.every((part, j) => tokens[i + j] === part));
    if (at >= 0) best = parts;
  }
  return best;
}

function splitCredits(artist: string): string[] {
  return artist
    .split(/\s*(?:,|;|&|\/|\||\+|،)\s*|\s+(?:feat\.?|ft\.?|featuring|x|and|with|و)\s+/iu)
    .map((part) => part.trim())
    .filter((part) => part && !isGenericMusicArtist(part));
}

/** گروه‌بندی بر اساس خط: «Moein Kabeh معین کعبه» دو بیانِ یک نام است، نه چهار واژهٔ لازم. */
function byScript(tokens: string[]): string[][] {
  const persian = tokens.filter(isPersianText);
  const latin = tokens.filter((token) => !isPersianText(token));
  return [persian, latin].filter((group) => group.length > 0);
}

/** متن کاربر؛ برای لینک و شعر null است چون نام آهنگ در آن‌ها نیست. */
export function songRequestFromText(rawQuery: string | undefined, track?: Pick<IdentifiedTrack, "artist">): SongRequest | null {
  const raw = rawQuery?.trim();
  if (!raw || /https?:\/\//i.test(raw)) return null;
  const input = classifyUserInput(raw);
  if (input.kind === "lyrics") return null;
  const tokens = requiredTokens(input.cleanQuery || raw);
  if (!tokens.length) return null;

  // «کعبه - معین» هم نوشته می‌شود؛ خط تیره فقط وقتی تعیین‌کننده است که خواننده را از راه دیگری نشناسیم
  const identitySinger = track && !isGenericMusicArtist(track.artist) ? requiredTokens(track.artist) : [];
  let singer = knownSingerIn(tokens);
  let singerFromIdentity = false;
  if (!singer.length && identitySinger.length && identitySinger.every((token) => tokens.includes(token))) {
    singer = identitySinger;
    singerFromIdentity = true;
  }
  if (!singer.length) {
    const parsed = parseArtistAndTitle(input.cleanQuery || raw);
    if (parsed.artist !== "Unknown Artist") singer = requiredTokens(parsed.artist);
  }
  const song = tokens.filter((token) => !singer.includes(token));
  // فقط نام خواننده نوشته شده؛ نام آهنگ را هویت شناسایی‌شده می‌دهد
  if (!song.length && track) return null;
  const typed = (input.cleanQuery || raw).split(/\s+/).filter((word) => songTokens(word).length > 0);
  const isSingerWord = (word: string) => songTokens(word).every((token) => singer.includes(token));
  return {
    basis: "text",
    singers: singer.length ? [singer] : [],
    songs: [song.length ? song : tokens],
    singerName: singer.join(" "),
    variants: songVariants(raw),
    persian: input.isPersian,
    display: {
      artist: typed.filter(isSingerWord).join(" ") || "Unknown Artist",
      title: typed.filter((word) => !isSingerWord(word)).join(" ") || raw,
    },
    singerFromIdentity,
  };
}

/** عنوان و خوانندهٔ شناسایی‌شده؛ نسخهٔ خاص فقط وقتی مجاز است که کاربر یا خودِ لینک خواسته باشد. */
export function songRequestFromTrack(
  track: Pick<IdentifiedTrack, "artist" | "title">,
  requestedText?: string
): SongRequest | null {
  const known = !isGenericMusicArtist(track.artist);
  const singers = known ? splitCredits(track.artist).map(requiredTokens).filter((group) => group.length) : [];
  const singerTokens = new Set(singers.flat());
  const title = requiredTokens(cleanTrackQuery("", track.title) || track.title);
  const withoutYear = title.filter((token) => !/^(?:19|20)\d\d$/.test(token));
  const base = withoutYear.length ? withoutYear : title;
  const song = base.filter((token) => !singerTokens.has(token) && !isVariantWord(token));
  if (!base.length) return null;
  return {
    basis: "identity",
    singers,
    songs: byScript(song.length ? song : base),
    singerName: known ? track.artist : "",
    variants: songVariants(requestedText?.trim() ? requestedText : track.title),
    persian: isLikelyPersianTrack(track.artist, track.title, requestedText),
  };
}

// ───────────────────────── تطبیق ─────────────────────────

export interface SongCandidateText {
  title: string;
  /** نام کانال؛ پست‌های فارسی فقط عنوان دارند */
  artists?: (string | null | undefined)[];
  /** خواننده‌ای که آپلودکننده خودش نوشته؛ نام را کامل می‌کند ولی «حساب خود خواننده» را ثابت نمی‌کند */
  claimedArtist?: string | null;
}

export type SongMatch =
  | {
      ok: true;
      /** خواننده در نام کانال/ناشر هم آمده، نه فقط در عنوان */
      officialSinger: boolean;
      /** خواننده در عنوان یا نام کانال هست، نه فقط در فیلدی که آپلودکننده پر کرده */
      singerShown: boolean;
      /** خودِ عنوان خواننده را می‌گوید، نه فقط نام کانال («Lithium/Nirvana» یک گروه یادبود است) */
      singerInTitle: boolean;
      /** عنوان جز نام آهنگ و خواننده چیز دیگری ندارد */
      plainTitle: boolean;
    }
  | { ok: false; reason: "song_name_missing" | "singer_mismatch" | "unwanted_variant" };

const GLUED_SUFFIX = /^(?:official|music|vevo|topic|band|tv|channel|records?|hq|songs?)+$/;

const compactName = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function matchSong(request: SongRequest, candidate: SongCandidateText): SongMatch {
  const title = songTokens(candidate.title);
  const artistNames = (candidate.artists ?? []).filter((name): name is string => Boolean(name?.trim()));
  const artists = artistNames.flatMap(songTokens);
  // EminemMusic، adeleofficial: نام خواننده چسبیده به پسوند
  const glued = [...request.singers, ...(request.singers.length ? [] : request.songs)].flat();
  const artistPool = [
    ...artists,
    ...artists.flatMap((name) => glued.filter((token) => token.length >= 4 && GLUED_SUFFIX.test(name.slice(token.length)) && name.startsWith(token))),
  ];
  const claimed = candidate.claimedArtist ?? "";
  const everything = [...title, ...artistPool, ...songTokens(claimed)];
  const covers = (wanted: string[], pool: string[]) => coverage(wanted, pool, request.persian);

  // ۱) نسخهٔ ناخواسته؛ قبل از هر امتیازی رد می‌شود
  const found = songVariants(candidate.title);
  for (const name of artistNames) {
    for (const variant of songVariants(name)) if (UPLOADER_VARIANTS.has(variant)) found.add(variant);
  }
  // «by Remix Elham»: ناشر خودش می‌گوید این ریمیکس است
  if (candidate.claimedArtist && !hasSinger(request, songTokens(candidate.claimedArtist), candidate.claimedArtist)) {
    for (const variant of songVariants(candidate.claimedArtist)) found.add(variant);
  }
  if (mixesOtherSongs(request, candidate) || creditsOtherPeople(request, candidate.title)) found.add("remix");
  for (const variant of found) {
    if (!request.variants.has(variant)) return { ok: false, reason: "unwanted_variant" };
  }

  // ۲) نام آهنگ باید در عنوان باشد
  const variantInResult = (token: string) => [...songVariants(token)].some((variant) => found.has(variant));
  const songFound = request.songs.some((song) => {
    if (request.basis === "identity") return ratio(covers(song, title)) >= 0.8;
    const anywhere = covers(song, everything);
    if (!song.every((token, i) => anywhere[i] || variantInResult(token))) return false;
    const inTitle = ratio(covers(song, title));
    // بدون خوانندهٔ معلوم، بخشی از متن می‌تواند نام خواننده باشد و فقط در نام کانال بیاید
    return request.singers.length ? inTitle >= 0.6 : inTitle > 0;
  });
  if (!songFound) return { ok: false, reason: "song_name_missing" };

  // ۳) خواننده در عنوان یا نام کانال
  const singerIn = (pool: string[], text: string) => hasSinger(request, pool, text);
  if (request.singers.length && !singerIn(everything, `${artistNames.join(" ")} ${claimed} ${candidate.title}`)) {
    return { ok: false, reason: "singer_mismatch" };
  }
  // «ابی (پوست شیر) یزدان» از yazdan3 با خوانندهٔ yazdan3: آپلودکننده خودش را اجراکننده می‌داند، پس کاور یا بازسازی است
  const ownName = compactName(claimed);
  if (request.singers.length && ownName && artistNames.some((name) => compactName(name) === ownName) &&
    !singerIn([...artistPool, ...songTokens(claimed)], `${artistNames.join(" ")} ${claimed}`)) {
    return { ok: false, reason: "unwanted_variant" };
  }
  const known = [...request.songs, ...request.singers, request.guests ?? []].flat();
  const plainTitle = title.every((token) =>
    NOISE.has(token) || OPTIONAL.has(token) || PLAIN_VERSION_WORDS.has(token) || /^\d+$/.test(token) ||
    known.some((wanted) => sameToken(wanted, token, request.persian) || (wanted.length > token.length && token.length > 1 && wanted.includes(token))) ||
    withJoinedPairs(known).some((wanted) => wanted === token)
  );
  // «Billie Jean (Michael Jackson)» در کانال دیگران: پرانتز صاحب اصلی را می‌گوید و خودش کاور است؛ «پل (گوگوش)» نه.
  const shownTitle = request.persian ? candidate.title : candidate.title.replace(BRACKETS, " ");
  const singerInTitle = !request.singers.length || singerIn(songTokens(shownTitle), shownTitle);
  const singerShown = singerInTitle || singerIn(artistPool, artistNames.join(" "));
  const singerClaimed = singerIn(songTokens(claimed), claimed);
  const songOnlyCredited = request.splitUnsure && !request.persian &&
    !request.songs.some((song) => covers(song, [...songTokens(shownTitle), ...artistPool, ...songTokens(claimed)]).every(Boolean));
  if ((!singerShown && !singerClaimed) || songOnlyCredited) return { ok: false, reason: "unwanted_variant" };
  return { ok: true, plainTitle, singerInTitle, singerShown, officialSinger: request.singers.length > 0 && singerIn(artistPool, artistNames.join(" ")) };
}

/** حساب خود خواننده (coldplayofficial، ArcticMonkeys)؛ «Hello Adele» و «Live Queen» نه. */
function isSingersOwnAccount(request: SongRequest, uploader: string): boolean {
  const compact = (tokens: string[]) => tokens.join("").replace(/^the(?=.{3})/, "");
  const account = compact(songTokens(uploader)).replace(/(?:official|music|vevo|topic|band|channel|tv)+$/, "");
  return Boolean(account) && request.singers.some((singer) => compact(singer) === account);
}

function hasSinger(request: SongRequest, pool: string[], text: string): boolean {
  return request.singers.some((singer) => coverage(singer, pool, request.persian).every(Boolean)) ||
    isSameKnownSinger(request.singerName, text);
}

/** خوانندهٔ این نتیجه همان خوانندهٔ خواسته است؟ خوانندهٔ نامعلوم = بله (چیزی برای رد کردن نیست). */
export function matchesSinger(request: SongRequest, candidate: SongCandidateText): boolean {
  if (!request.singers.length) return true;
  const text = [...(candidate.artists ?? []), candidate.title].filter(Boolean).join(" ");
  return hasSinger(request, songTokens(text), text);
}

/** هم‌ارزی نام‌های ثبت‌شده (Shadmehr = شادمهر عقیلی) در هر دو جهت لاتین/فارسی */
export function isSameKnownSinger(wanted: string, candidateText: string): boolean {
  const target = foldSongText(wanted).replace(/[^\p{L}\p{N}&]+/gu, " ").trim();
  const text = foldSongText(candidateText).replace(/[^\p{L}\p{N}&]+/gu, " ").trim();
  if (!target || !text) return false;
  const targetFa = resolvePersianArtistAlias(target);
  if (targetFa && text.includes(foldSongText(targetFa))) return true;
  const candidateFa = resolvePersianArtistAlias(text);
  return Boolean(candidateFa && foldSongText(candidateFa) === foldSongText(targetFa ?? target));
}

/**
 * شناسایی یوتیوب گاهی آهنگ دیگری از همان خواننده برمی‌گرداند («تقدیر» ← «سرنوشت»).
 * true یعنی خواننده همان است ولی هیچ واژه‌ای از نام آهنگِ کاربر در عنوان نیست.
 */
export function identityContradictsText(track: Pick<IdentifiedTrack, "artist" | "title">, rawQuery: string): boolean {
  const request = songRequestFromText(rawQuery, track);
  if (!request?.singers.length) return false;
  const identity = songTokens(`${track.artist} ${track.title}`);
  const sameSinger =
    request.singers.some((singer) => coverage(singer, identity, request.persian).some(Boolean)) ||
    isSameKnownSinger(request.singerName, `${track.artist} ${track.title}`);
  const song = request.songs[0].filter((token) => !request.singers[0].includes(token));
  if (!sameSinger || !song.length) return false;
  return !coverage(song, identity, request.persian).some(Boolean) && !song.some((token) => nearlyIn(token, identity));
}

/** غلط تایپی یک‌حرفی نباید هویت درست را رد کند. */
function nearlyIn(token: string, pool: string[]): boolean {
  if (token.length < 4) return false;
  return pool.some((actual) => {
    if (Math.abs(actual.length - token.length) > 1) return false;
    let i = 0;
    while (i < token.length && token[i] === actual[i]) i++;
    const rest = (value: string, skip: number) => value.slice(i + skip);
    return rest(token, 1) === rest(actual, 1) || rest(token, 1) === rest(actual, 0) || rest(token, 0) === rest(actual, 1);
  });
}

// ───────────────────────── انتخاب بین نسخه‌ها ─────────────────────────

export interface SongTarget {
  /** به ترتیب اولویت: متن کاربر، بعد عنوان/متادیتای شناسایی‌شده */
  requests: SongRequest[];
  identity: SongRequest | null;
  /** کاربر نامی را اول نوشته که یوتیوب نام آهنگ می‌داند، نه نام خواننده */
  typedAgainstIdentity: boolean;
  /** ویدیوی یوتیوب نسخه‌ای است که کاربر نخواسته (بی‌کلام، کنسرت)؛ مدت و نامش مرجع نیست */
  identityIsOtherVersion: boolean;
  durationSec?: number;
  /** مدت اسپاتیفای/شزم مدتِ همان ضبط است؛ مدت ویدیوی یوتیوب فقط راهنماست */
  exactDuration: boolean;
  /** مدتِ نسخهٔ رسمی که پیدا شد ولی قفل است (DRM یا پیش‌نمایش)؛ خودِ فایل دانلود نمی‌شود */
  officialDurations: number[];
  /** مدت آپلودهایی که خودشان گفته‌اند کنسرت‌اند؛ آپلودِ هم‌مدتِ بدون برچسب هم همان کنسرت است */
  concertDurations: number[];
  /** نام خواننده از کاتالوگ آمده، نه از نام کانال یوتیوب */
  trustedArtist: boolean;
}

type TargetTrack = Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> &
  Partial<Pick<IdentifiedTrack, "identifiedBy" | "youtubeMusicTrack">>;

const GUESTS = /(?<![\p{L}\p{N}])(?:feat(?:uring)?|ft)\.?\s+([^()[\]]+)/iu;

export function buildSongTarget(track: TargetTrack, rawQuery?: string): SongTarget {
  const typed = rawQuery && !/https?:\/\//i.test(rawQuery) && classifyUserInput(rawQuery).kind !== "lyrics" ? rawQuery : undefined;
  const asTyped = songRequestFromText(typed, track);
  const splitUnsure = Boolean(asTyped?.singerFromIdentity) && track.identifiedBy === "youtube";
  const guests = songTokens(GUESTS.exec(track.title)?.[1] ?? "");
  const text: SongRequest | null = asTyped && { ...asTyped, splitUnsure, guests };
  const trackRequest = songRequestFromTrack(track, typed);
  const fromTrack: SongRequest | null = trackRequest && { ...trackRequest, splitUnsure, guests };
  // هویتِ بی‌خواننده نباید شرطِ خواننده‌ای را که کاربر نوشته دور بزند
  const identity = fromTrack && !fromTrack.singers.length && text?.singers.length
    ? { ...fromTrack, singers: text.singers, singerName: text.singerName }
    : fromTrack;
  const swapped = text && splitUnsure
    ? { ...text, singers: text.songs, songs: text.singers, singerName: text.songs[0].join(" ") }
    : null;
  const guessed = track.identifiedBy === "youtube" || track.identifiedBy === "query";
  // یوتیوب گاهی ویدیوی کنسرت را می‌دهد؛ مدت آن نباید مرجعِ نسخهٔ استودیویی باشد
  const otherVersion = guessed && [...songVariants(track.title)].some((variant) => !(text ?? identity)?.variants.has(variant));
  return {
    requests: [text, swapped, identity].filter((request): request is SongRequest => request !== null),
    identity,
    typedAgainstIdentity: Boolean(typed && asTyped && splitUnsure) && !asTyped!.singers[0].includes(requiredTokens(typed!)[0]),
    identityIsOtherVersion: otherVersion,
    durationSec: otherVersion ? undefined : track.durationSec,
    exactDuration: !guessed,
    officialDurations: [],
    concertDurations: [],
    trustedArtist: !guessed || Boolean(track.youtubeMusicTrack),
  };
}

const SAME_RECORDING_SEC = 3;
/** همان سقفی که بعد از ارسال هم روی مدت فایل اعمال می‌شود */
const DURATION_LIMIT = { sec: 30, ratio: 0.2 };
const YOUTUBE_DURATION_LIMIT = { sec: 90, ratio: 0.35 };
/**
 * فاصله از مدت نسخهٔ رسمی: تا near طبیعی است (سکوت اول و آخر)؛ تا far فقط آخرین چاره است، آن هم با
 * عنوانی که دقیقاً خواننده و آهنگ را می‌گوید؛ بیشتر از آن ضبط دیگر یا فایل بریده است.
 */
const officialNearSec = (official: number) => Math.max(8, official * 0.03);
const officialFarSec = (official: number) => Math.max(12, official * 0.1);

/**
 * مدت‌ها را از فهرست جستجو یاد می‌گیرد:
 * - نسخهٔ رسمیِ قفل، مرجع مدت است و آپلودهای هم‌نامی که مدتشان نمی‌خواند کاور یا تغییرداده‌اند.
 *   تک‌آهنگ و آلبوم مدت‌های مختلف دارند، پس همه نگه داشته می‌شوند.
 * - آپلودهایی که برچسب کنسرت دارند، کنسرت‌های بی‌برچسب را لو می‌دهند.
 */
export function learnDurations(
  target: SongTarget,
  listing: { title: string; uploader?: string; durationSec: number; locked: boolean }
): void {
  const { title, uploader = "", durationSec: length, locked } = listing;
  if (length < 60) return;
  const requests = [...target.requests, ...(target.identity ? [target.identity] : [])];
  const labelledConcert = songVariants(title).has("live");
  for (const request of requests) {
    if (labelledConcert && !request.variants.has("live")) {
      const asConcert = matchSong({ ...request, variants: new Set([...request.variants, "live"]) }, { title, artists: [uploader] });
      if (!asConcert.ok) continue;
      target.concertDurations.push(length);
      return;
    }
    const match = matchSong(request, { title, artists: [uploader] });
    // «Believer (feat. Lil Wayne)» ضبط دیگری است و «Billie Jean | 882s» میکس بلند؛ هیچ‌کدام مرجع نیست.
    // کوتاه‌تر بودن طبیعی است: یوتیوب گاهی ویدیویی چند برابرِ خودِ آهنگ می‌دهد.
    const expected = target.durationSec;
    const plausible = !expected || (length <= expected * (1 + YOUTUBE_DURATION_LIMIT.ratio) && length >= expected * 0.3);
    if (locked && plausible && match.ok && match.plainTitle && isSingersOwnAccount(request, uploader)) {
      target.officialDurations.push(length);
      return;
    }
  }
}

const sameAs = (references: number[], length: number) =>
  references.some((reference) => Math.abs(length - reference) <= SAME_RECORDING_SEC);

/** دستِ‌کم دو آپلودِ برچسب‌دار، تا یک برچسب اشتباه نسخهٔ استودیویی را کنار نزند. */
const isConcertLength = (target: SongTarget, length: number, toleranceSec = 2) =>
  target.concertDurations.filter((concert) => Math.abs(concert - length) <= toleranceSec).length >= 2;

/** null یعنی این نتیجه آهنگِ خواسته‌شده نیست و بیت‌ریتش هرچه باشد کنار گذاشته می‌شود. */
export function judgeSong(
  target: SongTarget,
  candidate: SongCandidateText & {
    durationSec?: number;
    /** پست سایت موزیک: عنوانش توضیح هم دارد («با کیفیت عالی و متن») و این نشانهٔ نسخهٔ دیگر نیست */
    descriptiveTitle?: boolean;
  }
): SongVerdict | null {
  const { officialDurations } = target;
  // ویدیوی کنسرت در یوتیوب کمی مقدمه هم دارد؛ مدتش مرجع نیست
  const fromConcert = target.durationSec && !target.exactDuration && isConcertLength(target, target.durationSec, 10);
  const expected = fromConcert ? undefined : target.durationSec;
  const length = candidate.durationSec;
  if (length && isConcertLength(target, length) && !sameAs(expected ? [...officialDurations, expected] : officialDurations, length)) return null;
  const gap = expected && length ? Math.abs(length - expected) : null;
  const within = (limit: { sec: number; ratio: number }) =>
    gap === null || (gap <= limit.sec && gap / expected! <= limit.ratio);
  // ضبط‌های قدیمی ایرانی چند انتقال با مدت‌های مختلف دارند؛ آن‌جا مدت رسمی فقط اطمینان می‌دهد، رد نمی‌کند.
  const persian = target.requests.some((request) => request.persian);
  // یوتیوب گاهی نسخهٔ ۶ دقیقه‌ایِ آلبوم یا ویدیویی بلند را می‌دهد و خودِ خواننده نسخهٔ ۴ دقیقه‌ای هم منتشر کرده
  // («Get Lucky»). وقتی مدت رسمی معلوم است، پایین‌تر با همان سنجیده می‌شود، نه با ویدیو.
  const officialRelease = !target.exactDuration && Boolean(length) && sameAs(officialDurations, length!);
  const knowsOfficial = !target.exactDuration && !persian && officialDurations.length > 0;
  if (!officialRelease && !knowsOfficial && !within(target.exactDuration ? DURATION_LIMIT : YOUTUBE_DURATION_LIMIT)) return null;

  const sameRecording = Boolean(length) && sameAs(expected ? [...officialDurations, expected] : officialDurations, length!);
  const checkOfficial = Boolean(length) && officialDurations.length > 0 && !persian && !sameRecording;
  const nearOfficial = (limitSec: (official: number) => number) =>
    !checkOfficial || officialDurations.some((official) => Math.abs(length! - official) <= limitSec(official));
  if (!nearOfficial(officialFarSec)) return null;

  for (const request of target.requests) {
    const match = matchSong(request, candidate);
    if (!match.ok) continue;
    const plain = match.plainTitle || Boolean(candidate.descriptiveTitle);
    if (!nearOfficial(officialNearSec) && !(plain && match.singerInTitle)) continue;
    let confidence: SongVerdict["confidence"] =
      plain && (sameRecording || (match.officialSinger && !officialDurations.length)) ? 2 : plain || sameRecording ? 1 : 0;
    // کاربر خواننده را ننوشته («Hello»)؛ همنامِ خوانندهٔ دیگر نباید جای آهنگ شناسایی‌شده بنشیند.
    if (!request.singers.length && target.identity && !matchesSinger(target.identity, candidate)) {
      if (target.trustedArtist && !sameRecording) continue;
      confidence = sameRecording ? 1 : 0;
    }
    if (!within(DURATION_LIMIT)) confidence = officialRelease && confidence ? 1 : 0;
    if (!nearOfficial(officialNearSec) || !match.singerShown) confidence = 0;
    return {
      basis: request.basis,
      confidence,
      officialSinger: match.officialSinger,
      durationGapSec: gap,
      sameAsIdentity: Boolean(target.identity && matchSong(target.identity, candidate).ok),
    };
  }
  return null;
}

// ───────────────────────── آنچه شزم از خودِ فایل شنیده ─────────────────────────

/** نامی که شزم برای یک تکه از فایل گفته */
export interface HeardClip {
  /** تکه از کدام ثانیهٔ فایل بریده شده */
  atSec: number;
  title: string;
  artist: string;
  /** جای همین تکه در ضبطی که شزم اسم برده */
  offsetSec: number | null;
}

/** same: همان آهنگ | other: صریحاً آهنگ یا نسخهٔ دیگری | unknown: چیزی ثابت نشده، پس فایل رد نمی‌شود */
export type HeardVerdict = "same" | "other" | "unknown";

const LATIN_TOKEN = /^[\p{Script=Latin}\p{N}]+$/u;
/** «Take On Me (1984 7" Version)» از خودِ خواننده انتشار دیگری از همان ضبط است؛ Live و Karaoke جدا شناخته می‌شوند */
const PLAIN_RELEASE = /\b(?:version|ver|edit)\b/giu;

/**
 * نامی که شزم برای یک تکه گفته:
 * - cover: همین آهنگ با اجرای کس دیگری
 * - unrelated: نسخهٔ دیگرِ خودِ خواننده یا نامی کاملاً بی‌ربط؛ هیچ‌کدام به‌تنهایی مدرک محکمی نیست
 */
function judgeHeardName(target: SongTarget, heard: Pick<HeardClip, "title" | "artist">): "same" | "cover" | "unrelated" | "unknown" {
  const own = target.requests.some((request) => hasSinger(request, songTokens(heard.artist), heard.artist));
  const name = own ? heard.title.replace(PLAIN_RELEASE, " ") : heard.title;
  const matches = target.requests.map((request) => matchSong(request, { title: name, artists: [heard.artist] }));
  if (matches.some((match) => match.ok)) return "same";
  const otherVersion = matches.some((match) => !match.ok && match.reason === "unwanted_variant");

  const title = songTokens(name);
  const everything = [...title, ...songTokens(heard.artist)];
  // هر برداشت جدا سنجیده می‌شود: در برداشتِ برعکسِ متن، «Bohemian Rhapsody» جای خواننده نشسته است
  const readings = target.requests.map((request) => ({
    singer: request.singers.some((singer) => coverage(singer, everything, request.persian).some(Boolean)) ||
      isSameKnownSinger(request.singerName, heard.artist),
    song: request.songs.some((song) => ratio(coverage(song, title, request.persian)) >= 0.6),
  }));
  const songHeard = readings.some(({ song }) => song);
  if (otherVersion) return songHeard && !own ? "cover" : "unrelated";
  if (readings.some(({ singer, song }) => singer && song)) return "unknown";
  if (songHeard) return "cover";
  const persian = target.requests.some((request) => request.persian);
  // «چرا رفتی» در شزم «Why Did You Leave Me?» است: نام دیگر از همان خواننده شاید فقط ترجمه باشد
  if (persian) return readings.some(({ singer }) => singer) ? "unknown" : "unrelated";
  // «Группа крови» با «Gruppa krovi» قابل مقایسه نیست
  const wanted = target.requests.flatMap((request) => [...request.songs, ...request.singers].flat());
  return [...wanted, ...everything].every((token) => LATIN_TOKEN.test(token)) ? "unrelated" : "unknown";
}

/** سکوت یا مقدمهٔ اضافه در اول فایل؛ بیشتر از این یعنی فقط تکه‌ای از آن ضبط در فایل هست (ریمیکس، میکس دی‌جی) */
const HEARD_SHIFT_SEC = 10;

/**
 * فایل فقط وقتی رد می‌شود که خودِ ضبطِ دیگری باشد: چند تکه همان نام را بگیرند و جای هرکدام در آن ضبط
 * همان جای فایل باشد (یا هر سه به یک اندازه جابه‌جا). برای کاورِ همین آهنگ دو تکه بس است. برای نام‌های دیگر هر سه تکه لازم است، چون
 * ریمیکسِ خودِ خواننده صدای مشترک دارد («Diamonds») و در شزم انتشارهای قلابی با نام بی‌ربط روی ضبط اصلی
 * هست («Take Me To Church» → «Rangdari Pe Raj»).
 */
export function judgeHeard(target: SongTarget, clips: HeardClip[]): { verdict: HeardVerdict; heard?: HeardClip } {
  // کاور یا کنسرت را خودِ کاربر خواسته؛ شزم معمولاً نام نسخهٔ اصلی را می‌گوید
  if (target.requests[0]?.variants.size) return { verdict: "unknown" };
  const judged = clips.map((clip) => ({ clip, kind: judgeHeardName(target, clip) }));
  const same = judged.find(({ kind }) => kind === "same");
  if (same) return { verdict: "same", heard: same.clip };
  const name = (clip: HeardClip) => songTokens(`${clip.artist} ${clip.title}`).join(" ");
  // تکه‌ای بریده از یک کاور («Lose Yourself» از GranDimez): هر سه تکه همان نام و همه با یک جابه‌جایی
  const cutCover = () => {
    const shifts = judged.map(({ clip }) => (clip.offsetSec ?? NaN) - clip.atSec);
    return judged.length >= 3 && judged.every(({ clip, kind }) => kind === "cover" && name(clip) === name(judged[0].clip)) &&
      Math.max(...shifts) - Math.min(...shifts) <= HEARD_SHIFT_SEC ? judged[0] : undefined;
  };
  const others = judged.filter(({ clip, kind }) =>
    kind !== "unknown" && clip.offsetSec !== null && Math.abs(clip.offsetSec - clip.atSec) <= HEARD_SHIFT_SEC);
  const wrong = others.find(({ clip, kind }) =>
    others.filter((other) => name(other.clip) === name(clip)).length >= (kind === "cover" ? 2 : 3)) ?? cutCover();
  return wrong ? { verdict: "other", heard: wrong.clip } : { verdict: "unknown" };
}

type RankedSong = Pick<SourcedMp3, "match" | "kbps">;

/** اول درستی، بعد بیت‌ریت؛ نسخهٔ نامطمئن‌تر با هیچ بیت‌ریتی از نسخهٔ مطمئن جلو نمی‌زند. */
export function compareSongs(a: RankedSong, b: RankedSong): number {
  const basis = (song: RankedSong) => (song.match?.basis === "text" ? 0 : 1);
  return (
    basis(a) - basis(b) ||
    (b.match?.confidence ?? 0) - (a.match?.confidence ?? 0) ||
    (b.kbps ?? 0) - (a.kbps ?? 0) ||
    Number(b.match?.officialSinger ?? false) - Number(a.match?.officialSinger ?? false) ||
    (a.match?.durationGapSec ?? 9_999) - (b.match?.durationGapSec ?? 9_999)
  );
}

/**
 * یوتیوب خواننده و آهنگ را برعکس گفته («Billie Jean — Michael Jackson»). عنوان فایل به‌تنهایی کافی
 * نیست، چون خیلی‌ها «آهنگ - خواننده» می‌نویسند؛ ترتیب متن کاربر هم باید خلاف یوتیوب باشد.
 */
function reversesIdentity(target: SongTarget, hit: Pick<SourcedMp3, "artist" | "title">): boolean {
  const { identity } = target;
  if (!target.typedAgainstIdentity || !identity?.singers.length || !hit.artist || !hit.title) return false;
  const says = (wanted: string[][], text: string) => wanted.some((group) => coverage(group, songTokens(text), identity.persian).every(Boolean));
  return says(identity.songs, hit.artist) && says(identity.singers, hit.title) && !says(identity.singers, hit.artist);
}

/** نام و کاورِ یوتیوب روی این فایل نمی‌نشیند: ویدیوی یوتیوب نسخهٔ دیگری بود (بی‌کلام، کنسرت) یا نام‌ها برعکس بودند. */
export const identityMislabels = (target: SongTarget, hit: Pick<SourcedMp3, "artist" | "title">): boolean =>
  target.identityIsOtherVersion || reversesIdentity(target, hit);

/** نامی که به کاربر نشان داده می‌شود؛ نام کانالِ آپلودکننده جای خواننده را نمی‌گیرد. */
export function displayIdentity(target: SongTarget, hit: Pick<SourcedMp3, "artist" | "title">): { artist: string; title: string } {
  if (hit.artist && hit.title && reversesIdentity(target, hit)) return { artist: hit.artist, title: hit.title };
  const text = target.requests.find((request) => request.basis === "text");
  // «شادمهر عقیلی | تقدیر» گاهی به عنوانِ «شادمهر عقیلی» خوانده می‌شود؛ عنوانِ بدون نام آهنگ نشان داده نمی‌شود
  const namesSong = (title: string) => !text || text.songs.some((song) => coverage(song, songTokens(title), text.persian).every(Boolean));
  if (hit.artist && hit.title && namesSong(hit.title) && (!text || matchesSinger(text, { title: "", artists: [hit.artist] }))) {
    return { artist: hit.artist, title: hit.title };
  }
  return text?.singers.length && text.display ? text.display
    : { artist: hit.artist ?? "Unknown Artist", title: hit.title ?? text?.display?.title ?? "Unknown Track" };
}

/** کوئری‌های جستجو از هویت؛ عنوان دوزبانه («Kabeh معین ـ کعبه») به دو کوئری یک‌خطی می‌شکند. */
export function identitySearchQueries(track: Pick<IdentifiedTrack, "artist" | "title">): string[] {
  const artist = isGenericMusicArtist(track.artist) ? "" : track.artist;
  const title = cleanTrackQuery("", track.title) || track.title;
  const words = title.split(/[^\p{L}\p{N}'’]+/u).filter(Boolean);
  const persian = words.filter(isPersianText);
  const latin = words.filter((word) => !isPersianText(word));
  const alias = artist ? resolvePersianArtistAlias(artist) : null;
  const persianArtist = isPersianText(artist) ? artist : alias ?? "";
  // عنوان معمولاً خواننده را هم دارد؛ دوبار نوشتنش جستجوی ساندکلاد را خالی برمی‌گرداند.
  const join = (singer: string, part: string[]) => {
    const said = new Set(songTokens(part.join(" ")));
    const prefix = songTokens(singer).every((token) => said.has(token)) ? "" : singer;
    return `${prefix} ${part.join(" ")}`.trim();
  };
  const latinArtist = isPersianText(artist) ? "" : artist;
  const singer = new Set(songTokens(artist));
  // «OFFICIAL TRACK حامد همایون - چتر خیس»: بخش لاتین نام آهنگ را ندارد؛ فهرست خودِ خواننده جستجو می‌شود
  const namesSong = latin.some((word) => songTokens(word).some((token) => !NOISE.has(token) && !singer.has(token)));
  const queries = persian.length && latin.length
    ? [join(persianArtist, persian), namesSong ? join(latinArtist, latin) : latinArtist]
    : [cleanTrackQuery(artist, title), join(persianArtist, words)];
  return [...new Set(queries.filter(Boolean))];
}
