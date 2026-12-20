/**
 * Pure ES module Opus stream decoder for Audio Forge Rooms (no build step).
 * Uses the browser's WebCodecs AudioDecoder when available (HTTPS, localhost,
 * Electron), and falls back seamlessly to the vendored MIT-licensed WASM
 * `opus-decoder` (loaded lazily) on plain HTTP LAN origins where WebCodecs is
 * disabled as a secure-context-only API, or on older browsers.
 * Supports raw, seq16, and batch16 (4 x 20 ms batched) framing with smooth
 * packet-loss concealment.
 */

const CROSSFADE_MS = 6;
const MAX_GAP_FRAMES = 25;
const MAX_PENDING_PACKETS = 150;

let wasmLoadPromise = null;

function loadWasmOpusDecoder() {
  const existing = globalThis["opus-decoder"]?.OpusDecoder;
  if (typeof existing === "function") return Promise.resolve(existing);
  if (wasmLoadPromise) return wasmLoadPromise;
  if (typeof document === "undefined") {
    return Promise.reject(new Error("WASM opus-decoder is not loaded"));
  }
  wasmLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vendor/opus-decoder.min.js", import.meta.url).href;
    script.async = true;
    script.onload = () => {
      const ctor = globalThis["opus-decoder"]?.OpusDecoder;
      if (typeof ctor === "function") resolve(ctor);
      else reject(new Error("opus-decoder did not register global OpusDecoder"));
    };
    script.onerror = () => reject(new Error("failed to load vendor/opus-decoder.min.js"));
    document.head.appendChild(script);
  }).catch((err) => {
    wasmLoadPromise = null;
    throw err;
  });
  return wasmLoadPromise;
}

/**
 * Generates a single smooth cosine fade-out tail from the last clean PCM frame
 * so dropped Opus packets decay cleanly instead of buzzing or clicking.
 */
export function buildConcealmentTail(lastFrame, sampleRate) {
  const fadeSamples = Math.max(1, Math.round((sampleRate * 16) / 1000));
  return lastFrame.map((source) => {
    const length = source.length;
    const out = new Float32Array(length);
    if (length === 0) return out;
    const lastSample = source[length - 1] ?? 0;
    const n = Math.min(length, fadeSamples);
    for (let i = 0; i < n; i++) {
      const gain = 0.5 + 0.5 * Math.cos((Math.PI * i) / n);
      out[i] = lastSample * gain;
    }
    return out;
  });
}

/**
 * Applies a short raised-cosine crossfade when audio resumes after loss/stall.
 */
export function applyRecoveryCrossfade(channelData, sampleRate, previousTail) {
  const rampSamples = Math.max(1, Math.round((sampleRate * CROSSFADE_MS) / 1000));
  return channelData.map((source, ch) => {
    const out = new Float32Array(source);
    const n = Math.min(out.length, rampSamples);
    const tail = previousTail?.[ch] ?? 0;
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
      out[i] = tail * (1 - w) + (out[i] ?? 0) * w;
    }
    return out;
  });
}

/**
 * Unpacks a single wire frame according to `framing` ("raw" | "seq16" | "batch16")
 * into `{ seq, opusBytes }` entries. Returns an empty array for malformed/truncated data.
 */
export function unpackOpusWireFrame(packet, framing) {
  if (!(packet instanceof Uint8Array) || packet.byteLength === 0) return [];
  if (framing === "batch16") {
    if (packet.byteLength < 5) return [];
    const count = packet[0] ?? 0;
    if (count === 0) return [];
    const out = [];
    let offset = 1;
    for (let i = 0; i < count; i++) {
      if (offset + 4 > packet.byteLength) return [];
      const seq = ((packet[offset] ?? 0) << 8) | (packet[offset + 1] ?? 0);
      const length = ((packet[offset + 2] ?? 0) << 8) | (packet[offset + 3] ?? 0);
      offset += 4;
      if (length === 0 || offset + length > packet.byteLength) return [];
      out.push({ seq, opusBytes: packet.subarray(offset, offset + length) });
      offset += length;
    }
    return out;
  }
  if (framing === "seq16") {
    if (packet.byteLength <= 2) return [];
    const seq = ((packet[0] ?? 0) << 8) | (packet[1] ?? 0);
    return [{ seq, opusBytes: packet.subarray(2) }];
  }
  return [{ seq: null, opusBytes: packet }];
}

export class OpusStreamDecoder {
  #webDecoder = null;
  #wasmDecoder = null;
  #backend = "initializing"; // initializing | webcodecs | wasm | failed
  #fallingBack = false;
  #pending = [];
  #closed = false;
  #timestampUs = 0;
  #expectedOutputTimestampUs = null;
  #frameDurationUs;
  #expectedSeq = null;
  #lastDecodedFrame = null;
  #lastOutputTail = null;
  #lastDecodedSampleRate;
  #recoveryFadePending = false;
  #onPcm;
  #onUnsupported;

