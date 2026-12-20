/**
 * Browser WebSocket client for the Audio Forge Local API.
 * Pure ES module with no Foundry dependencies so it can be tested under Node.
 * Emits: "connection" (detail: boolean), "state", "catalog", "savedStates", "echo", "echoes", "aiDirector" (status or null), "aiDirectorLog".
 */

import { EchoTracker } from "./echo-fill.mjs";
import { VolumePacer } from "./volume-pacer.mjs";

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_BACKOFF_MS = 30000;
/** First Local API version with the AI Director (Audio Forge 1.5.18). Older servers send no `hello`. */
const MIN_AI_DIRECTOR_API = 2;
/** First Local API version that can grant guests control (setRoomGuestPermission, setRoomDefaultPermission, state.room permissions). */
export const MIN_ROOM_CONTROL_API = 3;
const AI_LOG_LIMIT = 100;
/** Microphone audio is real time: when the socket falls this far behind, frames are dropped. */
const MAX_AUDIO_BACKLOG = 256 * 1024;

export function isLoopback(host) {
  const h = String(host).toLowerCase();
  return ["localhost", "[::1]", "::1"].includes(h) || h.endsWith(".localhost") || /^127\./.test(h);
}

export class AudioForgeClient extends EventTarget {
  #ws = null;
  #timer = null;
  #delay = 1000;
  #wanted = false;
  #pending = new Map();
  #seq = 0;
  #pacer = new VolumePacer();
  #cfg = { host: "localhost", port: 8329, apiKey: "" };

  state = null;
  catalog = null;
  savedStates = [];
  connected = false;
  /** From the server's `hello`; 0 until it arrives (and for Audio Forge older than 1.5.18, which never sends one). */
  apiVersion = 0;
  /** From the server's `hello` (or GET /api/info): optional capabilities such as `activeLibraries`; empty for older Audio Forge. */
  features = {};
  /** Echoes playing now (`echoes` pushes; only newer Audio Forge sends them), and when each started. */
  echoes = [];
  echoTracker = new EchoTracker();
  /** Latest `ai_director` status push, or null. */
  aiDirector = null;
  /** Recent AI Director activity, oldest first. */
  aiDirectorLog = [];
  /** Set when the browser would block the connection (https page -> ws:// to a non-loopback host). */
  blockedReason = null;

  get baseUrl() {
    return `http://${this.#cfg.host}:${this.#cfg.port}`;
  }

  get hasApiKey() {
    return this.#cfg.apiKey.length > 0;
  }

  configure({ host, port, apiKey }) {
    const next = { host: host || "localhost", port: Number(port) || 8329, apiKey: apiKey || "" };
    const changed = JSON.stringify(next) !== JSON.stringify(this.#cfg);
    this.#cfg = next;
    if (changed && this.#wanted) this.#open();
  }

  start() {
    this.#wanted = true;
    this.#delay = 1000;
    this.#open();
  }

  stop() {
    this.#wanted = false;
    this.#teardown();
    this.#setConnected(false);
  }

  /**
   * The AI Director is usable from here only when the server speaks API v2 and reports it
   * available and switched on in the app. Nothing AI Director related is sent otherwise.
   */
  get aiDirectorAvailable() {
    return this.connected && this.apiVersion >= MIN_AI_DIRECTOR_API && !!this.aiDirector?.available && !!this.aiDirector?.enabled;
  }

  /** The app can switch several libraries on at once (`setActiveLibraries`); otherwise the panel keeps its single library select. */
  get activeLibrariesAvailable() {
    return this.features?.activeLibraries === true;
  }

  /** The app has room roles (`listRoomRoles`, `saveRoomRole`, `deleteRoomRole`): `hello.features.roomControl.roles`. */
  get roomRolesAvailable() {
    return this.connected && this.features?.roomControl?.roles === true;
  }

  /** The roles saved in the app: [{ id, name, fullLayers, libraryUuids, categoryUuids }]. Works without an open room. */
  async listRoomRoles() {
    const r = await this.send({ command: "listRoomRoles" });
    return Array.isArray(r?.roles) ? r.roles : [];
  }

  /** Create (no `role.id`) or replace (with `role.id`) a role; resolves with the saved role. */
  async saveRoomRole(role) {
    const r = await this.send({ command: "saveRoomRole", role });
    return r?.role ?? null;
  }

  /** Delete a role; the app also takes it from every guest that had it. */
  deleteRoomRole(id) {
    return this.send({ command: "deleteRoomRole", id });
  }

  /** The app can resume its saved room (`getRecoverableRoom`, `startAudioCapture {resume}`, `stopAudioCapture {recoverable}`). */
  get roomRecoveryAvailable() {
    return this.connected && this.features?.roomRecovery === true;
  }

  /** The saved room that could be resumed, `{ roomId, roomUrl, accessTier, hostGraceRemainingSeconds? }`, or null. Never throws. */
  async getRecoverableRoom() {
    if (!this.roomRecoveryAvailable) return null;
    try {
      const r = await this.send({ command: "getRecoverableRoom" });
      if (!r?.recoverable || r.unknown) return null;
      return { roomId: r.roomId, roomUrl: r.roomUrl, accessTier: r.accessTier, hostGraceRemainingSeconds: r.hostGraceRemainingSeconds };
    } catch {
      return null;
    }
  }

  /** Best effort: the hello of some builds carries no features, but GET /api/info does. */
  async #fetchFeatures() {
    let features = {};
    try {
      const q = this.#cfg.apiKey ? `?apiKey=${encodeURIComponent(this.#cfg.apiKey)}` : "";
      const resp = await fetch(`${this.baseUrl}/api/info${q}`);
      if (resp.ok) {
        const info = await resp.json();
        const found = info?.features ?? info?.hello?.features;
        if (found && typeof found === "object") features = found;
      }
    } catch {
      // no info endpoint: this app announces no features
    }
    // Until here the previous value was kept (a reconnect must not flicker); the answer, even an empty one, replaces it.
    this.features = features;
    this.dispatchEvent(new CustomEvent("catalog", { detail: this.catalog }));
  }

  /** Room guests can be allowed to control Audio Forge only when the server speaks API v3. */
  get roomControlAvailable() {
    return this.connected && this.apiVersion >= MIN_ROOM_CONTROL_API;
  }

  /** A command for the AI Director. Rejects without touching the socket when it is not available. */
  sendAiDirector(command, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.aiDirectorAvailable) return Promise.reject(new Error("The AI Director is not available"));
    return this.send(command, timeoutMs);
  }

