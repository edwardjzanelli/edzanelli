/* The Ask and Read pages on LiveAvatar Web SDK 0.0.23. Run with: npm test

   These run the real SDK (the installed package the bundle is built from) and the real session controller
   (src/js/avatar-session.js) under Node. The only stand-ins are at the edges: fetch answers for the token Lambda
   and LiveAvatar's session API, a one-method RTCPeerConnection so livekit-client can be constructed, an empty
   document and a window that records listeners, and the microphone itself (VoiceChat.start), so a test can count
   when the SDK asks for it and hold its permission prompt open. No room is joined: the stubbed session start
   returns no LiveKit URL, so the SDK goes straight from the session start to its microphone step.

   What the pages need from 0.0.23, and what is pinned here:
     - the exact version, in package.json, the lockfile and node_modules;
     - every event, state, reason and method the controller uses still exists under the same name;
     - Read never asks for the microphone; Ask does; a plain voiceChat false (the old boolean form) would;
     - a start() that rejects (new in 0.0.23 against our old pin: the session was stopped while start() waited on
       the microphone) is a failed connect: onStartFailed, busy false, the button back, no raw error text, and the
       next start works;
     - a microphone prompt left open does not hold the connect: start() goes on after 10 s;
     - sound: audio is unlocked inside the click; blocked playback at stream ready shows "Tap to turn on sound" and
       holds speech for 30 s at most; the tap turns it on through the room's startAudio();
     - the opening (Ask): the server speaks it on its own; it is heard from its first word: the output is held at
       volume 0 until the sound is on, and an opening that started before that is cut and spoken again. */

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

const SDK_PACKAGE = "@heygen/liveavatar-web-sdk";
const SDK_VERSION = "0.0.23";
const SDK_URL = new URL(`../node_modules/${SDK_PACKAGE}/lib/index.esm.js`, import.meta.url).href;

// The pages import the SDK from the bundle npm run build writes (js/vendor/liveavatar.esm.js). Here that
// specifier resolves to the installed package the bundle is built from.
register("data:text/javascript," + encodeURIComponent(
  `export async function resolve(specifier, context, next) {
     if (specifier.endsWith("/vendor/liveavatar.esm.js")) return { url: ${JSON.stringify(SDK_URL)}, shortCircuit: true };
     return next(specifier, context);
   }`));

globalThis.RTCPeerConnection = class { addTransceiver() {} };
// With a window present livekit-client takes this for a browser and reads navigator. Node 20 had none, so it is
// stubbed there; Node 21+ (24 since node24-a) has its own, and that one is used as it is.
if (typeof globalThis.navigator === "undefined") globalThis.navigator = { userAgent: "node" };
const windowListeners = {};
globalThis.window = { addEventListener: (type, fn) => { windowListeners[type] = fn; } };
globalThis.document = { querySelectorAll: () => [] };

const SDK = await import(SDK_URL);
const { createAvatarSession, SOUND_WAIT_MS, AUDIO_PLAYBACK_CHANGED } = await import("../src/js/avatar-session.js");
const { ASK_SESSION_CONFIG, READ_SESSION_CONFIG, ASK_OPENING, serverMessage, SOUND_BLOCKED_STATUS, soundOffMessage } = await import("../src/js/avatar-config.js");

const TOKEN = "x.e30.y";   // a JWT-shaped token with an empty payload; the SDK only decodes it
const TOKEN_URL = "https://lambda.test/";

/* fetch at the network edge. The Lambda answers `lambda` ({ status, body }); LiveAvatar's session start and stop
   succeed with no LiveKit room and no websocket. */
function stubFetch(lambda = { status: 200, body: { session_id: "s1", session_token: TOKEN } }) {
  const calls = [];
  globalThis.fetch = async (url) => {
    url = String(url);
    calls.push(url);
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (url === TOKEN_URL) return reply(lambda.status, lambda.body);
    if (url.endsWith("/v1/sessions/start")) return reply(200, { code: 1000, data: { session_id: "s1", max_session_duration: 180 } });
    if (url.endsWith("/v1/sessions/stop")) return reply(200, { code: 1000, data: {} });
    throw new Error(`unexpected fetch ${url}`);
  };
  return calls;
}

