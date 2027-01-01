// Speech to text with NVIDIA Parakeet TDT: sound -> features -> encoder -> words, one greedy pass.
// The work grows with the length of the phrase, so a short phrase is ready at once (Whisper always computes 30 s).
import type * as Ort from "onnxruntime-common";

type Runtime = Pick<typeof Ort, "Tensor">;
export interface ParakeetSessions {
  features: Ort.InferenceSession;
  encoder: Ort.InferenceSession;
  decoder: Ort.InferenceSession;
}

/** Most tokens at one moment of sound; more means the decoder is stuck. */
const TOKENS_PER_STEP = 10;
const LAYERS = 2;
const STATE = 640;

export class Parakeet {
  private readonly ort: Runtime;
  private readonly sessions: ParakeetSessions;
  private readonly vocabulary: string[];
  private readonly blank: number;

  /** `vocabulary` is the model's vocab.txt: "token number" on each line, the blank last. */
  constructor(ort: Runtime, sessions: ParakeetSessions, vocabulary: string[]) {
    this.ort = ort;
    this.sessions = sessions;
    this.vocabulary = vocabulary;
    this.blank = vocabulary.length - 1;
  }

  static vocabulary(file: string): string[] {
    return file.split("\n").filter((line) => line !== "").map((line) => line.slice(0, line.lastIndexOf(" ")));
  }

  async recognize(samples: Float32Array): Promise<string> {
    const { ort, sessions } = this;
    const length = (n: number) => new ort.Tensor("int64", BigInt64Array.of(BigInt(n)), [1]);
    const heard = await sessions.features.run({ waveforms: new ort.Tensor("float32", samples, [1, samples.length]), waveforms_lens: length(samples.length) });
    const encoded = await sessions.encoder.run({
      audio_signal: heard.features,
      length: heard.features_lens,
    });
    const [, width, steps] = encoded.outputs.dims;
    const sound = (await encoded.outputs.getData()) as Float32Array;
    encoded.outputs.dispose();
    const end = Math.min(steps, Number((await encoded.encoded_lengths.getData())[0]));

    const tokens: number[] = [];
    let state1: Float32Array = new Float32Array(LAYERS * STATE);
    let state2: Float32Array = new Float32Array(LAYERS * STATE);
    let atThisStep = 0;
    for (let step = 0; step < end; ) {
      const moment = new Float32Array(width);
      for (let i = 0; i < width; i++) moment[i] = sound[i * steps + step];
      const out = await sessions.decoder.run({
        encoder_outputs: new ort.Tensor("float32", moment, [1, width, 1]),
        targets: new ort.Tensor("int32", Int32Array.of(tokens.at(-1) ?? this.blank), [1, 1]),
        target_length: new ort.Tensor("int32", Int32Array.of(1), [1]),
        input_states_1: new ort.Tensor("float32", state1, [LAYERS, 1, STATE]),
        input_states_2: new ort.Tensor("float32", state2, [LAYERS, 1, STATE]),
      });
      const scores = out.outputs.data as Float32Array;
      const token = best(scores, 0, this.vocabulary.length);
      const skip = best(scores, this.vocabulary.length, scores.length);
      if (token !== this.blank) {
        tokens.push(token);
        state1 = out.output_states_1.data as Float32Array;
        state2 = out.output_states_2.data as Float32Array;
        atThisStep++;
      }
      if (skip > 0 || token === this.blank || atThisStep >= TOKENS_PER_STEP) {
        step += Math.max(1, skip);
        atThisStep = 0;
      }
    }
    return tokens.map((token) => this.vocabulary[token]).filter((piece) => !/^<.*>$/u.test(piece)).join("").replaceAll("▁", " ").trim();
  }
}

/** Place of the largest value between `from` and `to`, counted from `from`. */
function best(values: Float32Array, from: number, to: number): number {
  let at = from;
  for (let i = from + 1; i < to; i++) if (values[i] > values[at]) at = i;
  return at - from;
}
