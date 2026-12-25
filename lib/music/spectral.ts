/**
 * تشخیص «لاسلسِ تقلبی» (lossy → FLAC) از روی طیف فرکانسی.
 *
 * چرا «انرژی بالای ۱۶kHz» به‌تنهایی کافی نیست؟
 *   Opus 128 یوتیوب تا ۲۰kHz و MP3 192 تا حدود ۱۸٫۶kHz محتوا دارند؛ پس هر دو از شرط
 *   «بالای ۱۶kHz انرژی هست» عبور می‌کنند. چیزی که انکودر lossy را لو می‌دهد «لبهٔ
 *   عمودی» است: طیف تا یک فرکانس ادامه دارد و ناگهان به کف سکوت سقوط می‌کند.
 *   ضبط واقعی با شیب ملایم افت می‌کند، نه با دیوار.
 *
 * چرا دو روش تجمیع؟
 *   میانگین سادهٔ طیف روی آهنگ‌های بلند (clipping) فریب می‌خورد: چند پنجرهٔ clip‌شده
 *   نویز پهن‌باند می‌سازند و لبه را پر می‌کنند. «میانه» و «پنجره‌های پرانرژیِ بدون
 *   clip» هرکدام جداگانه قضاوت می‌کنند و رأی منفی هرکدام کافی است.
 *
 * کالیبراسیون (۳۶ قطعهٔ واقعی × ۷ نسخهٔ lossy؛ آستانه‌ها روی نیمی تنظیم و روی نیم
 * دیگر سنجیده شد): روی نیمهٔ آزمون ۰ از ۱۰۸ نسخهٔ MP3 128..320 / AAC 128 / Opus 128
 * رد شد، ۱ از ۱۸ نسخهٔ AAC 256 رد شد، و ۱۷ از ۱۸ اصل «clean» و یکی inconclusive بود.
 *
 * محدودیت‌های شناخته‌شده:
 *   - AAC پرنرخ گاهی لبه ندارد؛ این لایه مکمل «منشأ معتبر» است و جای آن را نمی‌گیرد.
 *   - قطعهٔ خیلی آرام/تیره بالای ۱۶kHz چیزی برای قضاوت ندارد → `inconclusive`.
 *     مصرف‌کنندهٔ fail-closed باید `inconclusive` را مثل رد در نظر بگیرد.
 */

export type SpectralVerdict = "clean" | "lossy" | "inconclusive";

export interface SpectralReport {
  verdict: SpectralVerdict;
  /** فرکانس لبه (Hz) اگر verdict = lossy؛ وگرنه null */
  cutoffHz: number | null;
  /** بزرگ‌ترین سقوط ناگهانی نسبت به شیب محلی (dB) */
  dropDb: number;
  /** چگالی میانگین انرژی ۱۶ تا ۱۹kHz (dBFS در هر bin) */
  highBandDb: number;
  /** تعداد پنجره‌های غیرساکتی که در میانگین شرکت کرده‌اند */
  frames: number;
}

const FFT_SIZE = 4096;
/** پنجره‌ها یکنواخت در کل قطعه پخش می‌شوند تا هزینهٔ CPU مستقل از طول آهنگ بماند. */
const MAX_FRAMES = 600;
const MIN_FRAMES = 40;
/** پنجرهٔ ساکت‌تر از −۶۰dBFS نتیجه را فقط با نویز کف آلوده می‌کند. */
const SILENCE_POWER = 1e-6;
/** حداقل پنجرهٔ بدون clip برای اینکه clip‌دارها کنار گذاشته شوند. */
const MIN_UNCLIPPED_FRAMES = 30;

/** سقوط ناگهانی از این بیشتر = لبهٔ انکودر lossy */
export const LOSSY_EDGE_DROP_DB = 10;
/** زیر این چگالی، تفاوت اصل و تقلبی در نویز کوانتیزاسیون ۱۶بیتی گم می‌شود. */
export const MIN_HIGH_BAND_DB = -115;

