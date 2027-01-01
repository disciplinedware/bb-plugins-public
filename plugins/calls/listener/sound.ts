// Reads the sound of a microphone or a shared tab as chunks for the speech model.
// It reads the track itself and uses no AudioContext: after 30 seconds without audible output Chrome runs a context on a
// timer, and more than half of the sound was lost from then on (measured on macOS).

/** Not yet in TypeScript's own browser types. */
interface TrackProcessor { readable: ReadableStream<AudioData> }
type TrackProcessorClass = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => TrackProcessor;
const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorClass }).MediaStreamTrackProcessor;

/** Pieces of about 10 ms that wait while the page is busy: about 10 seconds. */
const MOST_WAITING = 1000;
const CHUNK_SECONDS = 0.1;

export const canReadSound = (): boolean => Processor !== undefined;

/** Gives chunks of 0.1 s at `rate` until the track ends. */
export async function readSound(track: MediaStreamTrack, rate: number, out: (chunk: Float32Array) => void): Promise<void> {
  if (Processor === undefined) throw new Error("this browser cannot read the microphone; open BB in Chrome");
  const reader = new Processor({ track, maxBufferSize: MOST_WAITING }).readable.getReader();
  let resampler: Resampler | null = null;
  let chunk = new Float32Array(Math.round(rate * CHUNK_SECONDS));
  let filled = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const { sampleRate } = value;
    const samples = oneChannel(value);
    value.close();
    if (resampler === null || resampler.from !== sampleRate) resampler = new Resampler(sampleRate, rate);
    for (const x of resampler.feed(samples)) {
      chunk[filled++] = x;
      if (filled < chunk.length) continue;
      out(chunk);
      chunk = new Float32Array(chunk.length);
      filled = 0;
    }
  }
}

function oneChannel(data: AudioData): Float32Array {
  const sum = new Float32Array(data.numberOfFrames);
  const channel = new Float32Array(data.numberOfFrames);
  for (let planeIndex = 0; planeIndex < data.numberOfChannels; planeIndex++) {
    data.copyTo(channel, { planeIndex, format: "f32-planar" });
    for (let i = 0; i < sum.length; i++) sum[i] += channel[i] / data.numberOfChannels;
  }
  return sum;
}

/** Zero crossings of the filter on each side; more keep more of the high tones. */
const CROSSINGS = 16;
const PHASES = 160;

/** Changes the sample rate of a stream with a windowed sinc filter; tones the new rate cannot hold are removed. */
export class Resampler {
  private readonly step: number;
  private readonly half: number;
  private readonly filters: Float32Array[];
  private held: Float32Array;
  /** Place of the next output sample, in input samples from the start of `held`. */
  private at: number;

  constructor(readonly from: number, to: number) {
    this.step = from / to;
    const cutoff = Math.min(1, to / from);
    this.half = Math.ceil(CROSSINGS / cutoff);
    this.filters = Array.from({ length: PHASES + 1 }, (_, phase) => {
      const filter = Float32Array.from({ length: 2 * this.half }, (_, i) => {
        const x = i - this.half + 1 - phase / PHASES;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
        return sinc * (0.5 + 0.5 * Math.cos((Math.PI * Math.min(this.half, Math.abs(x))) / this.half));
      });
      const sum = filter.reduce((n, x) => n + x, 0);
      return filter.map((x) => x / sum);
    });
    this.held = new Float32Array(this.half);
    this.at = this.half;
  }

  feed(samples: Float32Array): Float32Array {
    const input = new Float32Array(this.held.length + samples.length);
    input.set(this.held);
    input.set(samples, this.held.length);
    const output: number[] = [];
    for (; Math.floor(this.at) + this.half < input.length; this.at += this.step) {
      const whole = Math.floor(this.at);
      const filter = this.filters[Math.round((this.at - whole) * PHASES)];
      const first = whole - this.half + 1;
      let sum = 0;
      for (let i = 0; i < filter.length; i++) sum += filter[i] * input[first + i];
      output.push(sum);
    }
    const used = Math.max(0, Math.floor(this.at) - this.half);
    this.held = input.slice(used);
    this.at -= used;
    return Float32Array.from(output);
  }
}