/* The microphone. Every SDK request for it is counted; `hold` keeps the permission prompt open until released. */
const VoiceChatProto = Object.getPrototypeOf(new SDK.LiveAvatarSession(TOKEN).voiceChat);
function stubMicrophone({ hold = false } = {}) {
  const mic = { asked: 0, release: null };
  VoiceChatProto.start = function () {
    mic.asked++;
    return hold ? new Promise((resolve) => { mic.release = resolve; }) : Promise.resolve();
  };
  return mic;
}

const turn = () => new Promise((resolve) => setImmediate(resolve));
async function until(what, cond) {
  for (let i = 0; i < 500; i++) { if (cond()) return; await turn(); }
  assert.fail(`never happened: ${what}`);
}

// A controller for one page, recording everything it reports.
function page(sessionConfig) {
  const seen = { states: [], status: [], failed: [], connected: 0 };
  const ctl = createAvatarSession({
    video: {},
    request: () => ({ avatar: "ed" }),
    sessionConfig,
    tokenUrl: TOKEN_URL,
    onState: (s) => seen.states.push(s),
    onStatus: (t) => seen.status.push(t),
    onConnected: () => seen.connected++,
    onStartFailed: (err) => seen.failed.push(err),
  });
  return { ctl, seen, last: () => seen.states.at(-1) };
}

const silenceConsole = (t) => { for (const m of ["log", "warn", "error"]) t.mock.method(console, m, () => {}); };

// ── the version ──────────────────────────────────────────────────────────────────────────────────────────────────

test(`the SDK is pinned to exactly ${SDK_VERSION}: package.json, the lockfile, and what is installed`, () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.devDependencies[SDK_PACKAGE], SDK_VERSION, "an exact pin, no range");
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(lock.packages[""].devDependencies[SDK_PACKAGE], SDK_VERSION);
  assert.equal(lock.packages[`node_modules/${SDK_PACKAGE}`].version, SDK_VERSION);
  const installed = JSON.parse(readFileSync(new URL(`../node_modules/${SDK_PACKAGE}/package.json`, import.meta.url), "utf8"));
  assert.equal(installed.version, SDK_VERSION, "node_modules is stale: run npm ci");
});

// ── the names the controller uses ────────────────────────────────────────────────────────────────────────────────

test("every SDK name the pages use exists in 0.0.23 under the same value", () => {
  const entry = readFileSync(new URL("../build/sdk-entry.js", import.meta.url), "utf8");
  const exported = [...entry.match(/export \{([\s\S]*?)\}/)[1].matchAll(/\w+/g)].map((m) => m[0]);
  for (const name of exported) assert.ok(SDK[name], `build/sdk-entry.js re-exports ${name}, which 0.0.23 does not export`);

  const src = ["avatar-session.js", "read.js", "ask.js"].map((f) => readFileSync(new URL(`../src/js/${f}`, import.meta.url), "utf8")).join("\n");
  const used = [...src.matchAll(/\b(SessionEvent|AgentEventsEnum|SessionState|SessionDisconnectReason)\.([A-Z_]+)/g)];
  assert.ok(used.length >= 12, "the scan found the controller's SDK names");
  for (const [, group, member] of used) assert.ok(SDK[group][member], `${group}.${member} is gone in 0.0.23`);

  // The values the Read page's readiness and receipt rules are written against, by name in its comments and logs.
  assert.equal(SDK.SessionEvent.SESSION_STREAM_READY, "session.stream_ready");
  assert.equal(SDK.AgentEventsEnum.AVATAR_SPEAK_STARTED, "avatar.speak_started");
  assert.equal(SDK.AgentEventsEnum.AVATAR_SPEAK_ENDED, "avatar.speak_ended");
  assert.equal(SDK.SessionState.CONNECTED, "CONNECTED");

  for (const method of ["start", "stop", "attach", "repeat", "message", "interrupt", "on"]) {
    assert.equal(typeof SDK.LiveAvatarSession.prototype[method], "function", `LiveAvatarSession.${method}`);
  }
});

