import test from "node:test";
import assert from "node:assert/strict";
import {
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