  constructor(sampleRate, channels, frameDurationMs, framing, onPcm, onUnsupported) {
    this.sampleRate = [8000, 12000, 16000, 24000, 48000].includes(sampleRate) ? sampleRate : 48000;
    this.channels = channels === 1 ? 1 : 2;
    this.framing = framing === "batch16" || framing === "seq16" ? framing : "raw";
    this.#lastDecodedSampleRate = this.sampleRate;
    this.#frameDurationUs = Math.max(2500, Math.round((frameDurationMs > 0 ? frameDurationMs : 20) * 1000));
    this.#onPcm = onPcm;
    this.#onUnsupported = onUnsupported;
    this.#init();
  }

  get activeBackend() {
    return this.#backend;
  }

  get key() {
    return `${this.sampleRate}:${this.channels}:${this.#frameDurationUs}:${this.framing}`;
  }

  decode(packet) {
    if (this.#closed || !packet?.byteLength || this.#backend === "failed") return;
    if (this.#backend === "initializing") {
      if (this.#pending.length < MAX_PENDING_PACKETS) this.#pending.push(packet.slice());
      return;
    }
    const entries = unpackOpusWireFrame(packet, this.framing);
    for (const { seq, opusBytes } of entries) {
      let gapFrames = 0;
      if (seq !== null) {
        if (this.#expectedSeq !== null) {
          const missing = (seq - this.#expectedSeq) & 0xffff;
          if (missing > 0 && missing < 0x8000) gapFrames = missing;
          else if (missing >= 0x8000) continue; // late or duplicate
        }
        this.#expectedSeq = (seq + 1) & 0xffff;
      }
      if (this.#backend === "webcodecs") {
        if (gapFrames > 0) this.#timestampUs += gapFrames * this.#frameDurationUs;
        this.#decodeWebCodecs(opusBytes);
      } else if (this.#backend === "wasm") {
        if (gapFrames > 0) this.#emitConcealment(gapFrames);
        this.#decodeWasm(opusBytes);
      }
    }
  }

  reset() {
    this.#pending = [];
    this.#timestampUs = 0;
    this.#expectedOutputTimestampUs = null;
    this.#expectedSeq = null;
    this.#lastDecodedFrame = null;
    this.#lastOutputTail = null;
    this.#recoveryFadePending = false;
    if (this.#backend === "webcodecs" && this.#webDecoder?.state === "configured") {
      try {
        this.#webDecoder.reset();
        this.#webDecoder.configure({
          codec: "opus",
          sampleRate: this.sampleRate,
          numberOfChannels: this.channels,
        });
      } catch {
        void this.#fallbackToWasm();
      }
    } else if (this.#backend === "wasm" && this.#wasmDecoder) {
      Promise.resolve(this.#wasmDecoder.reset?.()).catch(() => {});
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#pending = [];
    this.#lastDecodedFrame = null;
    this.#lastOutputTail = null;
    const dec = this.#webDecoder;
    this.#webDecoder = null;
    if (dec && dec.state !== "closed") {
      try {
        dec.close();
      } catch {
        // Ignore teardown errors.
      }
    }
    const wasm = this.#wasmDecoder;
    this.#wasmDecoder = null;
    if (wasm) {
      try {
        wasm.free?.();
      } catch {
        // Ignore WASM teardown errors.
      }
    }
  }

  async #init() {
    if (await this.#tryInitWebCodecs()) {
      if (this.#closed) return;
      this.#backend = "webcodecs";
      this.#flushPending();
      return;
    }
    await this.#initWasm();
  }

  async #tryInitWebCodecs() {
    if (typeof globalThis.AudioDecoder !== "function" || typeof globalThis.EncodedAudioChunk !== "function") {
      return false;
    }
    const config = { codec: "opus", sampleRate: this.sampleRate, numberOfChannels: this.channels };
    try {
      const support = await globalThis.AudioDecoder.isConfigSupported(config);
      if (this.#closed || !support?.supported) return false;
      const decoder = new globalThis.AudioDecoder({
        output: (audioData) => this.#onOutput(audioData),
        error: () => {
          if (!this.#closed) void this.#fallbackToWasm();
        },
      });
      decoder.configure(config);
      this.#webDecoder = decoder;
      return true;
    } catch {
      return false;
    }
  }

  async #fallbackToWasm(retryPacket) {
    if (this.#closed || this.#fallingBack || this.#backend === "wasm") return;
    this.#fallingBack = true;
    this.#backend = "initializing";
    if (retryPacket && this.#pending.length < MAX_PENDING_PACKETS) {
      this.#pending.unshift(retryPacket.slice());
    }
    const dec = this.#webDecoder;
    this.#webDecoder = null;
    if (dec && dec.state !== "closed") {
      try {
        dec.close();
      } catch {
        // Ignore close errors.
      }
    }
    await this.#initWasm();
  }

  async #initWasm() {
    try {
      const OpusDecoder = await loadWasmOpusDecoder();
      if (this.#closed) return;
      const decoder = new OpusDecoder({
        sampleRate: this.sampleRate,
        channels: this.channels,
      });
      await decoder.ready;
      if (this.#closed) {
        decoder.free?.();
        return;
      }
      this.#wasmDecoder = decoder;
      this.#backend = "wasm";
      console.info("Audio Forge: using WASM Opus decoder fallback.");
      this.#flushPending();
    } catch (err) {
      this.#fail(`Opus decoder unavailable: ${err?.message || String(err)}`);
    }
  }

  #flushPending() {
    if (this.#closed) {
      this.#pending = [];
      return;
    }
    const queued = this.#pending;
    this.#pending = [];
    for (const packet of queued) this.decode(packet);
  }

  #fail(reason) {
    if (this.#closed) return;
    this.#backend = "failed";
    this.#pending = [];
    console.warn(`Audio Forge: ${reason}.`);
    this.#onUnsupported?.(reason);
  }

  #decodeWebCodecs(opusBytes) {
    const decoder = this.#webDecoder;
    if (!decoder || decoder.state !== "configured") {
      void this.#fallbackToWasm(opusBytes);
      return;
    }
    try {
      const chunk = new globalThis.EncodedAudioChunk({
        type: "key",
        timestamp: this.#timestampUs,
        duration: this.#frameDurationUs,
        data: opusBytes,
      });
      this.#timestampUs += this.#frameDurationUs;
      decoder.decode(chunk);
    } catch {
      void this.#fallbackToWasm(opusBytes);
    }
  }

  #decodeWasm(opusBytes) {
    const decoder = this.#wasmDecoder;
    if (!decoder) return;
    try {
      const decoded = decoder.decodeFrame(opusBytes);
      if (decoded?.samplesDecoded > 0 && decoded.channelData?.length > 0) {
        this.#emitPcm(decoded.channelData, decoded.sampleRate, true);
      }
    } catch {
      this.#emitConcealment(1);
    }
  }

  #onOutput(audioData) {
    try {
      if (this.#closed || this.#backend !== "webcodecs") return;
      const frames = audioData.numberOfFrames;
      const channelCount = audioData.numberOfChannels;
      if (frames <= 0 || channelCount <= 0) return;

      if (this.#expectedOutputTimestampUs !== null) {
        const gapUs = audioData.timestamp - this.#expectedOutputTimestampUs;
        const missingFrames = Math.round(gapUs / this.#frameDurationUs);
        if (missingFrames > 0) this.#emitConcealment(missingFrames);
      }
      const emittedDurationUs = Math.round((frames / audioData.sampleRate) * 1_000_000);
      this.#expectedOutputTimestampUs = audioData.timestamp + emittedDurationUs;

      const planes = [];
      for (let ch = 0; ch < channelCount; ch++) {
        const buffer = new Float32Array(frames);
        audioData.copyTo(buffer, { planeIndex: ch, format: "f32-planar" });
        planes.push(buffer);
      }
      this.#emitPcm(planes, audioData.sampleRate, true);
    } catch {
      if (!this.#closed) void this.#fallbackToWasm();
    } finally {
      audioData.close();
    }
  }

  #emitConcealment(missingFrames) {
    const lastFrame = this.#lastDecodedFrame;
    if (!lastFrame || lastFrame.length === 0) {
      this.#recoveryFadePending = true;
      return;
    }
    const padded = Math.min(missingFrames, MAX_GAP_FRAMES);
    this.#emitPcm(buildConcealmentTail(lastFrame, this.#lastDecodedSampleRate), this.#lastDecodedSampleRate, false);
    if (padded > 1) {
      const len = lastFrame[0]?.length ?? 0;
      if (len > 0) {
        const silence = lastFrame.map(() => new Float32Array(len));
        for (let i = 1; i < padded; i++) this.#emitPcm(silence, this.#lastDecodedSampleRate, false);
      }
    }
    this.#recoveryFadePending = true;
  }

  #emitPcm(channelData, sampleRate, isRealFrame) {
    let output = channelData;
    if (isRealFrame) {
      if (this.#recoveryFadePending) {
        this.#recoveryFadePending = false;
        output = applyRecoveryCrossfade(channelData, sampleRate, this.#lastOutputTail);
      }
      this.#lastDecodedFrame = channelData.map((ch) => new Float32Array(ch));
      this.#lastDecodedSampleRate = sampleRate;
    }
    this.#lastOutputTail = output.map((buf) => (buf && buf.length > 0 ? buf[buf.length - 1] ?? 0 : 0));
    this.#onPcm(output, sampleRate);
  }
}