// ── the microphone ───────────────────────────────────────────────────────────────────────────────────────────────

test("Read's session never asks for the microphone; Ask's does; the old voiceChat false would", async (t) => {
  silenceConsole(t);
  for (const [name, config, asks] of [
    ["Read", READ_SESSION_CONFIG, 0],
    ["Ask", ASK_SESSION_CONFIG, 1],
    ["voiceChat false, the Read config before this pin", { voiceChat: false }, 1],
  ]) {
    stubFetch();
    const mic = stubMicrophone();
    const s = new SDK.LiveAvatarSession(TOKEN, config);
    await s.start();
    assert.equal(s.state, SDK.SessionState.CONNECTED, `${name}: the session connects`);
    assert.equal(mic.asked, asks, `${name}: microphone requests`);
    await s.stop();
  }
});

test("the pages hand the SDK those configs", () => {
  const read = readFileSync(new URL("../src/js/read.js", import.meta.url), "utf8");
  const ask = readFileSync(new URL("../src/js/ask.js", import.meta.url), "utf8");
  assert.match(read, /sessionConfig: READ_SESSION_CONFIG,/);
  assert.match(ask, /sessionConfig: ASK_SESSION_CONFIG,/);
  assert.doesNotMatch(read + ask, /voiceChat: (true|false)/, "the boolean form is deprecated, and false opens the microphone");
  assert.deepEqual(READ_SESSION_CONFIG, { voiceChat: { autoStart: false } });
  assert.deepEqual(ASK_SESSION_CONFIG, { voiceChat: {} });
});

// ── a start that rejects ─────────────────────────────────────────────────────────────────────────────────────────

test("a start() stopped while it waits on the microphone rejects, and the page gets its failure state and its button back", async (t) => {
  silenceConsole(t);
  stubFetch();
  const mic = stubMicrophone({ hold: true });   // the visitor has not answered the permission prompt
  const { ctl, seen, last } = page(ASK_SESSION_CONFIG);

  const starting = ctl.queueStart();
  await until("the SDK asks for the microphone", () => mic.asked === 1);
  assert.deepEqual(last(), { live: false, busy: true, speaking: false, audible: false }, "connecting: busy");

  windowListeners.pagehide();   // the one stop that reaches the SDK mid-start: 0.0.23 ends the session
  // start() goes on waiting for the microphone (or its 10 s cap), then sees the session ended and rejects.
  mic.release();                // the prompt closes
  await starting;

  assert.equal(seen.failed.length, 1, "onStartFailed once");
  assert.equal(seen.failed[0].fromServer, undefined, "an SDK error, not a Lambda message");
  assert.equal(serverMessage(seen.failed[0]), "", "so none of its text reaches the status line");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false, audible: false }, "the button is released");
  assert.equal(ctl.isBusy(), false);
  assert.equal(ctl.isLive(), false);
  assert.equal(seen.connected, 0);

  // And the next start is an ordinary one.
  stubMicrophone();
  await ctl.queueStart();
  assert.equal(seen.connected, 1, "the second start connects");
  assert.deepEqual(last(), { live: true, busy: false, speaking: false, audible: false });
  await ctl.queueStop("Ended");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false, audible: false });
});

test("a start the Lambda refuses shows the Lambda's own words and releases the button", async (t) => {
  silenceConsole(t);
  const calls = stubFetch({ status: 502, body: { error: "I can't check that script right now. Please try again in a moment." } });
  stubMicrophone();
  const { ctl, seen, last } = page(READ_SESSION_CONFIG);
  await ctl.queueStart();
  assert.equal(seen.failed.length, 1);
  assert.equal(serverMessage(seen.failed[0]), "I can't check that script right now. Please try again in a moment.");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false, audible: false });
  assert.deepEqual(calls, [TOKEN_URL], "no session was started");
});