/** طیف در باندهای ۱۰۰هرتزی از ۱۲ تا ۲۲kHz نگه داشته می‌شود. */
const BAND_START_HZ = 12_000;
const BAND_WIDTH_HZ = 100;
const BAND_COUNT = 100;
const EDGE_SCAN_FROM_HZ = 13_500;
const EDGE_SCAN_TO_HZ = 20_600;

/** FFT درجای radix-2؛ جدول‌های چرخش یک‌بار ساخته می‌شوند. */
const { cosTable, sinTable, bitReverse, hann } = (() => {
  const cos = new Float64Array(FFT_SIZE / 2);
  const sin = new Float64Array(FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE / 2; i++) {
    cos[i] = Math.cos((-2 * Math.PI * i) / FFT_SIZE);
    sin[i] = Math.sin((-2 * Math.PI * i) / FFT_SIZE);
  }
  const bits = Math.log2(FFT_SIZE);
  const reverse = new Uint16Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    reverse[i] = r;
  }
  const window = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
  return { cosTable: cos, sinTable: sin, bitReverse: reverse, hann: window };
})();

function fftInPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = bitReverse[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const stride = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cosTable[k * stride];
        const wi = sinTable[k * stride];
        const u = start + k;
        const v = u + half;
        const xr = re[v] * wr - im[v] * wi;
        const xi = re[v] * wi + im[v] * wr;
        re[v] = re[u] - xr; im[v] = im[u] - xi;
        re[u] += xr; im[u] += xi;
      }
    }
  }
}

interface FrameBands {
  bands: Float64Array;
  clipped: number;
}

