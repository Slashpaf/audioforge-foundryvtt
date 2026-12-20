import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  OpusStreamDecoder,
  applyRecoveryCrossfade,
  buildConcealmentTail,
  unpackOpusWireFrame,
} from "../scripts/rooms/opus-decoder.mjs";

test("unpackOpusWireFrame handles raw, seq16, batch16, and malformed frames", () => {
  assert.deepEqual(
    unpackOpusWireFrame(Uint8Array.from([0xfc, 1, 2]), "raw").map((e) => ({ seq: e.seq, b: [...e.opusBytes] })),
    [{ seq: null, b: [0xfc, 1, 2] }],
  );
  assert.deepEqual(
    unpackOpusWireFrame(Uint8Array.from([0xff, 0xfe, 0xfc, 9]), "seq16").map((e) => ({ seq: e.seq, b: [...e.opusBytes] })),
    [{ seq: 0xfffe, b: [0xfc, 9] }],
  );
  assert.deepEqual(unpackOpusWireFrame(Uint8Array.from([0x00, 0x01]), "seq16"), []);

  const batch = Uint8Array.from([
    4,
    0xff, 0xfe, 0x00, 0x02, 0xaa, 0x01,
    0xff, 0xff, 0x00, 0x01, 0xbb,
    0x00, 0x00, 0x00, 0x03, 0xcc, 0x02, 0x03,
    0x00, 0x01, 0x00, 0x01, 0xdd,
  ]);
  assert.deepEqual(
    unpackOpusWireFrame(batch, "batch16").map((e) => ({ seq: e.seq, b: [...e.opusBytes] })),
    [
      { seq: 0xfffe, b: [0xaa, 0x01] },
      { seq: 0xffff, b: [0xbb] },
      { seq: 0x0000, b: [0xcc, 0x02, 0x03] },
      { seq: 0x0001, b: [0xdd] },
    ],
  );
  // Truncated / empty / zero-count batches fail closed.
  assert.deepEqual(unpackOpusWireFrame(Uint8Array.from([2, 0, 1, 0, 5, 1, 2]), "batch16"), []);
  assert.deepEqual(unpackOpusWireFrame(Uint8Array.from([0, 0, 1, 0, 1, 1]), "batch16"), []);
});

test("concealment tail fades smoothly to zero and recovery crossfade blends from previous tail", () => {
  const frame = [Float32Array.from({ length: 960 }, () => 0.8)];
  const tail = buildConcealmentTail(frame, 48000);
  assert.equal(tail[0].length, 960);
  assert.ok(tail[0][0] > 0.79);
  assert.equal(tail[0][959], 0);

  const next = [Float32Array.from({ length: 960 }, () => 1.0)];
  const faded = applyRecoveryCrossfade(next, 48000, Float32Array.from([0.0]));
  assert.equal(faded[0][0], 0);
  assert.equal(faded[0][959], 1.0);
});

test("falls back to vendored WASM opus-decoder when WebCodecs AudioDecoder is unavailable", async () => {
  const code = readFileSync(new URL("../scripts/rooms/vendor/opus-decoder.min.js", import.meta.url), "utf8");
  const sandbox = {
    WebAssembly, TextDecoder, TextEncoder, Uint8Array, Int32Array, Float32Array,
    DataView, ArrayBuffer, Promise, Math, console, setTimeout, clearTimeout,
    Worker: class {},
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);

  const prevAudioDecoder = globalThis.AudioDecoder;
  const prevEncodedChunk = globalThis.EncodedAudioChunk;
  const prevOpusGlobal = globalThis["opus-decoder"];
  globalThis.AudioDecoder = undefined;
  globalThis.EncodedAudioChunk = undefined;
  globalThis["opus-decoder"] = sandbox["opus-decoder"];

  const frames = [];
  const decoder = new OpusStreamDecoder(48000, 2, 20, "batch16", (ch, rate) => {
    frames.push({ channels: ch.length, len: ch[0].length, rate });
  });
  try {
    // Valid 20 ms 48 kHz stereo Opus silence frame: [0xfc, 0xff, 0xfe]
    const silence = [0xfc, 0xff, 0xfe];
    const batch = Uint8Array.from([
      2,
      0x00, 0x00, 0x00, 0x03, ...silence,
      0x00, 0x02, 0x00, 0x03, ...silence, // seq jump of 1 -> triggers 1 concealment frame
    ]);
    decoder.decode(batch);
    for (let i = 0; i < 40 && decoder.activeBackend === "initializing"; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(decoder.activeBackend, "wasm");
    assert.equal(frames.length, 3); // frame 0 + concealment for seq 1 + frame 2
    assert.deepEqual(frames[0], { channels: 2, len: 960, rate: 48000 });
    assert.deepEqual(frames[1], { channels: 2, len: 960, rate: 48000 });
    assert.deepEqual(frames[2], { channels: 2, len: 960, rate: 48000 });
  } finally {
    decoder.close();
    globalThis.AudioDecoder = prevAudioDecoder;
    globalThis.EncodedAudioChunk = prevEncodedChunk;
    globalThis["opus-decoder"] = prevOpusGlobal;
  }
});
