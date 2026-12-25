/**
 * «آیا این نتیجه همان آهنگی است که کاربر خواسته؟»
 *
 * تنها مرجع تطبیق برای ساندکلاد و سایت‌های فارسی. اول با متن خود کاربر سنجیده می‌شود
 * و فقط اگر چیزی پیدا نشد با عنوان/خوانندهٔ شناسایی‌شده. بیت‌ریت در تطبیق هیچ نقشی
 * ندارد و فقط بین نسخه‌هایی که درستی‌شان یکسان است مقایسه می‌شود (compareSongs).
 */
import {
  classifyUserInput,
  cleanMediaTitle,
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

/** واژه‌ای که کنار نام هنرمند می‌آید ولی جزئی از آن نیست؛ در «خواننده - آهنگ» کامل حساب می‌شوند (NOISE) */
const BARE_NAME_NOISE = words("official topic music موسیقی اهنگ کانال channel music group");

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

const firstToken = (token: string) => token.replace(/^(?:the|a|an)(?=[^\s]{2})/u, "");

function sameToken(wanted: string, actual: string, persianContext: boolean): boolean {
  if (wanted === actual || firstToken(wanted) === firstToken(actual)) return true;
  if (wanted === actual) return true;
  const wantedFa = isPersianText(wanted);
  if (wantedFa !== isPersianText(actual)) {
    return finglishPattern(wantedFa ? wanted : actual).test(wantedFa ? actual : wanted);
  }
  if (wantedFa || !persianContext || wanted.length < 4 || actual.length < 3) return false;
  const key = finglishKey(wanted);
  return key.length >= 3 && key === finglishKey(actual);
}

/** حروف لاتینِ هر صامت فارسی، با یکی از املاهای رایج */
const LATIN_OF_LETTER: Record<string, string> = {
  ب: "b", پ: "p", ت: "t", ط: "t", ث: "s", س: "s", ص: "s", ج: "j", چ: "ch", ح: "h", ه: "h", خ: "kh", د: "d", ذ: "z", ز: "z",
  ض: "z", ظ: "z", ر: "r", ژ: "zh", ش: "sh", غ: "gh", ق: "gh", ف: "f", ک: "k", گ: "g", ل: "l", م: "m", ن: "n",
};
const VOWEL_LETTER = /[اعویء]/;

/**
 * کلید یک واژهٔ فارسی به لاتین، تا «معین» و Moein یا «تقدیر» و Taghdir یکی حساب شوند: مصوت کوتاه نوشته نمی‌شود و
 * هیچ‌کس دو املای لاتین را یکسان نمی‌نویسد، پس هر جای خالیِ مصوت فقط «a» یا «o» می‌شود و مصوت بلندِ آخر هم می‌آید.
 * «کعبه» ← kabh و Kabeh ← kabh. فقط برای نام خواننده: «آن» و «این» یکی درمی‌آیند.
 */
export function persianSyllableKey(text: string): string {
  let out = "";
  let gap = "";
  for (const letter of foldSongText(text).replace(/[^\p{L}]+/gu, "")) {
    if (VOWEL_LETTER.test(letter)) {
      gap += letter;
      continue;
    }
    if (gap) out += /[او]/.test(gap) ? "o" : "a";
    gap = "";
    out += LATIN_OF_LETTER[letter] ?? letter;
  }
  if (gap) out += /[او]/.test(gap) ? "o" : "a";
  return out.replace(/(.)\1+/g, "$1");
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
  /** متن کاربر فقط نام آهنگ است («Billie Jean»، «Hello»): همین نام، خوانندهٔ آهنگ هم حساب نمی‌شود */
  titleOnly?: boolean;
  /** واژه‌های خودِ متن کاربر به همان ترتیب؛ نامی که با آن‌ها شروع می‌شود با خودِ آهنگ توضیح داده شده است */
  typed?: string[];
  /** همان واژه‌ها با حروف بزرگ و کوچهِ خودِ کاربر */
  typedWords?: string[];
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
  // «Billie Jean Michael Jackson»، «Adele Hello»: خواننده کنار نام آهنگ و بدون خط تیره
  if (!singer.length && !/\s[-–—]\s/u.test(input.cleanQuery || raw)) singer = singerTypedWithTitle((input.cleanQuery || raw).split(/\s+/u));
  // «Billie Jean»: خط تیره‌ای نیست و نام خوانندهٔ شناخته‌شده‌ای هم در متن نیست؛ خودِ این نام خواننده نیست، نام آهنگ است.
  // «Hello - Adele»: همان خط تیره هم هنرمندی را معرفی نمی‌کند که خودِ نام آهنگ در آن است
  let nameFirst = false;
  if (!singer.length) {
    const query = input.cleanQuery || raw;
    const parsed = parseArtistAndTitle(query);
    const hasDash = /\s[-–—]\s/u.test(query);
    const named = parsed.artist !== "Unknown Artist" ? requiredTokens(parsed.artist) : [];
    const insideSong = !named.length || coverage(named, tokens, input.isPersian).every(Boolean);
    if (hasDash && !insideSong) singer = named;
    nameFirst = !hasDash;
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
    ...(nameFirst ? { titleOnly: true } : {}),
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
  track: Pick<IdentifiedTrack, "artist" | "title"> & Partial<Pick<IdentifiedTrack, "identifiedBy">>,
  requestedText?: string
): SongRequest | null {
  // ویدیوی یوتیوبی که نامش فقط «Billie Jean» است خواننده را هم «Billie Jean» دارد؛ آن نام خواننده نیست
  const named = !isGenericMusicArtist(track.artist) && !(track.identifiedBy === "youtube" && track.artist && track.title &&
    songTokens(track.artist).join(" ") === songTokens(track.title).join(" "));
  const known = named;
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

export interface QueryIdentityEvidence {
  title: string;
  uploader?: string;
  claimedArtist?: string;
  /** مدتِ کامل، نه مدتِ پیش‌نمایشِ قفل‌شده */
  durationSec?: number;
}

/**
 * وقتی اسپاتیفای و یوتیوب هویتی نداده‌اند، یک آیتم قفل‌شده می‌تواند مرز خواننده/آهنگ را ثابت کند.
 * شرط سخت‌گیرانه: نام خواننده و عنوانِ همان آیتم باید دقیقاً همهٔ توکن‌های متن کاربر را، بدون توکن اضافه، بسازند.
 * بنابراین «Lithium/Nirvana» با عنوانِ فقط «Smells Like Teen Spirit» هویت «Nirvana» را نمی‌سازد.
 * caller باید فقط از شواهد قفل‌شده برای بازسازیِ هدف استفاده کند؛ این تابع خود آیتم را تأیید نمی‌کند.
 */
export function inferQueryIdentity(
  rawQuery: string | undefined,
  evidence: readonly QueryIdentityEvidence[]
): Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> | null {
  if (!rawQuery?.trim()) return null;
  const input = classifyUserInput(rawQuery);
  const wanted = songTokens(input.cleanQuery || rawQuery);
  if (wanted.length < 2) return null;
  const sorted = (tokens: string[]) => [...tokens].sort();
  const sameTokens = (left: string[], right: string[]) =>
    left.length === right.length && sorted(left).every((token, i) => token === sorted(right)[i]);
  const accountKey = (text: string) => songTokens(text).join("")
    .replace(/^the(?=.{3})/, "")
    .replace(/(?:official|music|vevo|topic|band|channel|tv)+$/, "");
  const matches: Array<Pick<IdentifiedTrack, "artist" | "title" | "durationSec">> = [];
  for (const item of evidence) {
    const parsed = parseArtistAndTitle(item.title, item.uploader || item.claimedArtist);
    if (isGenericMusicArtist(parsed.artist) || !parsed.title || parsed.title === "Unknown Track") continue;
    const artist = songTokens(parsed.artist);
    const title = songTokens(parsed.title);
    if (!artist.length || !title.length || !sameTokens([...artist, ...title], wanted)) continue;
    const evidenceArtist = item.uploader || item.claimedArtist || "";
    // عنوان برعکسِ «Billie Jean - Michael Jackson» با حسابِ Michael Jackson
    // هویتِ برعکس نمی‌سازد؛ حساب یا aliasِ خواننده باید همان نام را تایید کند.
    if (!evidenceArtist || (accountKey(parsed.artist) !== accountKey(evidenceArtist) && !isSameKnownSinger(parsed.artist, evidenceArtist))) continue;
    matches.push({
      artist: parsed.artist,
      title: parsed.title,
      ...(item.durationSec && item.durationSec >= 60 ? { durationSec: item.durationSec } : {}),
    });
  }
  const identities = new Set(matches.map((match) => songTokens(`${match.artist} ${match.title}`).join(" ")));
  if (identities.size !== 1) return null;
  const [match] = matches;
  const durations = [...new Set(matches.map((item) => item.durationSec).filter((duration): duration is number => Boolean(duration)))];
  return {
    artist: match.artist,
    title: match.title,
    ...(durations.length === 1 ? { durationSec: durations[0] } : {}),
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
  return request.singers.some((singer) => coverage(singer, pool, request.persian).every(Boolean) ||
    // خوانندهٔ انگلیسی که کاربر فارسی نوشته («اد شیرن» برای Ed Sheeran)
    (request.persian && singer.every((token) => pool.some((actual) => sameToken(token, actual, true))))) ||
    isSameKnownSinger(request.singerName, text);
}

/** خوانندهٔ این نتیجه همان خوانندهٔ خواسته است؟ خوانندهٔ نامعلوم = بله (چیزی برای رد کردن نیست). */
export function matchesSinger(request: SongRequest, candidate: SongCandidateText): boolean {
  if (!request.singers.length) return true;
  const text = [...(candidate.artists ?? []), candidate.title].filter(Boolean).join(" ");
  return hasSinger(request, songTokens(text), text);
}

/**
 * لاتین‌نویسی یک نام فارسی («معین» ← Moein، «شادمهر عقیلی» ← Shadmehr Aghili)؛ نام‌های ثبت‌شده یک معادل دارند و
 * بقیه با کلید هجا سنجیده می‌شوند. یک واژهٔ کوتاهِ ثبت‌شده برای «ابی» و Ebi هم کافی است.
 */
function isSameTransliteration(persian: string, latin: string, anyLength = false): boolean {
  if (!isPersianText(persian) || isPersianText(latin)) return false;
  const known = foldSongText(resolvePersianArtistAlias(latin) ?? "");
  if (known && (known === foldSongText(persian) || (anyLength && songTokens(persian).length === 1 && songTokens(known)[0] === songTokens(persian)[0]))) return true;
  if (!latin.trim()) return false;
  const key = persianSyllableKey(persian);
  return key.length >= 3 && key === persianSyllableKey(latin);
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
  const typedTokens = typed ? requiredTokens(typed) : [];
  // «Hello»: عنوان ویدیوی یوتیوب هم همین است، پس خواننده‌ای که یوتیوب نوشته از متن کاربر نیامده؛ «Hello» نام خواننده نیست.
  // ولی «Hello Adele» روی ویدیوی «Adele - Hello»: خودِ خواننده در متن کاربر هست، فقط خط تیره ندارد
  const plainTitle = Boolean(asTyped?.titleOnly && !(track.identifiedBy ?? "query").startsWith("query") &&
    songTokens(track.title ?? "").join(" ") === typedTokens.join(" "));
  const typedSinger = plainTitle ? knownSingerIn(typedTokens) : [];
  const songWithoutSinger = typedTokens.filter((token) => !typedSinger.includes(token));
  const text: SongRequest | null = asTyped && {
    ...asTyped, splitUnsure, guests, typed: typedTokens, ...(typed ? { typedWords: typed.trim().split(/\s+/u) } : {}),
    ...(plainTitle && typedSinger.length && songWithoutSinger.length
      ? { singers: [typedSinger], songs: [songWithoutSinger], singerName: typedSinger.join(" ") }
      : plainTitle ? { singers: [], singerName: "" } : {}),
  };
  const trackRequest = songRequestFromTrack(track, typed);
  const fromTrack: SongRequest | null = trackRequest && { ...trackRequest, splitUnsure, guests };
  // هویتِ بی‌خواننده نباید شرطِ خواننده‌ای را که کاربر نوشته دور بزند
  const identity = fromTrack && !fromTrack.singers.length && text?.singers.length
    ? { ...fromTrack, singers: text.singers, singerName: text.singerName }
    : fromTrack;
  // «Billie Jean» روی ویدیوی «Michael Jackson - Billie Jean»: یوتیوب مرز خواننده/آهنگ را گفته و همین متن است
  const shownOnVideo = Boolean(text && !text.singers.length && !text.titleOnly && track.identifiedBy === "youtube" && fromTrack?.singers.length &&
    fromTrack.songs.some((song) => song.join(" ") === typedTokens.join(" ")));
  const swapped = text && (splitUnsure || shownOnVideo)
    ? { ...text, singers: text.songs, songs: text.singers, singerName: text.songs[0].join(" ") }
    : null;
  const guessed = track.identifiedBy === "youtube" || track.identifiedBy === "query";
  // یوتیوب گاهی ویدیوی کنسرت را می‌دهد؛ مدت آن نباید مرجعِ نسخهٔ استودیویی باشد
  const otherVersion = guessed && [...songVariants(track.title)].some((variant) => !(text ?? identity)?.variants.has(variant));
  // «Billie Jean Michael Jackson»: خواننده را خودِ کاربر کنار نام آهنگ نوشته؛ همین یک نام است، نه برداشتِ برعکس هم
  const typedWithSinger = Boolean(text?.titleOnly && text.singers.length);
  const wanted = (request: SongRequest | null) => request && !(typedWithSinger && swapped && request === swapped) ? request : null;
  const requests = [wanted(text), wanted(swapped), identity].filter((request): request is SongRequest => request !== null);
  return {
    requests,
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
  /** عکس هنری آهنگ (همین آهنگ، این اجرا)، نه یک ضبطِ معلوم؛ نبودن یعنی ضبط معلوم است */
  fromArtwork?: boolean;
}

/** same: همان آهنگ | other: صریحاً آهنگ یا نسخهٔ دیگری | unknown: چیزی ثابت نشده، پس فایل رد نمی‌شود */
export type HeardVerdict = "same" | "other" | "unknown";

/** false: عکس هنری به‌تنهایی فایل را تأیید یا رد نمی‌کند */
const ARTWORK_SURE = false;
const LATIN_TOKEN = /^[\p{Script=Latin}\p{N}]+$/u;
/** «Take On Me (1984 7" Version)» از خودِ خواننده انتشار دیگری از همان ضبط است؛ Live و Karaoke جدا شناخته می‌شوند */
/** «Edit» هم در شزم نسخهٔ اصلی است («Take On Me (Edit)»)؛ پیش از نامِ نسخهٔ دیگر، مثل Live Version، نه */
const PLAIN_RELEASE = /\bversion\b|(?<!\p{L}\s)\b(?:ver|edit)\b/giu;

/**
 * نامی که شزم برای یک تکه گفته:
 * - cover: همین آهنگ با اجرای کس دیگری
 * - unrelated: نسخهٔ دیگرِ خودِ خواننده یا نامی کاملاً بی‌ربط؛ هیچ‌کدام به‌تنهایی مدرک محکمی نیست
 */
type HeardKind = "same" | "cover" | "unrelated" | "unknown";

function judgeHeardName(target: SongTarget, heard: Pick<HeardClip, "title" | "artist" | "fromArtwork">): HeardKind {
  return judgeHeardNameOf(target.requests, heard);
}

const isOwnSinger = (requests: SongRequest[], artist: string) =>
  requests.some((request) => hasSinger(request, songTokens(artist), artist)) ||
  requests.some((request) => request.persian && [...request.singers, ...(request.singers.length ? [] : request.songs)]
    .some((group) => isSameTransliteration(group.join(" "), artist, true)));

function judgeHeardNameOf(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist" | "fromArtwork">): HeardKind {
  const kind = heardKindOf(requests, heard);
  if (kind !== "unrelated" || heard.fromArtwork) return kind;
  const singerOnly = requests.every((request) => !request.singers.length);
  return otherSingerKind(requests, heard, singerOnly && Boolean(resolvePersianArtistAlias(heard.artist)));
}

function heardKindOf(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist" | "fromArtwork">): HeardKind {
  // عکس هنری فقط «همین آهنگ» را می‌گوید و معمولاً عکس اجرای اصلی است؛ سه تکهٔ کاور با عکس اصلی هنوز کاورند
  if (heard.fromArtwork && !ARTWORK_SURE) return "unknown";
  if (isOwnSinger(requests, heard.artist)) {
    // «Live Version»: واژهٔ نسخه را حذف کردن «Behet Ghol Midam Live» می‌سازد که «Behet Ghol Midam» نیست و کاور حساب می‌شد.
    // نام فقط وقتی ساده می‌شود که خودِ آهنگ باشد و نسخهٔ دیگری در آن نباشد (Remix، Karaoke، Live)؛ وگرنه همان نام قبلی سنجیده می‌شود
    const plainName = heard.title.replace(PLAIN_RELEASE, " ");
    const versioned = plainName !== heard.title && songVariants(heard.title).size > 0;
    const matches = requests.map((request) => matchSong(request, { title: plainName, artists: [heard.artist] }));
    if (versioned && !matches.some((match) => match.ok)) {
      const asHeard = requests.map((request) => matchSong(request, { title: heard.title, artists: [heard.artist] }));
      return judgeHeardSong(requests, heard, heard.title, asHeard.some((match) => !match.ok && match.reason === "unwanted_variant"), true, true);
    }
    if (matches.some((match) => match.ok)) return "same";
    return judgeHeardSong(requests, heard, plainName, matches.some((match) => !match.ok && match.reason === "unwanted_variant"), true);
  }
  // «Moein - Kabeh»، «Shadmehr Aghili - Taghdir»: شزم خوانندهٔ فارسی را لاتین می‌نویسد
  const latin = judgeHeardLatin(requests, heard);
  if (latin) return latin;
  const matches = requests.map((request) => matchSong(request, { title: heard.title, artists: [heard.artist] }));
  if (matches.some((match) => match.ok)) return "same";
  return judgeHeardSong(requests, heard, heard.title, matches.some((match) => !match.ok && match.reason === "unwanted_variant"), false);
}

/**
 * «Dj Ale - Billie Jean»، «The Piano Guys - Hello»، «Billie Jean Cover»: نامی که با خودِ نام آهنگ شروع می‌کند هنرمندی
 * دیگر است، نه خودِ خواننده. نبودن خواننده در متن کاربر («Billie Jean») همین‌جا معلوم می‌شود.
 */
function leadingName(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist">, ownSinger?: boolean): boolean {
  if (!heard.artist.trim()) return false;
  if (ownSinger === undefined ? isOwnSinger(requests, heard.artist) : ownSinger) return false;
  const artist = songTokens(heard.artist);
  const bare = artist.filter((token) => !BARE_NAME_NOISE.has(token));
  const artistTitle = songTokens(`${heard.artist} ${heard.title}`);
  // «Billie Jean» روی نام «Billie Jean Cover»، «Hello» روی «Hello Adele»: خودِ آهنگ است با نام نسخه یا خواننده‌اش
  const namedSong = (typed: string[], words: string[], rest: string[]) => {
    const fits = typed.length > 0 && words.length > typed.length && typed.every((token, i) => sameToken(token, words[i] ?? "", false));
    return fits && (typed.length === 1 ? rest.every((word) => BARE_NAME_NOISE.has(word)) : songVariants(rest.join(" ")).size > 0);
  };
  return requests.some((request) => {
    if (request.singers.length || !request.songs.length || request.variants.size) return false;
    const typed = request.typed ?? request.songs[0];
    if (!typed.length) return false;
    // نامی که دقیقاً همین متن کاربر است، هنرمندی دیگر نیست («Hello»)
    if (artist.join(" ") === typed.join(" ")) return false;
    if (namedSong(typed, artist, artist.slice(typed.length))) return false;
    const atStart = (tokens: string[]) => typed.every((token, i) => sameToken(token, tokens[i] ?? "", request.persian));
    return (bare.length > typed.length && atStart(bare)) || (artistTitle.length > typed.length && atStart(artistTitle) && !namedSong(typed, artistTitle, artistTitle.slice(typed.length)));
  });
}

/** نامی که خودِ خواننده نگفته: آهنگ در آن هست؟ */
function judgeHeardSong(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist">, name: string, otherVersion: boolean, own: boolean, versionClip = false): HeardKind {
  // «BhgsT - Behet Ghol Midam (Live Version - Single)»: نامی بین خواننده و نام آهنگ شاید بخشی از نام آهنگ است؛ ولی خودِ
  // نامی که شزم گفته فقط وقتی یک واژه به آن چسبیده باشد (نام کوتاه و بی‌معنی یا نام یک نسخهٔ دیگر)
  const heardNames = [name];
  if (!versionClip) {
    for (const rest of [heard.artist, ...heard.artist.split(/\s+[-–—:,/]\s+|\s+-/u)].map((part) => part.trim()).filter(Boolean)) {
      const tokens = songTokens(rest);
      if (!tokens.length || isPersianText(rest) || isOwnSinger(requests, rest) || resolvePersianArtistAlias(rest) || persianArtistNames().includes(rest.toLowerCase())) continue;
      if (tokens.length === 1 || songVariants(rest).size) heardNames.push(`${rest} ${name}`);
    }
  }
  const heardArtistTokens = heardNames.length > 1 ? songTokens(heard.artist) : [];
  const everything = [...songTokens(name), ...heardArtistTokens];
  const latinHeard = !isPersianText(heard.artist);
  // هر برداشت جدا سنجیده می‌شود: در برداشتِ برعکسِ متن، «Bohemian Rhapsody» جای خواننده نشسته است
  const readings = requests.map((request) => ({
    singer: request.singers.some((singer) => coverage(singer, everything, request.persian).some(Boolean)) ||
      isSameKnownSinger(request.singerName, heard.artist) ||
      (latinHeard && request.singers.some((singer) => isSameTransliteration(singer.join(" "), heard.artist, true))) ||
      (heardArtistTokens.length > 0 && request.persian && request.singers.some((singer) => isSameTransliteration(singer.join(" "), heardArtistTokens.join(" "), true))),
    song: heardNames.some((text) => request.songs.some((song) => ratio(coverage(song, songTokens(text), request.persian)) >= 0.6)),
  }));
  const songHeard = readings.some(({ song }) => song);
  const persian = requests.some((request) => request.persian);
  // آهنگ در آن نام نیست و هیچ‌کس آن را خوانندهٔ خواسته‌شده نمی‌نامد: کاور نیست
  const unrelated = () => {
    // «چرا رفتی» در شزم «Why Did You Leave Me?» است: نام دیگر از همان خواننده شاید فقط ترجمه باشد
    if (persian) return readings.some(({ singer }) => singer) ? "unknown" : "unrelated";
    // «Группа крови» با «Gruppa krovi» قابل مقایسه نیست
    const wanted = requests.flatMap((request) => [...request.songs, ...request.singers].flat());
    return [...wanted, ...everything].every((token) => LATIN_TOKEN.test(token)) ? "unrelated" : "unknown";
  };
  if (otherVersion) return songHeard && !own ? "cover" : "unrelated";
  // خودِ خواننده، همین آهنگ با نامی جز نام آن («Mohsen Yeganeh - BhgsT - Behet Ghol Midam (Live Version - Single)»):
  // نسخهٔ دیگری از همین آهنگ است؛ با جای تکه‌ها رد می‌شود، وگرنه چیزی ثابت نیست
  if (!songHeard) {
    // نامِ ترجمه‌شده از خودِ خوانندهٔ فارسی، آهنگِ دیگری را ثابت نمی‌کند («چرا رفتی» ← Why Did You Leave Me?)
    if (readings.some(({ singer }) => singer) && !leadingName(requests, heard)) return "unknown";
    return unrelated();
  }
  // خودِ خواننده، همین آهنگ با نامی جز نام آن و یک نسخهٔ خواسته‌نشده («… Live Version - Single»، «(Remix)»): با جای
  // تکه‌ها رد می‌شود؛ بدون آن، اگر خودِ نام آهنگ گفته شده چیزی ثابت نیست
  if (otherVersion && own) return versionClip ? "unrelated" : "unknown";
  if (leadingName(requests, heard)) return "unrelated";
  if (readings.some(({ singer, song }) => singer && song)) return "unknown";
  return "cover";
}

/**
 * نامی که برای همین آهنگ آمده و در آن خوانندهٔ دیگری جز خودِ آهنگ نام برده شده: «Hello (Adele Cover)»، «Hello by
 * Adele»، «Billie Jean — Dj Ale». چیزی که خوانندهٔ شناخته‌شده نیست («Billie Jean LoLo mix») حساب نیست.
 */
function namesOtherSinger(request: SongRequest, text: string): boolean {
  if (isPersianText(text)) return false;
  const parts = text.split(/\s+[-–—]\s+|[()[\]{}|,;:/]|\s+\b(?:cover(?:ed)?\s+by|by|covered)\b\s+/iu).map((part) => part.trim()).filter(Boolean);
  const rest = parts.filter((part) => !namesSong(request, part) && !songTokens(part).every((token) => BARE_NAME_NOISE.has(token) || isVariantWord(token)));
  return rest.some((part) => !isOwnSinger([request], part) && artistIsKnown(part));
}

/** نام آهنگ در این متن هست؟ لاتین‌نویسی نام فارسی هم حساب است («کعبه» ← Kabeh). */
const namesSong = (request: SongRequest, text: string) =>
  request.songs.some((song) => ratio(coverage(song, songTokens(text), request.persian)) >= 0.6) ||
  (!isPersianText(text) && request.songs.some((song) => isSameTransliteration(song.join(" "), text)));

/**
 * نامی که خودِ خواننده نگفته: همان آهنگ با اجرای کس دیگری، یا بی‌ربط؟ خوانندهٔ خواسته‌شده در نام نباشد و
 * نامی جز آن در اول باشد («Dj Ale - Billie Jean»، «The Piano Guys - Hello»، «Billie Jean Cover») یا نامِ
 * خوانندهٔ شناخته‌شده‌ای دیگر باشد، اجرای دیگری است. فقط وقتی خواننده در متن کاربر معلوم نیست («Billie Jean»)؛
 * با خوانندهٔ معلوم، نام دیگری هم می‌تواند ترجمه باشد («چرا رفتی» ← Why Did You Leave Me?).
 */
function otherSingerKind(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist">, coverNamesSong: boolean): "cover" | "unrelated" {
  if (!heard.artist.trim() || isOwnSinger(requests, heard.artist)) return "unrelated";
  const ownTitle = requests.some((request) => namesSong(request, heard.title) && !isOwnSinger(requests, `${heard.artist} ${heard.title}`));
  if (!ownTitle || leadingName(requests, heard)) return "unrelated";
  return coverNamesSong ? "cover" : "unrelated";
}

/** نامِ یک خوانندهٔ شناخته‌شده (ثبت‌شده یا خودِ خوانندهٔ متن کاربر)؛ «Dj Ale» نیست */
const isKnownArtist = (requests: SongRequest[], name: string) => Boolean(resolvePersianArtistAlias(name)) || isOwnSinger(requests, name);

/**
 * هر تکه اجرای همین آهنگ با هنرمندی دیگر است: همهٔ تکه‌ها نام همین آهنگ را دارند (لاتین‌نویسی نام فارسی هم) و
 * خودِ خواننده نیستند («Dj Ale - Billie Jean»، «Ameritz - Karaoke - Billie Jean»). خواننده‌ای در متن کاربر نیست
 * («Billie Jean»). سه چیز لازم است تا «آهنگِ همنامِ کس دیگر» خودِ آهنگ حساب نشود: نامی که خوانندهٔ شناخته‌شده‌ای
 * دیگر است یا با نام آهنگ شروع می‌شود (خودِ آهنگ با همان نام چند بار در شزم هست)، بیش از یک نام، و در نام
 * آهنگ جز خودِ نام آهنگ و «کاور/کارائوکه» هیچ‌کس دیگری نیامده باشد («Hello (Adele Cover)» از خودِ Adele است).
 */
/**
 * وقتی کاربر فقط نام آهنگ را نوشته، matchSong برای هر هنرمندی «same» می‌دهد. اگر کنار آن، شزم دست‌کم یک تکه را
 * کاور همین آهنگ نامیده و همهٔ سه تکه نام همین آهنگ را دارند، با هم کاور بودن را ثابت می‌کنند؛ نام‌های متفاوت لازم نیست.
 */
function allClipsCoverOfSong(requests: SongRequest[], clips: HeardClip[]): boolean {
  const [first] = requests;
  if (!first || clips.length < 3 || requests.some((request) => request.singers.length || request.variants.size)) return false;
  if (clips.some((clip) => clip.fromArtwork || !clip.artist.trim() || !namesSong(first, clip.title))) return false;
  if (new Set(clips.map((clip) => songTokens(clip.artist).join(" "))).size < 2) return false;
  const kinds = clips.map((clip) => judgeHeardNameOf(requests, clip));
  return kinds.some((kind) => kind === "cover") && kinds.every((kind) => kind === "same" || kind === "cover");
}

export function everyClipOtherSinger(requests: SongRequest[], clips: HeardClip[]): boolean {
  const [first] = requests;
  if (!first || !clips.length || requests.some((request) => request.singers.length || request.variants.size) || clips.length < 3) return false;
  if (clips.some((clip) => clip.fromArtwork || !clip.artist.trim() || isOwnSinger(requests, `${clip.artist} ${clip.title}`) || !namesSong(first, clip.title))) return false;
  const artists = clips.map((clip) => clip.artist.trim());
  if (new Set(artists.map((artist) => songTokens(artist).join(" "))).size < 2) return false;
  if (clips.some((clip) => namesOtherSinger(first, `${clip.artist} ${clip.title}`))) return false;
  return artists.some((artist, i) => isKnownArtist(requests, artist) || startsWithTyped(first, artist) || leadingName(requests, clips[i]));
}

/** شزم خوانندهٔ فارسی را لاتین گفته («Moein - Kabeh» به‌جای «معین - کعبه»): null یعنی این نام فارسیِ لاتین‌نوشته نیست. */
function judgeHeardLatin(requests: SongRequest[], heard: Pick<HeardClip, "title" | "artist">): HeardKind | null {
  const latinArtist = heard.artist.trim();
  const latinTitle = !isPersianText(heard.title) ? heard.title.replace(PLAIN_RELEASE, " ") : "";
  if (!latinArtist || !latinTitle.trim() || isPersianText(latinArtist)) return null;
  if (!requests.some((request) => request.persian)) return null;
  const plain = !songVariants(`${latinArtist} ${latinTitle}`).size && !creditsOtherPeople(requests[0], `${latinArtist} ${latinTitle}`);
  const titleTokens = songTokens(latinTitle);
  // نامِ آهنگِ فارسی هم با املاهای فینگلیش سنجیده می‌شود؛ این استثناء فقط به
  // عنوان محدود می‌ماند و خوانندهٔ ناشناس را به‌جای خوانندهٔ خواسته‌شده نمی‌شناسد.
  const songMatchesLatin = (song: string[], latin: string) => {
    const actual = songTokens(latin);
    return isSameTransliteration(song.join(" "), latin) ||
      (song.length === actual.length && song.every((token, i) => isPersianText(token) && finglishPattern(token).test(actual[i])));
  };
  const creditsSinger = (request: SongRequest) => request.singers.length
    ? request.singers.some((singer) => isSameTransliteration(singer.join(" "), latinArtist, true))
    : request.songs.some((song) => isSameTransliteration(song.join(" "), latinArtist, true));
  if (plain && titleTokens.length && requests.some((request) =>
    request.persian && creditsSinger(request) && request.songs.some((song) => songMatchesLatin(song, latinTitle)))) return "same";
  // «Googoosh - Pol (Live)»: خودِ خواننده، نسخهٔ دیگر
  if (isOwnSinger(requests, latinArtist)) return "unrelated";
  const artistTokens = songTokens(latinArtist);
  // «Ahmet Kilic - Kabeh»: آهنگِ فارسیِ خواسته‌شده با نام لاتینش و هنرمندی دیگر
  const artistNamesSong = requests.some((request) => request.persian && request.songs.some((song) => isSameTransliteration(song.join(" "), latinArtist, true)));
  const songHeard = artistNamesSong || (titleTokens.length > 0 && requests.some((request) => request.persian &&
    request.songs.some((song) => songMatchesLatin(song, latinTitle))));
  // اگر فقط نامِ لاتینِ آهنگِ فارسی با نام فارسی یکی شده باشد، هنوز نمی‌توان
  // گفت این اجرای دیگری است؛ عنوان ترجمه/فینگلیش ممکن است همان ضبط اصلی باشد.
  if (songHeard) return "unknown";
  const singerHeard = artistTokens.length > 0 && requests.some((request) => request.persian &&
    [...request.singers, ...(request.singers.length ? [] : request.songs)].some((group) => isSameTransliteration(group.join(" "), latinArtist, true)));
  if (singerHeard) return "unknown";
  // نامِ لاتینِ بی‌ربط برای آهنگِ فارسی هم کاور نیست؛ با جای تکه‌ها می‌تواند ضبط دیگری را رد کند.
  return "unrelated";
}

/** سکوت یا مقدمهٔ اضافه در اول فایل؛ بیشتر از این یعنی فقط تکه‌ای از آن ضبط در فایل هست (ریمیکس، میکس دی‌جی) */
const HEARD_SHIFT_SEC = 10;

/**
 * نامِ متنی که کاربر نوشته، بدون «دانلود آهنگ» و «(Lyrics)»: «Billie Jean»، «Adele Hello». شناسایی‌ای که از جستجو
 * آمده نامش را از خودِ فایل گرفته است؛ آن نباید جای متن کاربر را بگیرد.
 */
export function typedSongName(rawQuery: string | null | undefined): string {
  const raw = rawQuery?.trim();
  if (!raw || /https?:\/\//i.test(raw)) return "";
  const input = classifyUserInput(raw);
  if (input.kind === "lyrics") return "";
  return input.cleanQuery || raw;
}

/** آنچه خودِ فایل یا آپلودش دربارهٔ هنرمند و آهنگ می‌گوید؛ سایت‌های فارسی عنوان پست را دارند نه تگ را */
export interface CreditedFile {
  title?: string;
  /** تگ هنرمندِ خود فایل */
  artist?: string;
  /** خواننده‌ای که آپلودکننده خودش نوشته */
  claimedArtist?: string | null;
  /** تگ‌ها و هنرمندِ انتشار را SoundCloud و کاتالوگ داده‌اند، نه نام کانالِ شخصیِ یوتیوب */
  publisher?: boolean;
  /** عنوان پستِ سایت فارسی */
  postTitle?: string;
}

/**
 * هنرمندِ فایل؛ null یعنی فایل چیزی نگفته. اول ناشر یا آپلودکننده («Adele»، «Hello Adele»)، بعد عنوانی که
 * «خواننده - آهنگ» است، بعد عنوان پست یا آپلودِ بی‌خط تیره («معین کعبه») و آخر تگ خودِ فایل؛ نام کانالِ شخصی
 * یا کانالِ یک نسخهٔ دیگر (پiano Covers، Live) مدرک نیست.
 * nameFirst: نام خواننده در متن کاربر معلوم نیست («Billie Jean»، «Hello»)؛ هنرمندِ فایل را خودِ نام فایل می‌گوید.
 */
export function creditOfFile(target: SongTarget, file: CreditedFile, nameFirst = false): { artist: string; title: string } | null {
  const named = (text: string | null | undefined): text is string => Boolean(text?.trim() && !isGenericMusicArtist(text));
  const split = (text: string) => {
    const parts = text.split(/\s+[-–—|]\s+/u).map((part) => part.trim()).filter(Boolean);
    return parts.length >= 2 && parts.every((part) => songTokens(part).length) ? [parts[0], parts.slice(1).join(" ")] : null;
  };
  const singerGroups = () => target.requests.filter((request) => request.singers.length).flatMap((request) => request.singers);
  /** خوانندهٔ خواسته‌شده درست اولِ نام آمده و بعدش نام آهنگ هست («معین کعبه»)، نه وسط یک نام دیگر */
  const singerFirst = (text: string) => {
    const tokens = songTokens(text);
    return singerGroups().some((group) => group.length < tokens.length &&
      (group.every((token, i) => sameToken(token, tokens[i], true)) || isSameTransliteration(group.join(" "), tokens.slice(0, group.length).join(" "), true)));
  };
  const headingFirst = (heading: string) => {
    const tokens = songTokens(heading);
    if (tokens.length < 2) return null;
    const known = persianArtistNames().find((name) => {
      const parts = songTokens(name);
      return parts.length < tokens.length && parts.every((part, i) => sameToken(part, tokens[i], true));
    });
    return known ?? (singerFirst(heading) ? heading : null);
  };
  const plainTitle = file.title ?? "";
  if (named(file.claimedArtist)) return { artist: file.claimedArtist!.trim(), title: plainTitle };
  // ناشر خودش آهنگ و خواننده را جدا نوشته (تگ انتشار): همین است، «Billie Jean» از Dj Ale؛ «Hello - Karaoke Hits» عنوانی با خط تیره است
  if (file.publisher) return null;
  const own = titleOfFile(target, plainTitle);
  if (own) return own;
  const titled = split(plainTitle);
  if (titled && named(titled[0])) return { artist: titled[0], title: titled[1] };
  // «Michael Jackson - Billie Jean»، «Adele - Hello»: خوانندهٔ ثبت‌شده، بدون هیچ چیز دیگری
  if (titled && artistIsKnown(titled[0]) && !target.requests.some((request) => request.songs.some((song) => song.join(" ") === songTokens(titled[1]).join(" ")))) {
    return { artist: titled[0], title: target.requests.length && !nameFirst ? (target.requests[0]?.display?.title ?? titled[1]) : titled[1] };
  }
  if (nameFirst && !file.publisher && !file.postTitle?.trim()) {
    const plain = plainNameOfFile(target, plainTitle) ?? singerFirstPlain(plainTitle.trim().split(/\s+/u));
    if (plain) return plain;
  }
  if (file.postTitle?.trim()) {
    const heading = cleanMediaTitle(file.postTitle) || file.postTitle.trim();
    const dashed = split(heading);
    if (dashed && named(dashed[0])) return { artist: dashed[0], title: dashed[1] };
    const singer = headingFirst(heading);
    if (singer) return { artist: singer, title: heading };
  } else if ((!file.artist || isGenericMusicArtist(file.artist)) && singerFirst(file.title ?? "")) {
    return { artist: (file.title ?? "").trim(), title: (file.title ?? "").trim() };
  }
  const tag = file.artist?.trim();
  if (named(tag) && !file.publisher && !songVariants(tag).size && !songVariants(file.title ?? "").size) return { artist: tag, title: file.title ?? "" };
  return null;
}

/**
 * نام خواننده‌ای که کاربر خودش کنار نام آهنگ نوشته و خط تیره ندارد: «Billie Jean Michael Jackson»، «Hello Adele».
 * نام آهنگ است و بعدش واژه‌هایی که همه با حرف بزرگ شروع شده‌اند و نام یک خوانندهٔ شناخته‌شده‌اند؛ یا اول نام
 * خوانندهٔ ثبت‌شده و بعدش نام آهنگ. وگرنه هیچ.
 */
function singerTypedWithTitle(words: string[]): string[] {
  const bare = words.map((word) => word.toLowerCase());
  if (words.length < 3 || words.some(isPersianText)) return [];
  for (let from = 1; from < words.length; from++) {
    const name = bare.slice(from).join(" ");
    if (listedSinger(name) && !listedSinger(bare.slice(0, from).join(" "))) return songTokens(name);
    if (!listedSinger(name) && listedSinger(bare[0]) && listedSinger(bare.slice(1).join(" ")) && bare[0] !== bare.slice(1).join(" ")) return songTokens(bare[0]);
  }
  return [];
}

/** یک نام خوانندهٔ ثبت‌شده (لاتین)؛ نام‌های فارسی اینجا نه، آن‌ها را عنوان پست و «خواننده - آهنگ» می‌گوید */
const listedSinger = (name: string) => name.length >= 3 && !isPersianText(name) ? resolvePersianArtistAlias(name) : null;
/** واژه‌هایی که با حرف بزرگ شروع شده‌اند: نام‌های خاص («Adele»، «Michael Jackson») */
const capitalised = (word: string) => /^\p{Lu}/u.test(word);

/** فایلی که با نام خوانندهٔ شناخته‌شده‌ای شروع می‌شود و بعدش نام آهنگ («Adele Hello») */
function singerFirstPlain(words: string[]): { artist: string; title: string } | null {
  if (words.length < 2 || words.some((word) => isPersianText(word)) || !listedSinger(words[0].toLowerCase()) || listedSinger(words.slice(1).join(" ").toLowerCase())) return null;
  return { artist: words[0], title: words.slice(1).join(" ") };
}

/**
 * نام فایلی بدون خط تیره (خواننده در متن کاربر معلوم نیست، پس هنرمندِ فایل را خودِ نامش می‌گوید): اولِ نام خودِ
 * خوانندهٔ ثبت‌شده است و بعدش نام آهنگ («Hello Adele»)، یا اولِ نام، نام آهنگِ خواسته است و آخرش نامِ حرف‌بزرگ‌دار
 * کس دیگری («Billie Jean Michael Jackson»).
 */
function plainNameOfFile(target: SongTarget, title: string): { artist: string; title: string } | null {
  const words = title.trim().split(/\s+/u);
  if (words.length < 2 || words.length > 8 || words.some((word) => isPersianText(word))) return null;
  const first = singerFirstPlain(words);
  if (first) return first;
  const [request] = target.requests;
  const song = request?.songs[0] ?? [];
  const bare = words.map((word) => word.toLowerCase());
  if (!song.length || !song.every((token, i) => sameToken(token, bare[i] ?? "", false))) return null;
  for (let from = song.length; from < words.length; from++) {
    const name = bare.slice(from).join(" ");
    if (listedSinger(name) && !listedSinger(bare.slice(0, from).join(" "))) return { artist: words.slice(from).join(" "), title: words.slice(0, from).join(" ") };
    // نامی که خودِ خواننده نیست: واژه‌هایش با حرف بزرگ شروع شده‌اند و چیزی جز نام آهنگ است
    const own = songTokens(request.singerName).join(" ");
    if (own && own !== bare.slice(from).join(" ") && own !== bare.slice(0, from).join(" ") && words.slice(from).every(capitalised) && !songVariants(name).size) {
      return { artist: words.slice(from).join(" "), title: words.slice(0, from).join(" ") };
    }
  }
  return null;
}

/**
 * آهنگِ خودِ فایل با ترتیب «آهنگ - خواننده» («Billie Jean - Michael Jackson»، «Hello - Adele»): همان کسی خواننده است
 * که نامش خوانندهٔ ثبت‌شده است و بخش دیگر نام آهنگِ خواسته است. فقط وقتی خواننده در متن کاربر معلوم نیست.
 */
function titleOfFile(target: SongTarget, title: string): { artist: string; title: string } | null {
  const swapped = /^(.+?)\s+[-–—]\s+(.+)$/u.exec(title.trim());
  const [request] = target.requests;
  if (!swapped || !request || isPersianText(title) || target.requests.some((one) => one.singers.length)) return null;
  const first = swapped[1].trim();
  const second = swapped[2].trim();
  if (!request.songs.length) return null;
  const isSong = (text: string) => {
    const tokens = songTokens(text);
    return request.songs.some((song) => song.length > 0 && song.every((token, i) => sameToken(token, tokens[i] ?? "", false)));
  };
  if (listedSinger(first.toLowerCase())) return null;
  if (listedSinger(second.toLowerCase()) && isSong(first)) return { artist: second, title: first };
  // «Hello - Adele»، «Hello - Karaoke Hits» در عنوانِ خودِ فایل (تگ MP3): همین نام، همان‌طور که هست
  return isSong(first) ? null : { artist: first, title: second };
}

/** هنرمند و آهنگِ فایل همان خواننده و آهنگِ خواسته‌شده است؟ لاتین‌نویسی نام فارسی هم حساب است. */
export function creditedAsSinger(target: SongTarget, credited: { artist: string; title: string } | null, nameFirst = false): boolean {
  if (!credited || !songTokens(credited.title).length) return false;
  const artist = credited.artist.trim();
  const title = credited.title.trim();
  const artistTokens = songTokens(artist);
  const titleTokens = songTokens(title);
  const latinArtist = !isPersianText(artist) ? artist : "";
  const latinTitle = !isPersianText(title) ? title.replace(PLAIN_RELEASE, " ") : "";
  return target.requests.some((request) => {
    if (!request.songs.length) return false;
    const singerName = request.singerName || request.songs[0].join(" ");
    const ownSinger = isSameKnownSinger(singerName, artist) || isSameKnownSinger(singerName, `${artist} ${title}`) ||
      [...request.singers, ...request.songs].some((group) => group.every((token) => artistTokens.some((actual) => sameToken(token, actual, true))) ||
        Boolean(latinArtist && isSameTransliteration(group.join(" "), latinArtist, true)));
    if (request.singers.length) {
      return ownSinger && request.songs.some((song) =>
        titleTokens.some((actual) => song.some((token) => sameToken(token, actual, true))) || Boolean(latinTitle && isSameTransliteration(song.join(" "), latinTitle)));
    }
    // خواننده‌ای در متن کاربر نیست («Hello»): هنرمندی دیگر در نام نیست و خودِ آهنگ در نام هست
    if (leadingName([request], { artist, title }, ownSinger) || (!ownSinger && startsWithTyped(request, artist))) return false;
    if (namesSong(request, title) || namesSong(request, `${artist} ${title}`)) return true;
    // هنرمندِ فایل (تگ خودِ فایل، حساب آپلودکننده) کسی دیگر است؛ اسم خودِ آهنگ هم که خوانندهٔ آن نیست
    if (nameFirst && !namesTypedByUser(request, artist, title, singerName)) return false;
    // «Hello - Adele»، «Hello Adele»: متن کاربر همین است — خودِ خوانندهٔ شناخته‌شده کنار نام آهنگ، بدون هیچ چیز دیگری
    const bare = request.typed ?? [];
    const whole = songTokens(`${artist} ${title}`);
    const shownSinger = singerName.trim().toLowerCase();
    return bare.length >= 2 && !songVariants(`${artist} ${title}`).size && isPersianText(singerName) === request.persian &&
      shownSinger.length >= 3 && bare.includes(shownSinger) && whole.join(" ") === bare.join(" ");
  });
}

/**
 * متن کاربر «Hello Adele» یا «Billie Jean Michael Jackson» است (همین حروف بزرگ و کوچک) و نام فایل هم همین: کاربر
 * خودش خواننده را کنار نام آهنگ نوشته است و چیز دیگری در نام نیست.
 */
function namesTypedByUser(request: SongRequest, artist: string, title: string, singerName: string): boolean {
  const words = request.typedWords ?? [];
  const bare = words.map((word) => word.toLowerCase());
  const name = artist.toLowerCase();
  const song = title.toLowerCase().replace(PLAIN_RELEASE, " ").replace(/\s+/gu, " ").trim();
  const own = singerName.trim().toLowerCase();
  // «Hello Adele» یا «Adele Hello»: همان حروف بزرگ و کوچک
  if (words.length < 2 || words.length > 6 || own.length < 3 || own !== name || songTokens(name).join(" ") === songTokens(song).join(" ")) return false;
  const nameWords = songTokens(name).join(" ").split(" ");
  const songWords = songTokens(song).join(" ").split(" ");
  const songFirst = words[songWords.length] === artist && songWords.every((token, i) => bare[i] === token) && bare.slice(songWords.length).join(" ") === nameWords.join(" ");
  if (bare.join(" ") === song || songFirst) return true;
  // «Adele Hello»: اول نام خواننده (با همان حروف)، بعد نام آهنگ
  return words[0] === artist && nameWords.every((token, i) => bare[i] === token) && bare.slice(nameWords.length).join(" ") === songWords.join(" ");
}

/** «Hello Adele»، «Billie Jean - Dj Ale»، «معین کعبه»: نام هنرمند با همان متن کاربر شروع می‌شود و هنرمندِ دیگری در آن هست */
function startsWithTyped(request: SongRequest, artist: string): boolean {
  const typed = request.typed ?? [];
  if (!typed.length) return false;
  const bare = songTokens(artist).filter((token) => !BARE_NAME_NOISE.has(token));
  const whole = songTokens(artist);
  const starts = (tokens: string[]) => tokens.length > typed.length && typed.every((token, i) => sameToken(token, tokens[i] ?? "", request.persian));
  if (!starts(bare) && !starts(whole)) return false;
  return typed.length === 1 || !songVariants([...bare.slice(typed.length), ...whole.slice(typed.length)].join(" ")).size;
}

/**
 * آهنگِ همنام («Hello» و «Billie Jean»): خواننده‌ای معلوم نیست و شزم هر سه تکه را اجرای کس دیگری نامیده. خودِ
 * فایل نام خواننده را می‌گوید، پس همان هم پذیرفته است. ریمیکسِ خودِ خواننده را هم می‌گوید که در شزم زیر نام‌های
 * مختلفی با عنوان همین آهنگ هست («Diamonds»)، برای همین فقط در این حالت.
 */
export function heardAllCoversOfSong(target: SongTarget, heard: HeardClip[], credited?: CreditedFile | null): boolean {
  if (!allClipsCoverOfSong(target.requests, heard) && !everyClipOtherSinger(target.requests, heard)) return false;
  if (!credited) return false;
  const credit = creditOfFile(target, credited, true);
  // اگر خودِ فایل همان هنرمندی را گفته که شزم کاورش نامیده، این مدرکِ رد است؛ حتی وقتی تگ ناشر دارد.
  const parts = (text?: string | null) => (text ?? "").split(/\s+[-–—|]\s+/u).map((part) => songTokens(part).join(" ")).filter(Boolean);
  const fileNames = [credited.claimedArtist, credited.artist, credited.title, credited.postTitle].flatMap(parts);
  const heardNames = heard.map((clip) => songTokens(clip.artist).join(" ")).filter(Boolean);
  if (fileNames.some((name) => heardNames.includes(name))) return true;
  return Boolean(credit) && !creditedAsSinger(target, credit, true);
}

/**
 * فایل فقط وقتی رد می‌شود که خودِ ضبطِ دیگری باشد: چند تکه همان نام را بگیرند و جای هرکدام در آن ضبط
 * همان جای فایل باشد (یا هر سه به یک اندازه جابه‌جا). برای کاورِ همین آهنگ دو تکه بس است. برای نام‌های دیگر هر سه تکه لازم است، چون
 * ریمیکسِ خودِ خواننده صدای مشترک دارد («Diamonds») و در شزم انتشارهای قلابی با نام بی‌ربط روی ضبط اصلی
 * هست («Take Me To Church» → «Rangdari Pe Raj»).
 */
export interface HeardJudgement {
  verdict: HeardVerdict;
  heard?: HeardClip;
  /** همان تکه‌هایی که داوری شدند */
  clips?: HeardClip[];
  /** رد شدن فقط به این دلیل که هر سه تکه کاورِ همین آهنگ‌اند، نه یک ضبطِ معلوم با نام ثابت */
  coversOnly?: boolean;
}

export function judgeHeard(target: SongTarget, clips: HeardClip[]): HeardJudgement {
  // کاور یا کنسرت را خودِ کاربر خواسته؛ شزم معمولاً نام نسخهٔ اصلی را می‌گوید
  if (target.requests[0]?.variants.size) return { verdict: "unknown", clips };
  const judged = clips.map((clip) => ({ clip, kind: judgeHeardName(target, clip) }));
  // بدون خوانندهٔ معلوم، یک تکهٔ «same» به‌تنهایی کافی نیست: سه تکهٔ هم‌نام با دست‌کم یک کاورِ صریح، فایل را رد می‌کند
  if (allClipsCoverOfSong(target.requests, clips)) return { verdict: "unknown", heard: judged[0].clip, coversOnly: true, clips };
  const same = judged.find(({ kind }) => kind === "same");
  // خواننده در متن کاربر نیست («Billie Jean») و هر سه تکه اجرای کس دیگری از همین آهنگ است: فایل همان آهنگ است؛
  // خودِ فایل باید بگوید هنرمندش کیست (heardAllCoversOfSong)
  if (same) return { verdict: "same", heard: same.clip, clips };
  // خواننده در متن کاربر نیست («Billie Jean») و هر سه تکه اجرای کس دیگری از همین آهنگ است: کدام خواننده است را
  // نه شزم گفت و نه کاربر؛ خودِ فایل باید بگوید هنرمندش کیست (heardAllCoversOfSong). اگر شزم برای خودِ این
  // درخواست یک نامِ خوانندهٔ شناخته‌شده گفته باشد، همان خواننده است: آهنگِ خودش
  if (everyClipOtherSinger(target.requests, clips)) {
    const named = plainSingerNamed(target.requests, clips);
    return named ? { verdict: "same", heard: { ...judged[0].clip, artist: named }, clips } : { verdict: "unknown", heard: judged[0].clip, coversOnly: true, clips };
  }
  const name = (clip: HeardClip) => songTokens(`${clip.artist} ${clip.title}`).join(" ");
  const covers = judged.length >= 3 && judged.every(({ kind }) => kind === "cover");
  // تکه‌ای بریده از یک کاور («Lose Yourself» از GranDimez): هر سه تکه همان نام و همه با یک جابه‌جایی
  const cutCover = () => {
    const shifts = judged.map(({ clip }) => (clip.offsetSec ?? NaN) - clip.atSec);
    return covers && judged.every(({ clip }) => name(clip) === name(judged[0].clip)) &&
      Math.max(...shifts) - Math.min(...shifts) <= HEARD_SHIFT_SEC ? judged[0] : undefined;
  };
  const others = judged.filter(({ clip, kind }) =>
    kind !== "unknown" && clip.offsetSec !== null && Math.abs(clip.offsetSec - clip.atSec) <= HEARD_SHIFT_SEC);
  const wrong = others.find(({ clip, kind }) =>
    others.filter((other) => name(other.clip) === name(clip)).length >= (kind === "cover" ? 2 : 3)) ?? cutCover();
  if (wrong) return { verdict: "other", heard: wrong.clip, clips };
  // چند اجرای متفاوت از یک آهنگ، اگر جای تکه‌ها با هم نخوانند، فایلِ مرکبی از کاورهاست.
  // اما یک کاور با جابه‌جاییِ نامنظم (ریمیکس) یا بدون جای تکه‌ها هنوز «نامعلوم» می‌ماند.
  const coverNames = new Set(judged.map(({ clip }) => name(clip)));
  const coverShifts = judged.map(({ clip }) => clip.offsetSec === null ? null : clip.offsetSec - clip.atSec);
  const coverAligned = coverShifts.every((shift) => shift !== null) &&
    Math.max(...coverShifts) - Math.min(...coverShifts) <= HEARD_SHIFT_SEC;
  if (covers && coverNames.size > 1 && !coverAligned && target.requests.some((request) => request.singers.length)) {
    return { verdict: "other", heard: judged[0].clip, coversOnly: true };
  }
  return covers ? { verdict: "unknown", heard: judged[0].clip, coversOnly: true, clips } : { verdict: "unknown", clips };
}

/** سه تکه، هر سه کاورِ همین آهنگ، ولی نام خواننده در متن کاربر معلوم نیست: هنرمندِ فایل باید سنجیده شود. */
export const heardAllCoversWithoutSinger = (judgement: HeardJudgement): boolean => Boolean(judgement.coversOnly && judgement.verdict === "unknown");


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

/**
 * خواننده‌ای در متن کاربر نیست («Hello») و هنرمندی که فایل نام می‌کند خوانندهٔ شناخته‌شده‌ای نیست و همان متن
 * کاربر نیست: فایل آهنگِ همنامِ کس دیگری است (کاور). نامِ فرستاده‌شده نباید با نام خوانندهٔ آن فایل برود.
 */
export function artistGuessedFromFile(target: SongTarget, shownArtist: string): boolean {
  const named = shownArtist.trim();
  if (!songTokens(named).length || isKnownArtist(target.requests, named)) return false;
  return target.requests.length > 0 && target.requests.every((request) => !request.singers.length && !request.persian) &&
    !target.requests.some((request) => songTokens(named).join(" ") === (request.typed ?? []).join(" "));
}

/** نامی که از خودِ فایل آمده و خوانندهٔ شناخته‌شده‌ای نیست («someuser»، «Justrumental») */
export const artistIsUnknown = (target: SongTarget, name: string): boolean => songTokens(name).length > 0 && !isKnownArtist(target.requests, name);

/** خوانندهٔ شناخته‌شده‌ای که کاربر ننوشته: خودِ فایل یا شزم نامش را گفته */
/** خواننده‌ای که کاربر ننوشته و خودِ فایل نامش را گفته (بیلی آیلیش، ادل، مایکل جکسون): با همین نام فرستاده می‌شود */
export const artistIsKnown = (name: string): boolean => Boolean(resolvePersianArtistAlias(name) || knownSingerIn(songTokens(name)).length);

/**
 * خواننده در متن کاربر نیست («Hello») و شناخته هم نشد: تنها فایلی که شزم آهنگِ همین خواننده‌ای نامید (یک نام، یک
 * خوانندهٔ شناخته‌شده، جای تکه‌ها همان) همان آهنگ است، اگر خودِ فایل هم هنرمندش را همان خواننده بگوید. وگرنه: none.
 */
/** خواننده در متن کاربر نیست و شزم خودش یک خوانندهٔ شناخته‌شده را نامیده: هر تکه همین آهنگ، همه با نام او، جای تکه‌ها همان */
function plainSingerNamed(requests: SongRequest[], clips: HeardClip[]): string | null {
  const [first] = requests;
  const name = clips[0]?.artist.trim() ?? "";
  if (!first || !artistIsKnown(name) || requests.some((request) => request.singers.length) || clips.length < 2) return null;
  if (clips.some((clip) => clip.fromArtwork || clip.offsetSec === null || !isOwnSinger(requests, clip.artist) || !namesSong(first, clip.title))) return null;
  return name;
}

export function singerNamedByShazam(target: SongTarget, judgement: HeardJudgement, file: CreditedFile): string | "none" | null {
  if (!heardAllCoversWithoutSinger(judgement) || !judgement.heard) return "none";
  const name = plainSingerNamed(target.requests, judgement.clips ?? []);
  if (!name) return "none";
  const credit = creditOfFile(target, file, true);
  // هنرمندی که خودِ فایل می‌گوید باید همان خواننده باشد (لاتین‌نویسی نام فارسی هم): «someuser» یا نامی دیگر نه
  const says = [file.claimedArtist, file.publisher ? null : file.artist, credit?.artist, credit ? `${credit.artist} ${credit.title}` : null];
  return says.some((said) => said && isSameKnownSinger(name, said.trim())) ? name : "none";
}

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