test("serverMessage shows only what the Lambda wrote", () => {
  assert.equal(serverMessage(Object.assign(new Error("origin not allowed"), { fromServer: true })), "origin not allowed");
  assert.equal(serverMessage(new Error("The session ended while it was starting")), "");
  assert.equal(serverMessage(new TypeError("Failed to fetch")), "");
  assert.equal(serverMessage(undefined), "");
});

test("the page status lines on a failed start carry no raw error text", () => {
  const read = readFileSync(new URL("../src/js/read.js", import.meta.url), "utf8");
  const ask = readFileSync(new URL("../src/js/ask.js", import.meta.url), "utf8");
  for (const [name, src] of [["read.js", read], ["ask.js", ask]]) {
    const line = src.match(/onStartFailed: \(err\) =>[\s\S]*?\),\n/);
    assert.ok(line, `${name} has an onStartFailed`);
    assert.match(line[0], /serverMessage\(err\)/, `${name} goes through serverMessage`);
    assert.doesNotMatch(line[0], /err\.message/, `${name} never prints the error itself`);
  }
});

// ── the microphone prompt left open ──────────────────────────────────────────────────────────────────────────────

test("a microphone prompt left open holds the connect for 10 s at most", async (t) => {
  silenceConsole(t);
  stubFetch();
  const mic = stubMicrophone({ hold: true });   // never answered
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { ctl, seen, last } = page(ASK_SESSION_CONFIG);

  const starting = ctl.queueStart();
  await until("the SDK asks for the microphone", () => mic.asked === 1);
  mock.timers.tick(9_999);
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(seen.connected, 0, "still waiting just short of 10 s");
  mock.timers.tick(1);
  await starting;
  assert.equal(seen.connected, 1, "connected without the microphone at 10 s");
  assert.deepEqual(last(), { live: true, busy: false, speaking: false, audible: false });
  mock.timers.reset();
  await ctl.queueStop("Ended");
});

// ── sound ────────────────────────────────────────────────────────────────────────────────────────────────────────
/* The avatar's voice plays from the stage <video>, which livekit play()s when the stream is ready: seconds after the
   click (moderation and the token come first). A browser that wants the click itself to unlock audio refuses that
   play(), and the avatar speaks into silence. avatar-session.js unlocks audio inside the click, checks playback at
   stream ready, and holds speech behind a "Tap to turn on sound" control for SOUND_WAIT_MS at most. */

const notAllowed = () => Object.assign(new Error("play() failed because the user didn't interact with the document first"), { name: "NotAllowedError" });

// The stage video: play() answers as the browser would; the sound control is inserted after it.
function fakeVideo({ allow = true } = {}) {
  return {
    srcObject: null, muted: false, volume: 1, plays: 0, allow, inserted: null,
    play() { this.plays++; return this.allow ? Promise.resolve() : Promise.reject(notAllowed()); },
    insertAdjacentElement(where, el) { assert.equal(where, "afterend"); this.inserted = el; },
  };
}

// A button as document.createElement makes one, enough for the control: hidden, a click listener, focus.
function stubCreateElement(t) {
  const made = [];
  globalThis.document.createElement = (tag) => {
    const el = { tag, hidden: false, listeners: {}, focused: 0,
      addEventListener(type, fn) { this.listeners[type] = fn; }, focus() { this.focused++; } };
    made.push(el);
    return el;
  };
  t.after(() => { delete globalThis.document.createElement; });
  return made;
}

// An AudioContext that starts suspended, as one made outside a gesture does.
function stubAudioContext(t) {
  const ac = { made: 0, resumed: 0, ticks: 0 };
  globalThis.AudioContext = class {
    constructor() { ac.made++; this.state = "suspended"; this.sampleRate = 48000; this.destination = {}; }
    resume() { ac.resumed++; this.state = "running"; return Promise.resolve(); }
    createBuffer() { return {}; }
    createBufferSource() { return { connect() {}, start() { ac.ticks++; } }; }
  };
  t.after(() => { delete globalThis.AudioContext; });
  return ac;
}