  /** Send microphone audio (16 kHz mono PCM16) to the AI Director. Dropped when the socket is congested. */
  sendAudio(buffer) {
    const ws = this.#ws;
    if (!this.aiDirectorAvailable || !ws || ws.readyState !== 1) return false;
    if (ws.bufferedAmount > MAX_AUDIO_BACKLOG) return false;
    ws.send(buffer);
    return true;
  }

  /** Send a command and resolve with the server's result message. Rejects on error result or timeout. */
  send(command, timeoutMs = DEFAULT_TIMEOUT_MS) {
    // Holding a slider key fires many changes: pace volumes per section and category, the newest value wins.
    if (command.command === "setVolume") return this.#pacer.send(command, (c) => this.#sendNow(c, timeoutMs));
    return this.#sendNow(command, timeoutMs);
  }

  #sendNow(command, timeoutMs) {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("Audio Forge is not connected"));
    const requestId = command.requestId ?? `fvtt-${++this.#seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`Audio Forge did not answer "${command.command}" in time`));
      }, timeoutMs);
      this.#pending.set(requestId, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...command, requestId }));
    });
  }

  /** Resolve with the next state push (the server debounces broadcasts by ~250 ms), or the current state on timeout. */
  nextState(timeoutMs = 1000) {
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.removeEventListener("state", onState);
        resolve(value);
      };
      const onState = (ev) => done(ev.detail);
      const timer = setTimeout(() => done(this.state), timeoutMs);
      this.addEventListener("state", onState);
    });
  }

  async fetchSavedStates() {
    try {
      const q = this.#cfg.apiKey ? `?apiKey=${encodeURIComponent(this.#cfg.apiKey)}` : "";
      const resp = await fetch(`${this.baseUrl}/api/saved_states${q}`);
      if (!resp.ok) return;
      this.#setSavedStates((await resp.json()).savedStates ?? []);
    } catch {
      // The websocket "saved_states" push is the primary path; HTTP is a best-effort refresh.
    }
  }

  /** URL for a category icon, including the API key when one is configured. */
  iconUrl(categoryUuid, size = 96) {
    const key = this.#cfg.apiKey ? `&apiKey=${encodeURIComponent(this.#cfg.apiKey)}` : "";
    return `${this.baseUrl}/api/icon/${encodeURIComponent(categoryUuid)}?size=${size}${key}`;
  }

  /** The configured API key, with the key removed from any text (for logs and UI). */
  redact(text) {
    const key = this.#cfg.apiKey;
    if (!key) return String(text);
    return String(text).split(key).join("[redacted]").split(encodeURIComponent(key)).join("[redacted]");
  }

