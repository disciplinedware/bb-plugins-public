// Cuts one sound stream into phrases by loudness: a phrase starts above the threshold and ends after a pause.
// Portable: no BB and no browser API in it.

export interface PhraserParams {
  sampleRate: number;
  /** Loudness that counts as speech: root mean square of samples between -1 and 1. */
  minLoudness: number;
  pauseMs: number;
  maxPhraseSeconds: number;
  minPhraseSeconds: number;
}

export interface Phrase {
  /** Seconds since 1970. The sound goes on for a pause after the end. */
  start: number;
  /** The end of the last word. */
  end: number;
  samples: Float32Array;
}

/** Sound kept from before the first loud chunk, so the first consonant of a phrase is not cut off. */
const LEAD_CHUNKS = 3;
/** Speech is this many times louder than the background noise. */
const NOISE_FACTOR = 3;
/** The length of the quiet place where a phrase that is too long is cut. */
const GAP_SECONDS = 0.1;

export class Phraser {
  private chunks: Float32Array[] = [];
  private lead: Float32Array[] = [];
  private start: number | null = null;
  // Places in the phrase, in samples: a busy page gets much sound at one moment, so the clock cannot tell lengths.
  private length = 0;
  private firstVoice = 0;
  private lastVoice = 0;
  private noise: number;

  constructor(
    private readonly params: PhraserParams,
    private readonly out: (phrase: Phrase) => void,
  ) {
    this.noise = params.minLoudness / NOISE_FACTOR;
  }

  /** `samples` ended at `end`, in seconds since 1970. */
  feed(samples: Float32Array, end: number): void {
    if (samples.length === 0) return;
    let sum = 0;
    for (const x of samples) sum += x * x;
    const loudness = Math.sqrt(sum / samples.length);
    const voiced = loudness > Math.max(this.params.minLoudness, this.noise * NOISE_FACTOR);
    if (this.start === null) {
      if (!voiced) {
        this.noise = 0.95 * this.noise + 0.05 * loudness;
        this.lead = [...this.lead, samples].slice(-LEAD_CHUNKS);
        return;
      }
      this.chunks = this.lead;
      this.lead = [];
      this.length = this.firstVoice = this.chunks.reduce((n, chunk) => n + chunk.length, 0);
      this.start = end - (this.length + samples.length) / this.params.sampleRate;
    }
    this.chunks.push(samples);
    this.length += samples.length;
    if (voiced) this.lastVoice = this.length;
    if (this.seconds(this.length - this.lastVoice) >= this.params.pauseMs / 1000) this.flush();
    else if (this.seconds(this.length) >= this.params.maxPhraseSeconds) this.cut();
  }

  /** Ends a phrase that is too long at its quietest moment, most often between two words; the rest begins the next one. */
  private cut(): void {
    const whole = join(this.chunks);
    const at = quietest(whole, Math.floor(whole.length / 2), Math.floor(GAP_SECONDS * this.params.sampleRate));
    const [start, lastVoice] = [this.start! + this.seconds(at), this.lastVoice - at];
    this.chunks = [whole.slice(0, at)];
    this.lastVoice = Math.min(this.lastVoice, at);
    this.flush();
    this.chunks = [whole.slice(at)];
    this.start = start;
    this.length = whole.length - at;
    this.lastVoice = Math.max(0, lastVoice);
    // The last word of a long phrase stays, however short it is.
    this.firstVoice = lastVoice > 0 ? -Math.ceil(this.params.minPhraseSeconds * this.params.sampleRate) : 0;
  }

  private seconds = (samples: number) => samples / this.params.sampleRate;
  private isPhrase = () => this.seconds(this.lastVoice - this.firstVoice) >= this.params.minPhraseSeconds;

  /** The phrase that is being said now, with its sound so far. */
  current(): { start: number; seconds: number; samples: () => Float32Array } | null {
    if (this.start === null || !this.isPhrase()) return null;
    return { start: this.start, seconds: this.seconds(this.length), samples: () => join(this.chunks) };
  }

  /** Ends the phrase now; a phrase shorter than the shortest one kept is dropped. */
  flush(): void {
    if (this.start !== null && this.isPhrase()) {
      this.out({ start: this.start, end: this.start + this.seconds(this.lastVoice), samples: join(this.chunks) });
    }
    this.chunks = [];
    this.start = null;
  }
}

/** The middle of the quietest gap of that many samples, not before `from`. */
function quietest(samples: Float32Array, from: number, gap: number): number {
  let [at, least, energy] = [samples.length, Infinity, 0];
  for (let i = from; i < samples.length; i++) {
    energy += samples[i]! ** 2;
    if (i - from < gap - 1) continue;
    if (energy < least) [at, least] = [i + 1 - Math.floor(gap / 2), energy];
    energy -= samples[i + 1 - gap]! ** 2;
  }
  return at;
}

export function join(chunks: Float32Array[]): Float32Array {
  const whole = new Float32Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return whole;
}