// A controller on a fake stage, connected (Read config: no microphone, no room joined), with the SDK session caught
// so a test can fire its stream_ready the way the SDK does.
async function connectedStage(t, video, extra = {}) {
  silenceConsole(t);
  t.mock.method(console, "info", () => {});
  stubFetch();
  stubMicrophone();
  const start = SDK.LiveAvatarSession.prototype.start;
  let s = null;
  t.mock.method(SDK.LiveAvatarSession.prototype, "start", function (...args) { s = this; return start.apply(this, args); });
  t.mock.method(SDK.LiveAvatarSession.prototype, "attach", () => {});   // no tracks here; the check reads the video
  const seen = { states: [], sound: [], turns: [], opening: [] };
  const ctl = createAvatarSession({
    video, request: () => ({ avatar: "ed" }), sessionConfig: READ_SESSION_CONFIG, tokenUrl: TOKEN_URL,
    onState: (st) => seen.states.push(st), onSound: (st) => seen.sound.push(st),
    onAvatarTurn: (text) => seen.turns.push(text), onOpening: (how) => seen.opening.push(how),
    ...extra,
  });
  await ctl.queueStart();
  assert.equal(ctl.isLive(), true);
  return { ctl, seen, session: () => s, streamReady: () => s.emit(SDK.SessionEvent.SESSION_STREAM_READY) };
}

test("audio is unlocked inside the click: Start, Go and a settings change unlock before anything is awaited", async (t) => {
  silenceConsole(t);
  stubFetch();
  stubMicrophone();
  const ac = stubAudioContext(t);
  const video = fakeVideo();
  const ctl = createAvatarSession({ video, request: () => ({ avatar: "ed" }), sessionConfig: READ_SESSION_CONFIG, tokenUrl: TOKEN_URL });

  const starting = ctl.queueStart();
  // Synchronously, still inside the click: nothing has been awaited yet.
  assert.equal(video.plays, 1, "the stage video was played in the click");
  assert.equal(video.muted, false, "unmuted, so the unlock is for sound");
  assert.equal(ac.made, 1, "an AudioContext was made in the click");
  assert.equal(ac.resumed, 1, "and resumed in the click");
  assert.equal(ac.ticks, 1, "a one-sample silent buffer was started on it");
  await starting;

  const restarting = ctl.queueRestart("Switching");
  assert.equal(ac.resumed, 1, "already running: not resumed again");
  assert.equal(ac.ticks, 2, "but the restart's change handler unlocks again");
  await restarting;
  await ctl.queueStop("Ended");

  // The pages call the queue straight from their handlers, so the unlock is inside the gesture.
  const read = readFileSync(new URL("../src/js/read.js", import.meta.url), "utf8");
  const ask = readFileSync(new URL("../src/js/ask.js", import.meta.url), "utf8");
  const go = read.match(/el\.go\.addEventListener\("click", \(\) => \{[\s\S]*?\n\}\);/);
  assert.ok(go, "read.js has a Go click handler");
  assert.match(go[0], /avatar\.queueStart\(\);/, "Go calls queueStart in its click handler");
  assert.doesNotMatch(go[0], /await|async/, "nothing awaited before it");
  assert.match(ask, /el\.start\.addEventListener\("click", \(\) => avatar\.queueStart\(\)\);/, "Start calls queueStart in its click handler");
});

