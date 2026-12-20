import test from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { RoomGuestClient, roomWebSocketUrl } from "../scripts/rooms/guest-client.mjs";

/** A stand-in for the rooms server: answers guest.hello via `onHello(ws, hello)`. */
function startServer(onHello) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, path: "/ws" }, () => resolve(wss));
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "guest.hello") onHello(ws, msg);
      });
    });
  });
}

const base = (wss) => `http://127.0.0.1:${wss.address().port}`;
const hello = (ws, extra = {}) =>
  ws.send(JSON.stringify({ type: "server.hello", clientId: "c1", role: "guest", username: "Aria", room: { guests: [], maxGuests: 5 }, ...extra }));
const reject = (ws, code, closeCode) => {
  ws.send(JSON.stringify({ type: "error", code, message: code }));
  setTimeout(() => ws.close(closeCode, code), 10);
};
const statusIs = (c, status) =>
  new Promise((resolve) => {
    const on = (ev) => {
      if (ev.detail.status === status) {
        c.removeEventListener("status", on);
        resolve(ev.detail);
      }
    };
    c.addEventListener("status", on);
  });
const done = (c, wss) => {
  c.leave();
  for (const s of wss.clients) s.terminate();
  wss.close();
};

test("builds the websocket url from the room base url", () => {
  assert.equal(roomWebSocketUrl("https://eu1.rooms.audioforge.app"), "wss://eu1.rooms.audioforge.app/ws");
  assert.equal(roomWebSocketUrl("http://localhost:8080/r/abc?x=1"), "ws://localhost:8080/ws");
  assert.equal(roomWebSocketUrl("https://eu1.rooms.audioforge.app", "R123456"), "wss://eu1.rooms.audioforge.app/ws?room=R123456");
});

test("routes opus audio.format and binary packets to onAudio without passing raw opus to onPcm", async () => {
  let reqUrl = "";
  const wss = await new Promise((resolve) => {
    const s = new WebSocketServer({ port: 0, path: "/ws" }, () => resolve(s));
    s.on("connection", (ws, req) => {
      reqUrl = req.url ?? "";
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "guest.hello") {
          hello(ws);
          ws.send(JSON.stringify({
            type: "audio.format",
            payload: { codec: "opus", sampleRate: 48000, channels: 2, bitrate: 128000, frameDurationMs: 20, framing: "batch16" },
          }));
          ws.send(Buffer.from([1, 0, 1, 0, 2, 0xfc, 0xaa]));
        }
      });
    });
  });
  const audioFormats = [];
  const audioFrames = [];
  const pcmCalls = [];
  const c = new RoomGuestClient({
    onAudioFormat: (f) => audioFormats.push(f),
    onAudio: (bytes, f) => audioFrames.push({ bytes: [...bytes], codec: f?.codec, framing: f?.framing }),
    onPcm: (b) => pcmCalls.push([...b]),
  });
  const joined = statusIs(c, "joined");
  c.join({ baseUrl: base(wss), roomId: "RROOM99", username: "Aria" });
  await joined;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(reqUrl, "/ws?room=RROOM99");
  assert.deepEqual(audioFormats, [{
    codec: "opus",
    sampleRate: 48000,
    channels: 2,
    bitrate: 128000,
    frameDurationMs: 20,
    framing: "batch16",
  }]);
  assert.deepEqual(audioFrames, [{ bytes: [1, 0, 1, 0, 2, 0xfc, 0xaa], codec: "opus", framing: "batch16" }]);
  assert.deepEqual(pcmCalls, []);
  done(c, wss);
});

test("joins with the foundry identity and plays binary and base64 audio", async () => {
  let seen;
  const wss = await startServer((ws, msg) => {
    seen = msg;
    hello(ws);
    ws.send(JSON.stringify({ type: "audio.format", payload: { codec: "pcm16", sampleRate: 32000, channels: 2 } }));
    ws.send(Buffer.from([1, 0, 2, 0]));
    ws.send(JSON.stringify({ type: "audio.chunk", payload: { sequence: 0, pcm16Base64: Buffer.from([3, 0]).toString("base64") } }));
  });
  const formats = [];
  const chunks = [];
  const c = new RoomGuestClient({ onFormat: (f) => formats.push(f), onPcm: (b) => chunks.push([...b]) });
  const joined = statusIs(c, "joined");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria", sessionId: "fvtt-w-u1", password: "pw" });
  assert.equal((await joined).clientId, "c1");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, { type: "guest.hello", roomId: "ROOM", username: "Aria", sessionId: "fvtt-w-u1", password: "pw" });
  assert.deepEqual(formats, [{ sampleRate: 32000, channels: 2 }]);
  assert.deepEqual(chunks, [[1, 0, 2, 0], [3, 0]]);
  done(c, wss);
});