  #open() {
    this.#teardown();
    const { host, port, apiKey } = this.#cfg;
    const insecurePage = globalThis.location?.protocol === "https:";
    if (insecurePage && !isLoopback(host)) {
      this.blockedReason = "mixed-content";
      this.#setConnected(false);
      this.dispatchEvent(new CustomEvent("blocked", { detail: this.blockedReason }));
      return;
    }
    this.blockedReason = null;
    const url = `ws://${host}:${port}/ws${apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : ""}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.addEventListener("open", () => {
      if (this.#ws !== ws) return;
      this.#delay = 1000;
      this.#setConnected(true);
      this.fetchSavedStates();
    });
    ws.addEventListener("message", (ev) => {
      if (this.#ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      this.#handle(msg);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#setConnected(false);
      this.#scheduleReconnect();
    });
    // "error" is always followed by "close"; reconnection is handled there.
    ws.addEventListener("error", () => {});
  }

  #teardown() {
    clearTimeout(this.#timer);
    this.#timer = null;
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
    this.#rejectPending(new Error("Audio Forge connection closed"));
  }

  #scheduleReconnect() {
    if (!this.#wanted || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#delay = Math.min(this.#delay * 2, MAX_BACKOFF_MS);
      if (this.#wanted) this.#open();
    }, this.#delay);
  }

  #rejectPending(error) {
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.#pending.clear();
  }

  #setConnected(value) {
    if (this.connected === value) return;
    this.connected = value;
    if (!value) {
      this.apiVersion = 0;
      this.echoes = [];
      this.echoTracker.clear();
      this.aiDirector = null;
      this.aiDirectorLog = [];
      this.dispatchEvent(new CustomEvent("aiDirector", { detail: null }));
      this.#rejectPending(new Error("Audio Forge connection closed"));
    }
    this.dispatchEvent(new CustomEvent("connection", { detail: value }));
  }

  #setSavedStates(list) {
    this.savedStates = list;
    this.dispatchEvent(new CustomEvent("savedStates", { detail: list }));
  }

  #handle(msg) {
    switch (msg.type) {
      case "state":
        this.state = msg;
        this.dispatchEvent(new CustomEvent("state", { detail: msg }));
        break;
      case "catalog":
        this.catalog = msg;
        this.dispatchEvent(new CustomEvent("catalog", { detail: msg }));
        break;
      case "saved_states":
        this.#setSavedStates(msg.savedStates ?? []);
        break;
      case "hello":
        this.apiVersion = Number(msg.apiVersion) || 1;
        // Without features in the hello, keep what was known until GET /api/info answers (a reconnect must not flicker).
        if (msg.features && typeof msg.features === "object") this.features = msg.features;
        else if (this.apiVersion >= MIN_ROOM_CONTROL_API) this.#fetchFeatures();
        else this.features = {};
        this.dispatchEvent(new CustomEvent("aiDirector", { detail: this.aiDirector }));
        break;
      case "ai_director":
        // Ignored from a server that did not announce a new enough API.
        if (this.apiVersion < MIN_AI_DIRECTOR_API) break;
        this.aiDirector = msg;
        this.dispatchEvent(new CustomEvent("aiDirector", { detail: msg }));
        break;
      case "ai_director_log": {
        if (this.apiVersion < MIN_AI_DIRECTOR_API) break;
        const entries = msg.entries ?? [];
        // A client that connects while a push is pending can see the same entry twice: keep ids unique.
        const seen = msg.reset ? 0 : this.aiDirectorLog.at(-1)?.id ?? 0;
        const next = msg.reset ? entries : [...this.aiDirectorLog, ...entries.filter((e) => e.id > seen)];
        this.aiDirectorLog = next.slice(-AI_LOG_LIMIT);
        this.dispatchEvent(new CustomEvent("aiDirectorLog", { detail: this.aiDirectorLog }));
        break;
      }
      case "echoes":
        this.echoes = Array.isArray(msg.echoes) ? msg.echoes : [];
        this.echoTracker.update(this.echoes);
        this.dispatchEvent(new CustomEvent("echoes", { detail: this.echoes }));
        break;
      case "echo":
        this.dispatchEvent(new CustomEvent("echo", { detail: msg }));
        break;
      case "result": {
        const p = msg.requestId != null ? this.#pending.get(msg.requestId) : null;
        if (!p) break;
        this.#pending.delete(msg.requestId);
        clearTimeout(p.timer);
        if (msg.ok === false) p.reject(new Error(msg.error || "Audio Forge command failed"));
        else p.resolve(msg);
        break;
      }
    }
  }
}