test("playback on at stream ready: no control, speech goes at once, Ask can send", async (t) => {
  const video = fakeVideo({ allow: true });
  const made = stubCreateElement(t);
  const stage = await connectedStage(t, video);
  assert.equal(await stage.ctl.whenAudible(), "unchecked", "before the stream there is nothing to check");
  stage.streamReady();
  assert.equal(await stage.ctl.whenAudible(), "on");
  assert.equal(stage.ctl.isAudible(), true);
  assert.deepEqual(stage.seen.sound, ["on"]);
  assert.equal(stage.seen.states.at(-1).audible, true, "onState carries audible");
  assert.equal(made.length, 0, "no sound control was made");
  await stage.ctl.queueStop("Ended");
  assert.equal(stage.ctl.isAudible(), false, "audible is per session");
});

test("playback blocked at stream ready: the control shows, speech waits behind the tap, the tap turns sound on", async (t) => {
  const video = fakeVideo({ allow: false });
  const made = stubCreateElement(t);
  const stage = await connectedStage(t, video);
  const startAudio = t.mock.fn(async () => {});
  stage.session().room.startAudio = startAudio;

  stage.streamReady();
  await until("the check reports blocked", () => stage.seen.sound.includes("blocked"));
  assert.equal(made.length, 1, "one control");
  const button = made[0];
  assert.equal(video.inserted, button, "on the stage, after the video");
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, "Tap to turn on sound");
  assert.equal(button.focused, 1, "focused, so a keyboard visitor lands on it");
  assert.equal(stage.ctl.isAudible(), false);

  let said = null;
  stage.ctl.whenAudible().then((r) => { said = r; });
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(said, null, "speech is held while sound is off");

  video.allow = true;            // the browser lets a play() inside the tap through
  const playsBefore = video.plays;
  button.listeners.click();      // the tap
  assert.equal(startAudio.mock.callCount(), 1, "the room's startAudio() is called inside the tap");
  assert.ok(video.plays > playsBefore, "and the stage video is played inside the tap");
  await until("speech is released", () => said !== null);
  assert.equal(said, "on");
  assert.equal(button.hidden, true, "the control goes away");
  assert.deepEqual(stage.seen.sound, ["blocked", "on"]);
  await stage.ctl.queueStop("Ended");
});

test("playback blocked and no tap: speech gives up at 30 s, never later, and a stop lets go at once", async (t) => {
  const video = fakeVideo({ allow: false });
  stubCreateElement(t);
  const stage = await connectedStage(t, video);
  stage.streamReady();
  await until("blocked", () => stage.seen.sound.includes("blocked"));

  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  let said = null;
  stage.ctl.whenAudible().then((r) => { said = r; });
  mock.timers.tick(SOUND_WAIT_MS - 1);
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(said, null, "still waiting just short of 30 s");
  mock.timers.tick(1);
  await until("the wait ends", () => said !== null);
  assert.equal(said, "timeout");
  assert.equal(SOUND_WAIT_MS, 30000);

  let second = null;
  stage.ctl.whenAudible().then((r) => { second = r; });
  mock.timers.reset();
  await stage.ctl.queueStop("Ended");
  await until("the stop releases the wait", () => second !== null);
  assert.equal(second, "ended");
});

