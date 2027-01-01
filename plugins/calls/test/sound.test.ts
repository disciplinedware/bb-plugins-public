import assert from "node:assert/strict";
import { test } from "node:test";
import { Resampler } from "../listener/sound";

const tone = (hertz: number, rate: number, seconds: number) => Float32Array.from({ length: rate * seconds }, (_, i) => Math.sin((2 * Math.PI * hertz * i) / rate));
function resample(sound: Float32Array, from: number, piece: number): Float32Array {
  const resampler = new Resampler(from, 16000);
  const out: number[] = [];
  for (let i = 0; i < sound.length; i += piece) out.push(...resampler.feed(sound.slice(i, i + piece)));
  return Float32Array.from(out);
}
const loudness = (sound: Float32Array) => Math.sqrt(sound.reduce((n, x) => n + x * x, 0) / sound.length);

for (const rate of [48000, 44100, 16000]) {
  test(`a tone of speech keeps its shape and length from ${rate} Hz`, () => {
    const out = resample(tone(1000, rate, 1), rate, rate / 100);
    assert.ok(Math.abs(out.length - 16000) < 40, `${out.length} samples`);
    const expected = tone(1000, 16000, 1);
    const off = out.slice(100, 15900).reduce((most, x, i) => Math.max(most, Math.abs(x - expected[i + 100])), 0);
    assert.ok(off < 0.02, `largest difference ${off}`);
  });
}

test("a tone above the new rate leaves no false tone", () => {
  assert.ok(loudness(resample(tone(11000, 48000, 1), 48000, 480)) < 0.01);
});

test("the size of the pieces changes nothing", () => {
  const sound = tone(440, 48000, 0.5);
  const [a, b] = [resample(sound, 48000, 480), resample(sound, 48000, 1237)];
  assert.deepEqual(a.slice(0, 7900), b.slice(0, 7900));
});
