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
     - a microphone prompt left open does not hold the connect: start() goes on after 10 s. */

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
// With a window present livekit-client takes this for a browser and reads navigator (Node 20 has none).
if (typeof globalThis.navigator === "undefined") globalThis.navigator = { userAgent: "node" };
const windowListeners = {};
globalThis.window = { addEventListener: (type, fn) => { windowListeners[type] = fn; } };
globalThis.document = { querySelectorAll: () => [] };

const SDK = await import(SDK_URL);
const { createAvatarSession } = await import("../src/js/avatar-session.js");
const { ASK_SESSION_CONFIG, READ_SESSION_CONFIG, serverMessage } = await import("../src/js/avatar-config.js");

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
  assert.deepEqual(last(), { live: false, busy: true, speaking: false }, "connecting: busy");

  windowListeners.pagehide();   // the one stop that reaches the SDK mid-start: 0.0.23 ends the session
  // start() goes on waiting for the microphone (or its 10 s cap), then sees the session ended and rejects.
  mic.release();                // the prompt closes
  await starting;

  assert.equal(seen.failed.length, 1, "onStartFailed once");
  assert.equal(seen.failed[0].fromServer, undefined, "an SDK error, not a Lambda message");
  assert.equal(serverMessage(seen.failed[0]), "", "so none of its text reaches the status line");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false }, "the button is released");
  assert.equal(ctl.isBusy(), false);
  assert.equal(ctl.isLive(), false);
  assert.equal(seen.connected, 0);

  // And the next start is an ordinary one.
  stubMicrophone();
  await ctl.queueStart();
  assert.equal(seen.connected, 1, "the second start connects");
  assert.deepEqual(last(), { live: true, busy: false, speaking: false });
  await ctl.queueStop("Ended");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false });
});

test("a start the Lambda refuses shows the Lambda's own words and releases the button", async (t) => {
  silenceConsole(t);
  const calls = stubFetch({ status: 502, body: { error: "I can't check that script right now. Please try again in a moment." } });
  stubMicrophone();
  const { ctl, seen, last } = page(READ_SESSION_CONFIG);
  await ctl.queueStart();
  assert.equal(seen.failed.length, 1);
  assert.equal(serverMessage(seen.failed[0]), "I can't check that script right now. Please try again in a moment.");
  assert.deepEqual(last(), { live: false, busy: false, speaking: false });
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
  assert.deepEqual(last(), { live: true, busy: false, speaking: false });
  mock.timers.reset();
  await ctl.queueStop("Ended");
});