test("the pages wait on the sound before speaking and fail where the visitor can see it", () => {
  const read = readFileSync(new URL("../src/js/read.js", import.meta.url), "utf8");
  const ask = readFileSync(new URL("../src/js/ask.js", import.meta.url), "utf8");
  // Read: after the readiness settle and before the first chunk, every read waits on the sound.
  const body = read.slice(read.indexOf("async function readScript"), read.indexOf("for (const chunk of chunks)"));
  assert.ok(body.indexOf("await pause(READY_SETTLE_MS)") < body.indexOf("await avatar.whenAudible(SOUND_WAIT_MS)"), "after the settle");
  assert.match(body, /if \(sound === "timeout"\) \{[\s\S]*?finish\(soundOffMessage\("Go"\)\)/, "a timeout ends the read with a visible line");
  assert.match(read, /if \(state === "blocked"\) setStatus\(SOUND_BLOCKED_STATUS\)/);
  // Ask: the same bound ends the conversation; Send waits for sound.
  assert.match(ask, /avatar\.whenAudible\(SOUND_WAIT_MS\)\.then\(\(sound\) => \{\s*if \(sound === "timeout" && avatar\.isLive\(\)\) avatar\.queueStop\(soundOffMessage\("Start"\)\);/);
  assert.match(ask, /el\.send\.disabled = !live \|\| speaking \|\| !audible;/);
  assert.match(ask, /!avatar\.isAudible\(\)\) return;/);
  assert.equal(soundOffMessage("Go"), "Sound stayed off, so the avatar did not speak. Press Go to try again.");
  assert.equal(SOUND_BLOCKED_STATUS, "Sound is off in this browser. Tap to turn on sound.");
});

test("what the sound check reads from 0.0.23 and livekit-client is there under the same names", async () => {
  const { RoomEvent } = await import("livekit-client");
  assert.equal(RoomEvent.AudioPlaybackStatusChanged, AUDIO_PLAYBACK_CHANGED, "the event avatar-session.js listens for");
  const s = new SDK.LiveAvatarSession(TOKEN, READ_SESSION_CONFIG);
  // room is private in the SDK's typings; the check and the tap read it at run time.
  assert.ok(s.room, "LiveAvatarSession still keeps its livekit Room on .room");
  assert.equal(typeof s.room.canPlaybackAudio, "boolean");
  assert.equal(typeof s.room.startAudio, "function");
  assert.equal(typeof s.room.on, "function");
  const installed = JSON.parse(readFileSync(new URL("../node_modules/livekit-client/package.json", import.meta.url), "utf8"));
  assert.equal(installed.version, "2.26.3", "the livekit-client 0.0.23 brings; recheck the audio path if it moves");
});

// ── the opening (Ask) ────────────────────────────────────────────────────────────────────────────────────────────

/* The server speaks Ask's opening on its own when the session starts (the context's opening_text); SDK 0.0.23 sends
   nothing for it. avatar-session.js makes it heard from its first word. The SDK's speech events are fired here the way
   the SDK fires them (emit on the session); interrupt and repeat are caught on the session, since no room is joined. */

function speech(t, stage) {
  const s = stage.session();
  const sent = { interrupts: 0, repeats: [] };
  t.mock.method(s, "interrupt", () => { sent.interrupts++; });
  t.mock.method(s, "repeat", (text) => { sent.repeats.push(text); return "e1"; });
  return {
    sent,
    started: () => s.emit(SDK.AgentEventsEnum.AVATAR_SPEAK_STARTED, {}),
    ended: () => s.emit(SDK.AgentEventsEnum.AVATAR_SPEAK_ENDED, {}),
    said: (text) => s.emit(SDK.AgentEventsEnum.AVATAR_TRANSCRIPTION, { text }),
  };
}

// The opening's waits are real time (the cut's 800 ms drain): wait on the clock, bounded.
async function within(what, cond, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (cond()) return Date.now() - t0; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`never happened within ${ms} ms: ${what}`);
}

test("Ask's opening line is the context's: avatar-config, the prompt file, and what ask.js hands the session", () => {
  const prompt = readFileSync(new URL("../prompts/ask-ed.txt", import.meta.url), "utf8").split(/\r?\n/);
  assert.equal(prompt[0], "OPENING INTRO");
  assert.equal(ASK_OPENING, prompt[1], "the line LiveAvatar context 430a8177 holds as opening_text");
  const ask = readFileSync(new URL("../src/js/ask.js", import.meta.url), "utf8");
  const read = readFileSync(new URL("../src/js/read.js", import.meta.url), "utf8");
  assert.match(ask, /\r?\n  opening: ASK_OPENING,\r?\n/, "Ask passes its opening");
  assert.doesNotMatch(read, /opening:/, "Read has no opening (no context): nothing is held or respoken there");
});

test("the opening starts after the sound is on: held at volume 0 only until then, heard as the server speaks it", async (t) => {
  const video = fakeVideo({ allow: true });
  stubCreateElement(t);
  const stage = await connectedStage(t, video, { opening: ASK_OPENING });
  const sp = speech(t, stage);
  stage.streamReady();
  assert.equal(video.volume, 0, "held from the attach");
  assert.equal(stage.ctl.isAudible(), false);
  await until("sound on", () => stage.seen.sound.includes("on"));
  assert.equal(video.volume, 1, "lifted as soon as the sound is on");
  assert.deepEqual(stage.seen.opening, ["heard"]);
  assert.equal(stage.ctl.isAudible(), true);
  sp.started();
  sp.said(ASK_OPENING);
  sp.ended();
  assert.equal(sp.sent.interrupts, 0, "nothing cut");
  assert.deepEqual(sp.sent.repeats, [], "nothing spoken again");
  assert.deepEqual(stage.seen.turns, [ASK_OPENING], "its turn is kept");
  await stage.ctl.queueStop("Ended");
});

test("the opening starts before the sound is on: cut, played out at volume 0, then spoken again from its first word", async (t) => {
  const video = fakeVideo({ allow: true });
  stubCreateElement(t);
  const stage = await connectedStage(t, video, { opening: ASK_OPENING });
  const sp = speech(t, stage);
  sp.started();                       // the server's opening, before the page has the stream
  stage.streamReady();
  assert.equal(video.volume, 0, "held");
  await until("the cut", () => sp.sent.interrupts === 1);
  assert.equal(video.volume, 0, "still held while it is speaking");
  assert.equal(stage.ctl.isAudible(), false, "Send stays held");
  sp.said("Hi, I'm Ed's AI ");        // the cut opening's turn
  sp.ended();
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(video.volume, 0, "still held while its last audio plays out");
  assert.deepEqual(sp.sent.repeats, [], "not spoken again yet");
  const waited = await within("spoken again", () => sp.sent.repeats.length === 1);
  assert.ok(waited >= 700, `spoken again only after the cut's last audio has played out (${waited} ms)`);
  assert.deepEqual(sp.sent.repeats, [ASK_OPENING], "the same line, whole");
  assert.equal(video.volume, 1, "the hold is lifted before it is spoken");
  assert.equal(stage.ctl.isAudible(), false, "Send held until the respoken line starts");
  sp.started();
  await within("settled", () => stage.seen.opening.length === 1);
  assert.deepEqual(stage.seen.opening, ["respoken"]);
  sp.said(ASK_OPENING);
  sp.ended();
  assert.equal(stage.ctl.isAudible(), true);
  assert.deepEqual(stage.seen.turns, [ASK_OPENING], "the cut turn is dropped, the respoken one kept");
  await stage.ctl.queueStop("Ended");
});

test("a stop while the unheard opening is being cut: nothing is spoken again and the volume is given back", async (t) => {
  const video = fakeVideo({ allow: true });
  stubCreateElement(t);
  const stage = await connectedStage(t, video, { opening: ASK_OPENING });
  const sp = speech(t, stage);
  sp.started();
  stage.streamReady();
  await until("the cut", () => sp.sent.interrupts === 1);
  await stage.ctl.queueStop("Ended");
  assert.equal(video.volume, 1);
  for (let i = 0; i < 40; i++) await turn();
  assert.deepEqual(sp.sent.repeats, []);
  assert.deepEqual(stage.seen.opening, []);
});

test("Read (no opening): nothing is held, its own speech is not touched", async (t) => {
  const video = fakeVideo({ allow: true });
  stubCreateElement(t);
  const stage = await connectedStage(t, video);
  const sp = speech(t, stage);
  sp.started();
  stage.streamReady();
  assert.equal(video.volume, 1);
  await until("sound on", () => stage.seen.sound.includes("on"));
  sp.said("Good afternoon.");
  sp.ended();
  assert.equal(sp.sent.interrupts, 0);
  assert.deepEqual(sp.sent.repeats, []);
  assert.deepEqual(stage.seen.turns, ["Good afternoon."]);
  assert.equal(stage.ctl.isAudible(), true);
  await stage.ctl.queueStop("Ended");
});
