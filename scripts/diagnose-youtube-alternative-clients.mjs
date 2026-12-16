/** Opt-in network diagnostic: report only metadata/counts, never media URLs or raw errors. */
import { Innertube, Log } from 'youtubei.js';

Log.setLevel(Log.Level.NONE);
const ids = ['pbMwTqkKSps', '-5ZXrO_lYSA'];
const clients = ['TV_EMBEDDED', 'TV_SIMPLY', 'IOS', 'ANDROID_VR'];
const report = value => console.log(`::notice::${JSON.stringify(value)}`);
let yt;
try {
  yt = await Innertube.create({ generate_session_locally: true, retrieve_player: false });
} catch (error) {
  report({ stage: 'init', error: error?.name ?? 'Error' });
  process.exit(1);
}
for (const id of ids) {
  for (const client of clients) {
    try {
      const info = await Promise.race([
        yt.getBasicInfo(id, { client }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
      ]);
      const formats = [...(info.streaming_data?.formats ?? []), ...(info.streaming_data?.adaptive_formats ?? [])];
      const videos = formats.filter(f => f.has_video && f.height <= 480 && /video\/mp4.*avc/i.test(f.mime_type ?? ''));
      const audios = formats.filter(f => f.has_audio && /audio\/mp4.*mp4a/i.test(f.mime_type ?? ''));
      const probes = [];
      for (const f of [videos[0], audios[0]]) {
        if (!f?.url) continue;
        try {
          const url = new URL(f.url);
          if (url.protocol !== 'https:' || !(url.hostname.endsWith('.googlevideo.com'))) continue;
          url.searchParams.set('range', '1048576-1049599');
          const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
          probes.push({ status: response.status });
          await response.body?.cancel();
        } catch (e) { probes.push({ error: e?.name ?? 'Error' }); }
      }
      report({ id, client, status: info.playability_status?.status ?? null, exactId: info.basic_info?.id === id, videos: videos.length, audios: audios.length, directVideo: videos.some(f => Boolean(f.url)), directAudio: audios.some(f => Boolean(f.url)), probes });
    } catch (error) {
      report({ id, client, error: error?.name ?? 'Error' });
    }
  }
}
