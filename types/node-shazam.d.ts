declare module "node-shazam" {
  export interface ShazamMatch {
    id: string;
    offset: number;
    timeskew: number;
    frequencyskew: number;
  }

  export interface ShazamSection {
    type: string;
    tabname?: string;
    metadata?: { title: string; text: string }[];
    text?: string[];
    url?: string;
    youtubeurl?: string;
  }

  export interface ShazamImages {
    background?: string;
    coverart?: string;
    coverarthq?: string;
    joecolor?: string;
  }

  export interface ShazamTrack {
    layout?: string;
    type?: string;
    key?: string;
    title: string;
    subtitle: string;
    images?: ShazamImages;
    sections?: ShazamSection[];
    url?: string;
    isrc?: string;
  }

  export interface ShazamRoot {
    matches: ShazamMatch[];
    timestamp?: number;
    timezone?: string;
    track: ShazamTrack;
    tagid?: string;
  }

  export class Shazam {
    constructor(timeZone?: string);
    recognise(path: string, language?: string, minimal?: boolean): Promise<ShazamRoot | null>;
    recognizeSong(
      samples: number[],
      language?: string,
      callback?: (state: "generating" | "transmitting") => void
    ): Promise<ShazamRoot | null>;
    search_music(
      language: string,
      endpoint_country: string,
      query: string,
      limit: string,
      offset: string
    ): Promise<unknown>;
  }

  export function s16LEToSamplesArray(rawSamples: Uint8Array): number[];
}
