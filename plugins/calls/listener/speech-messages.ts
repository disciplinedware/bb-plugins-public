// Messages between the page and the speech worker.
export interface SpeechOptions {
  /** Address of the folder with the ONNX runtime files. */
  runtimeUrl: string;
  /** Model for the graphics chip. */
  model: string;
  revision: string;
  /** Quick model for the processor: it writes until the first one is ready, and for good where that one cannot run. */
  processorModel: string;
  processorRevision: string;
  /** Precision of the exact model's two parts: the encoder on the graphics chip, the decoder on the processor. */
  encoderPrecision: string;
  decoderPrecision: string;
  /** Languages the quick model chooses from, as Whisper codes ("ru"). One: no detection. The exact model hears the language itself. */
  languages: string[];
}

/** quick: small, on the processor. exact: large, on the graphics chip. */
export type ModelName = "quick" | "exact";

export type ToSpeech =
  | { type: "load"; options: SpeechOptions; model: ModelName }
  | { type: "phrase"; id: number; samples: Float32Array };

export type FromSpeech =
  | { type: "progress"; loadedBytes: number; totalBytes: number }
  /** Everything is downloaded; the first run compiles the model for this device. */
  | { type: "preparing" }
  | { type: "ready"; prepareMs: number }
  | { type: "text"; id: number; text: string; ms: number }
  | { type: "phrase-failed"; id: number; message: string }
  | { type: "load-failed"; message: string };