/** @param pcm نمونه‌های استریوی درهم‌تنیدهٔ s16 */
function collectFrames(pcm: Int16Array, sampleRate: number): FrameBands[] {
  const binHz = sampleRate / FFT_SIZE;
  const available = Math.floor(pcm.length / 2 / FFT_SIZE);
  const step = Math.max(1, available / MAX_FRAMES);
  const scale = 16 / (FFT_SIZE * FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const frames: FrameBands[] = [];
  for (let position = 0; position < available; position += step) {
    const offset = Math.floor(position) * FFT_SIZE;
    let energy = 0;
    let clipped = 0;
    im.fill(0);
    for (let i = 0; i < FFT_SIZE; i++) {
      const left = pcm[2 * (offset + i)];
      const right = pcm[2 * (offset + i) + 1];
      if (Math.abs(left) >= 32_766 || Math.abs(right) >= 32_766) clipped++;
      const sample = (left + right) / 65_536;
      energy += sample * sample;
      re[i] = sample * hann[i];
    }
    if (energy / FFT_SIZE < SILENCE_POWER) continue;
    fftInPlace(re, im);
    const bands = new Float64Array(BAND_COUNT);
    for (let band = 0; band < BAND_COUNT; band++) {
      const from = Math.round((BAND_START_HZ + BAND_WIDTH_HZ * band) / binHz);
      const to = Math.max(from + 1, Math.round((BAND_START_HZ + BAND_WIDTH_HZ * (band + 1)) / binHz));
      let power = 0;
      for (let k = from; k < to; k++) power += re[k] * re[k] + im[k] * im[k];
      bands[band] = (power / (to - from)) * scale;
    }
    frames.push({ bands, clipped });
  }
  return frames;
}

/** میانهٔ هر باند در طول زمان؛ به چند پنجرهٔ استثنایی (clip، ضربه) بی‌تفاوت است. */
function medianSpectrum(frames: FrameBands[]): Float64Array {
  const out = new Float64Array(BAND_COUNT);
  const column = new Float64Array(frames.length);
  for (let band = 0; band < BAND_COUNT; band++) {
    for (let i = 0; i < frames.length; i++) column[i] = frames[i].bands[band];
    column.sort();
    out[band] = column[frames.length >> 1];
  }
  return out;
}

/** میانگین لگاریتمیِ ربعِ پرانرژیِ پنجره‌های بدون clip؛ جایی که لبه واضح‌تر دیده می‌شود. */
function loudUnclippedSpectrum(frames: FrameBands[]): Float64Array {
  let pool = frames.filter((frame) => frame.clipped === 0);
  if (pool.length < MIN_UNCLIPPED_FRAMES) {
    pool = [...frames].sort((a, b) => a.clipped - b.clipped).slice(0, 2 * MIN_UNCLIPPED_FRAMES);
  }
  // باندهای ۲۰..۳۹ = ۱۴ تا ۱۶kHz: زیر لبهٔ همهٔ انکودرهای رایج
  const drive = (frame: FrameBands): number => {
    let sum = 0;
    for (let band = 20; band < 40; band++) sum += frame.bands[band];
    return sum;
  };
  const loudest = [...pool]
    .sort((a, b) => drive(b) - drive(a))
    .slice(0, Math.max(20, Math.floor(pool.length * 0.25)));
  const out = new Float64Array(BAND_COUNT);
  for (const frame of loudest) {
    for (let band = 0; band < BAND_COUNT; band++) out[band] += Math.log(frame.bands[band] + 1e-20);
  }
  return out.map((sum) => Math.exp(sum / loudest.length));
}

function findEdge(spectrum: Float64Array): { dropDb: number; edgeHz: number; highBandDb: number } {
  const levelDb = (fromHz: number, toHz: number): number => {
    const from = Math.max(0, Math.round((fromHz - BAND_START_HZ) / BAND_WIDTH_HZ));
    const to = Math.min(BAND_COUNT, Math.round((toHz - BAND_START_HZ) / BAND_WIDTH_HZ));
    let sum = 0;
    for (let band = from; band < to; band++) sum += spectrum[band];
    return 10 * Math.log10(sum / (to - from) + 1e-20);
  };
  let dropDb = 0;
  let edgeHz = 0;
  for (let hz = EDGE_SCAN_FROM_HZ; hz <= EDGE_SCAN_TO_HZ; hz += BAND_WIDTH_HZ) {
    const before = levelDb(hz - 600, hz - 100);
    const after = levelDb(hz + 300, hz + 800);
    // شیب طبیعی همان ناحیه کم می‌شود تا قطعهٔ تیره (ولی اصل) به‌اشتباه «لبه» حساب نشود.
    const naturalSlope = Math.max(0, levelDb(hz - 1_500, hz - 1_000) - before);
    const drop = before - after - naturalSlope;
    if (drop > dropDb) {
      dropDb = drop;
      edgeHz = hz;
    }
  }
  return { dropDb, edgeHz, highBandDb: levelDb(16_000, 19_000) };
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * @param pcm نمونه‌های استریوی درهم‌تنیدهٔ s16 در نرخ نمونهٔ اصلی فایل (بدون resample؛
 *            فیلتر resampler خودش لبهٔ مصنوعی می‌سازد)
 */
export function analyzeSpectrum(pcm: Int16Array, sampleRate: number): SpectralReport {
  const frames = sampleRate >= 44_100 ? collectFrames(pcm, sampleRate) : [];
  if (frames.length < MIN_FRAMES) {
    return { verdict: "inconclusive", cutoffHz: null, dropDb: 0, highBandDb: -200, frames: frames.length };
  }
  const median = findEdge(medianSpectrum(frames));
  const loud = findEdge(loudUnclippedSpectrum(frames));
  const sharpest = loud.dropDb > median.dropDb ? loud : median;
  const report = {
    dropDb: round1(sharpest.dropDb),
    highBandDb: round1(median.highBandDb),
    frames: frames.length,
  };
  if (sharpest.dropDb >= LOSSY_EDGE_DROP_DB) {
    return { verdict: "lossy", cutoffHz: sharpest.edgeHz, ...report };
  }
  if (median.highBandDb < MIN_HIGH_BAND_DB) return { verdict: "inconclusive", cutoffHz: null, ...report };
  return { verdict: "clean", cutoffHz: null, ...report };
}