test("a full room ends in 'waiting' and is not retried", async () => {
  let hellos = 0;
  const wss = await startServer((ws) => {
    hellos++;
    reject(ws, "room_full", 4409);
  });
  const c = new RoomGuestClient();
  const waiting = statusIs(c, "waiting");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Bram" });
  assert.equal((await waiting).reason, "room_full");
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(hellos, 1);
  assert.equal(c.status, "waiting");
  done(c, wss);
});

test("being removed by the host is final", async () => {
  const wss = await startServer((ws) => {
    hello(ws);
    setTimeout(() => reject(ws, "kicked", 4403), 20);
  });
  const c = new RoomGuestClient();
  const removed = statusIs(c, "removed");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria" });
  assert.equal((await removed).reason, "kicked");
  done(c, wss);
});

test("4403 Origin not allowed reports forbidden error instead of kicked", async () => {
  const wss = await new Promise((resolve) => {
    const s = new WebSocketServer({ port: 0, path: "/ws" }, () => resolve(s));
    s.on("connection", (ws) => ws.close(4403, "Origin not allowed"));
  });
  const c = new RoomGuestClient();
  const failed = statusIs(c, "error");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria" });
  assert.equal((await failed).reason, "forbidden");
  done(c, wss);
});

test("a dropped connection reconnects and a wrong password is reported", async () => {
  let n = 0;
  const wss = await startServer((ws) => {
    n++;
    if (n === 1) ws.terminate();
    else reject(ws, "invalid_room_password", 4401);
  });
  const c = new RoomGuestClient();
  const failed = statusIs(c, "error");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria" });
  assert.equal((await failed).reason, "invalid_room_password");
  assert.equal(n, 2);
  done(c, wss);
});

test("leave() stops reconnecting", async () => {
  let n = 0;
  const wss = await startServer((ws) => {
    n++;
    ws.terminate();
  });
  const c = new RoomGuestClient();
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria" });
  await new Promise((r) => setTimeout(r, 100));
  c.leave();
  const seen = n;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(n, seen);
  assert.equal(c.status, "idle");
  done(c, wss);
});

const room = (permission, extra = {}) => ({ guests: [{ clientId: "c1", username: "Aria", permission }], permissions: { defaultGuestPermission: "listen", guestPermissions: {} }, ...extra });
const nextEvent = (c, name, pred = () => true) =>
  new Promise((resolve) => {
    const on = (ev) => {
      if (!pred(ev)) return;
      c.removeEventListener(name, on);
      resolve(ev.detail);
    };
    c.addEventListener(name, on);
  });

test("permission follows room.state, the snapshot is kept only while allowed", async () => {
  const snapshot = { state: { musicPlaying: true }, catalog: { libraries: [] }, savedStates: [] };
  let sock;
  const wss = await startServer((ws) => {
    sock = ws;
    hello(ws, { room: room("listen") });
  });
  const c = new RoomGuestClient();
  const joined = statusIs(c, "joined");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria", sessionId: "s", password: "" });
  await joined;
  assert.equal(c.permission, "listen");
  assert.equal(c.snapshot, null);

  sock.send(JSON.stringify({ type: "room.state", room: room("control") }));
  sock.send(JSON.stringify({ type: "control.snapshot", snapshot }));
  await nextEvent(c, "control", () => c.snapshot);
  assert.equal(c.permission, "control");
  assert.deepEqual(c.snapshot, snapshot);

  // Revoked: the room state alone clears it, even before the server's null snapshot.
  sock.send(JSON.stringify({ type: "room.state", room: room("listen") }));
  await nextEvent(c, "control", () => !c.snapshot);
  assert.equal(c.permission, "listen");
  done(c, wss);
});

test("the room default applies when the guest has no entry of its own", () => {
  const c = new RoomGuestClient();
  c.clientId = "x";
  c.room = { guests: [], permissions: { defaultGuestPermission: "control", guestPermissions: {} } };
  assert.equal(c.permission, "control");
  c.room = null;
  assert.equal(c.permission, "listen");
});

test("sends control.command with a requestId and reports control.result", async () => {
  const seen = [];
  const wss = await startServer((ws) => {
    hello(ws, { room: room("control") });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== "control.command") return;
      seen.push(msg);
      ws.send(JSON.stringify({ type: "control.result", requestId: msg.requestId, ok: false, error: "forbidden" }));
    });
  });
  const c = new RoomGuestClient();
  assert.equal(c.sendControl({ command: "stop" }), null, "nothing is sent before joining");
  const joined = statusIs(c, "joined");
  c.join({ baseUrl: base(wss), roomId: "ROOM", username: "Aria", sessionId: "s", password: "" });
  await joined;
  const result = nextEvent(c, "result");
  const id = c.sendControl({ command: "setVolume", args: { section: "Music", value: 0.5 } });
  assert.deepEqual(await result, { requestId: id, ok: false, error: "forbidden" });
  assert.deepEqual(seen[0], { type: "control.command", requestId: id, payload: { command: "setVolume", args: { section: "Music", value: 0.5 } } });
  done(c, wss);
});
