/* Shared LiveAvatar session lifecycle for the Ask and Read pages. Spec v1.2 sections 7, 8, 9.

   This module owns the one-session-at-a-time rule and nothing a visitor reads beyond the generic
   connect and disconnect lines: the token call, the start/stop/restart queue, the in-flight start()
   promise, detaching media on stop, and the SDK event wiring. The page controller supplies the
   token request and receives callbacks; it decides what the page looks like and what it says. */

import {
  LiveAvatarSession,
  SessionEvent,
  AgentEventsEnum,
  SessionState,
  SessionDisconnectReason,
} from "./vendor/liveavatar.esm.js";

import { TOKEN_URL } from "./token-url.js";

export { TOKEN_URL };

/* Sound. The avatar's voice plays from the page's <video>: livekit-client attaches the audio track to it and calls
   play() when the stream is ready (SDK attach(), Track.attach() in livekit-client). That is seconds after the visitor's
   click: the Read page waits on moderation and the token first (about 15 s on a slow day), then the room connect.
   Chrome's policy lets that late play() through on a click's sticky activation, but nothing is owed: a browser or a
   policy that needs the click itself to unlock audio refuses it ("could not playback audio", canPlaybackAudio false),
   and the avatar then speaks into silence. So:
     - every start unlocks audio inside the click, before any await (unlockAudio, called by queueStart and
       queueRestart, which the pages call straight from their click and change handlers);
     - when the stream is ready, playback is checked (the element's own play() and the room's canPlaybackAudio);
     - if it is still blocked, a one-tap "Tap to turn on sound" control appears on the stage, and speech waits
       behind it (whenAudible) for SOUND_WAIT_MS at most; the tap calls the room's startAudio() inside its own
       gesture. */
export const SOUND_WAIT_MS = 30000;
const PLAY_CHECK_MS = 5000;   // the element's play() outcome; past this, the room's flag alone decides
// livekit-client's RoomEvent.AudioPlaybackStatusChanged (the bundle does not export livekit's enums; pinned in test).
export const AUDIO_PLAYBACK_CHANGED = "audioPlaybackChanged";

/* The opening (Ask). The page never asks for it: LiveAvatar's agent speaks the context's opening_text by itself once
   the session is running. SDK 0.0.23's start() (lib/index.esm.js:1380-1430) sends nothing that starts or delays it
   (startSession, room connect, waitForRequiredParticipants, the websocket, voice chat), and no command holds it. So it
   can begin before the page has the stream or before playback is on (seen: avatar.speak_started 836 ms before playback
   was confirmed), and its first words are lost. It cannot be held, so the page makes sure it is heard whole:
     - when the stream attaches, the stage's output is held at volume 0 (not muted: muted is what a blocked autoplay
       looks like, and the check reads it);
     - when playback is confirmed on, if the opening has not started, the hold lifts and the opening is heard from its
       first word as the server speaks it;
     - if it has started (its first words went unheard), it is cut: once the session is CONNECTED (interrupt() and
       repeat() throw before that, and the opening and the sound can both come first), interrupt; the hold lifts only
       when it has stopped speaking and its last audio has played out (CUT_DRAIN_MS), never in the middle of it; its
       transcript turn is dropped; and the page speaks the same line (repeat), heard from its first word.
   Until the opening is settled (for a respoken one, until its speak_started) the session reports audible false, so
   Ask's Send stays held and nothing is sent over the top of it. Each wait is bounded: OPENING_WAIT_MS for CONNECTED
   and for the cut opening to stop, RESPOKEN_START_MS for the respoken line to start. */
const OPENING_WAIT_MS = 30000;
const CUT_DRAIN_MS = 800;
const RESPOKEN_START_MS = 5000;

// Resolves true once cond() holds, false at boundMs. Polled: the conditions are the SDK's state and our own flags.
function waitUntil(cond, boundMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (cond()) return resolve(true);
      if (Date.now() - t0 >= boundMs) return resolve(false);
      setTimeout(tick, 50);
    };
    tick();
  });
}

/* POSTs the page's request body to the token Lambda and returns the whole answer, not just the
   token: read mode also reports whether the script was refused and what the avatar should say
   instead. An error carrying a message the Lambda wrote is marked fromServer, so a controller can
   show that text to the visitor verbatim rather than a generic line. */
export async function fetchToken(request, tokenUrl = TOKEN_URL) {
  if (!tokenUrl) throw new Error("token endpoint not configured");
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.session_token) {
    const err = new Error(data.error || `token request failed (${res.status})`);
    err.fromServer = Boolean(data.error);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* Creates the session controller for one page.

   options:
     video            the <video> the stream attaches to
     request          () => the token request body for this start
     sessionConfig    second argument to new LiveAvatarSession (avatar-config.js holds both pages')
     tokenUrl         override for the Lambda URL
     opening          the line the server speaks first on its own (Ask: ASK_OPENING), or null when there is none
                      (Read). With it, the opening is heard from its first word (see "The opening" above).

   callbacks (all optional):
     onState({ live, busy, speaking })   every time any of the three changes
     onStatus(text)                      generic lifecycle lines: connecting, ending, disconnected
     onStarting(request)                 after "Connecting", with the request being used
     onToken(answer)                     the Lambda's whole answer, before the session is built.
                                         Read mode uses it to see a refused script.
     onConnected()                       state reached CONNECTED. Not the same as ready to speak:
                                         the SDK sets it at the end of its start(), which can land
                                         before the avatar's tracks exist. Use onStreamReady for that.
     onStreamReady()                     both the audio and the video track have arrived
     onSessionState(state)               every SESSION_STATE_CHANGED, for logging
     onStartFailed(err)                  the start did not happen, or start() rejected; the controller
                                         writes the status. By then the session is released, busy is
                                         false and onState has reported it, so the page's button is back.
     onDisconnected(reason, message)     the session dropped on its own
     onUserSpeakStarted() / onUserSpeakEnded()
     onSpeakStarted() / onSpeakEnded()   the avatar's speech, server-side timing
     onUserTurn(text) / onAvatarTurn(text)   transcription
     onSound(state)                      "on" or "blocked": playback was checked at stream ready, or the
                                         visitor's tap turned it on. While blocked the stage shows the
                                         "Tap to turn on sound" control; the page says so in its status.
     onOpening(how)                      the opening was settled: "heard" (it starts with the sound on) or
                                         "respoken" (it started unheard, was cut and is spoken again)

   onState also carries audible: true once playback is known to be on for the live session (and, with an opening,
   once the opening is settled). */
export function createAvatarSession(options) {
  const {
    video,
    request,
    sessionConfig = {},
    tokenUrl = TOKEN_URL,
    onState = () => {},
    onStatus = () => {},
    onStarting = () => {},
    onToken = () => {},
    onConnected = () => {},
    onStreamReady = () => {},
    onSessionState = () => {},
    onStartFailed = () => {},
    onDisconnected = () => {},
    onUserSpeakStarted = () => {},
    onUserSpeakEnded = () => {},
    onSpeakStarted = () => {},
    onSpeakEnded = () => {},
    onUserTurn = () => {},
    onAvatarTurn = () => {},
    onSound = () => {},
    opening = null,
    onOpening = () => {},
  } = options;

  let session = null;      // the live LiveAvatarSession, or null
  let startPromise = null; // the in-flight s.start(), so stop() can wait for it before stopping
  let busy = false;        // true while starting or stopping
  let speaking = false;    // true between avatar.speak_started and avatar.speak_ended
  let audio = "unknown";   // the live session's playback: "unknown" until checked, then "on" or "blocked"
  let audioCheck = null;   // the session whose playback check is running
  let audioWaiters = [];   // whenAudible() calls waiting on the check or on the tap
  let soundButton = null;  // the "Tap to turn on sound" control, made the first time it is needed
  let unlockContext = null; // the AudioContext the click resumes
  // The opening, per session.
  let held = false;          // the stage's output is held at volume 0
  let pending = false;       // the opening is not settled yet: the session is not reported audible
  let firstSpeech = "none";  // the session's first avatar utterance: "none" yet, "heard", or "unheard"
  let settling = false;      // the unheard opening is being cut and spoken again
  let dropTurn = false;      // drop the cut opening's transcript turn (until the spoken-again one starts)

  // Every start, stop and restart runs through this queue, one at a time, so a selector change
  // during a connect can never leave two sessions alive.
  let queue = Promise.resolve();
  let restartQueued = false;

  function enqueue(fn) {
    queue = queue.then(fn, fn);
    return queue;
  }

  // live is passed rather than derived: stop() reports the live controls while it is tearing down,
  // after it has already released the session.
  function emit(live) {
    onState({ live, busy, speaking, audible: live && audio === "on" && !pending });
  }

  function holdOutput(on) {
    held = on;
    try { video.volume = on ? 0 : 1; } catch { /* an element without volume */ }
  }

  // Stream ready, with an opening: hold the output until the sound is on (see "The opening" above).
  function holdForOpening() {
    if (!opening || audio === "on" || firstSpeech === "heard") return;
    holdOutput(true);
    pending = true;
  }

  // avatar.speak_started: was the session's first utterance heard from its first word? Only if playback was on (and
  // the opening settled) when it started.
  function noteSpeechStart(s) {
    if (session !== s) return;
    if (firstSpeech === "none") {
      firstSpeech = audio === "on" && !pending ? "heard" : "unheard";
      if (firstSpeech === "unheard" && opening) {
        dropTurn = true;
        console.info(`[audio] the avatar started speaking before the sound was on (playback ${audio})`);
      }
    } else if (settling) {
      dropTurn = false;   // the opening, spoken again: its turn is the one to keep
    }
  }

  // Playback is on: settle the opening (see "The opening" above). Runs once per session.
  async function settleOpening(s) {
    if (!pending || settling || session !== s) return;
    if (firstSpeech !== "unheard") {
      holdOutput(false);
      pending = false;
      emit(true);
      console.info("[audio] opening heard: the sound was on before it started");
      onOpening("heard");
      return;
    }
    settling = true;
    const gone = () => session !== s;
    await waitUntil(() => gone() || s.state === SessionState.CONNECTED, OPENING_WAIT_MS);
    if (gone()) return;
    if (speaking) {
      try { s.interrupt(); } catch (err) { console.warn("interrupt failed", err); }
      await waitUntil(() => gone() || !speaking, OPENING_WAIT_MS);
      // The cut's last audio still arrives after its speak_ended (seen: a loud block 70 ms after it); let it play out
      // at volume 0. The respoken line cannot start before it is sent, so this costs it nothing.
      await waitUntil(gone, CUT_DRAIN_MS);
      if (gone()) return;
    }
    holdOutput(false);
    console.info("[audio] opening started before the sound was on: cut, spoken again");
    send("repeat", opening);
    await waitUntil(() => gone() || speaking, RESPOKEN_START_MS);
    if (gone()) return;
    pending = false;
    emit(true);
    onOpening("respoken");
  }

  /* Inside the click, before any await: resume an AudioContext with a one-sample silent buffer (what unlocks Web
     Audio where that is per gesture), and play() the stage's <video>, which is the element the voice will come out
     of (what unlocks it where the policy is per element). The video has no stream yet, so its play() stays pending;
     in every real-browser run (Chromium 159, default policy and --autoplay-policy=user-gesture-required, 2026-12-21)
     it then resolved, unmuted, when livekit attached the stream, together with livekit's own play() calls. A browser
     that rejects it instead (an abort on the new source) is caught and swallowed: the check at stream ready decides. */
  function unlockAudio() {
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (AC) {
        if (!unlockContext || unlockContext.state === "closed") unlockContext = new AC();
        if (unlockContext.state === "suspended") unlockContext.resume().catch(() => {});
        const tick = unlockContext.createBufferSource();
        tick.buffer = unlockContext.createBuffer(1, 1, unlockContext.sampleRate);
        tick.connect(unlockContext.destination);
        tick.start(0);
      }
    } catch (err) { console.warn("[audio] unlock (AudioContext) failed", err); }
    if (typeof video.play === "function" && !video.srcObject) {
      video.muted = false;
      try { const p = video.play(); if (p && typeof p.catch === "function") p.catch(() => {}); }
      catch { /* an older play() that throws instead of rejecting */ }
    }
  }

  function settleAudio(result) {
    const waiters = audioWaiters;
    audioWaiters = [];
    for (const w of waiters) w(result);
  }

  function setAudio(state, s) {
    if (session !== s) return;
    const was = audio;
    audio = state;
    if (soundButton) soundButton.hidden = state !== "blocked";
    if (state === "blocked" && was !== "blocked") showSoundButton();
    if (state === "on") settleAudio("on");
    if (state !== was) { emit(true); onSound(state); }
    if (state === "on") settleOpening(s);
  }

  // The stream is attached: did the voice get to play? The element's own play() answers for the element (a
  // refusal is NotAllowedError, and livekit mutes the element to keep the video going); the room's
  // canPlaybackAudio answers for its AudioContext. Either one blocked is blocked.
  async function checkAudio(s) {
    audioCheck = s;
    let refused = false;
    if (typeof video.play === "function") {
      refused = await Promise.race([
        Promise.resolve().then(() => video.play()).then(() => false, (e) => Boolean(e) && e.name === "NotAllowedError"),
        new Promise((resolve) => setTimeout(() => resolve(false), PLAY_CHECK_MS)),
      ]);
    }
    if (audioCheck === s) audioCheck = null;
    if (session !== s) return;
    const room = s.room;
    const canPlaybackAudio = room ? room.canPlaybackAudio : undefined;
    const blocked = refused || video.muted === true || canPlaybackAudio === false;
    console.info(`[audio] ${blocked ? "blocked" : "on"}: canPlaybackAudio ${canPlaybackAudio}, video ${refused ? "refused" : "played"}${video.muted ? ", muted" : ""}`);
    setAudio(blocked ? "blocked" : "on", s);
  }

  function showSoundButton() {
    if (!soundButton && typeof document.createElement === "function" && typeof video.insertAdjacentElement === "function") {
      soundButton = document.createElement("button");
      soundButton.type = "button";
      soundButton.id = "sound-on";
      soundButton.className = "sound-on";
      soundButton.textContent = "Tap to turn on sound";
      soundButton.addEventListener("click", turnOnSound);
      video.insertAdjacentElement("afterend", soundButton);
    }
    if (soundButton) { soundButton.hidden = false; soundButton.focus?.(); }
  }

  // The tap. Everything that needs the gesture happens before the first await: the room's startAudio() resumes its
  // AudioContext and plays every element it attached, unmuted; the stage video is played unmuted too.
  function turnOnSound() {
    const s = session;
    if (!s) return;
    unlockAudio();
    const tries = [];
    video.muted = false;
    try { tries.push(video.play()); } catch (err) { tries.push(Promise.reject(err)); }
    const room = s.room;
    if (room && typeof room.startAudio === "function") {
      try { tries.push(room.startAudio()); } catch (err) { tries.push(Promise.reject(err)); }
    }
    Promise.allSettled(tries).then(() => { if (session === s) checkAudio(s); });
  }

  // Per session, on the way in and on the way out.
  function resetAudio() {
    audio = "unknown";
    audioCheck = null;
    if (soundButton) soundButton.hidden = true;
    settleAudio("ended");
    if (held) holdOutput(false);
    pending = false;
    firstSpeech = "none";
    settling = false;
    dropTurn = false;
  }

  function detach() {
    video.srcObject = null;
    // The SDK attaches audio to media elements it creates; make sure none survive a stop.
    for (const m of document.querySelectorAll("audio, video")) {
      if (m !== video && m.srcObject) { m.srcObject = null; m.remove(); }
    }
  }

  function wire(s) {
    s.on(SessionEvent.SESSION_STREAM_READY, () => {
      holdForOpening();   // before the attach plays the stream, and again after (in case attach sets a volume)
      s.attach(video);
      if (held) holdOutput(true);
      checkAudio(s);   // starts before onStreamReady, so a whenAudible() from there waits on its answer
      onStreamReady();
    });

    // livekit reports playback turning on or off later in the session (a refused play(), a startAudio()).
    const room = s.room;
    if (room && typeof room.on === "function") {
      room.on(AUDIO_PLAYBACK_CHANGED, (ok) => {
        if (session !== s || audioCheck === s || audio === "unknown") return;
        console.info(`[audio] audio-playback-status ${ok}: canPlaybackAudio ${room.canPlaybackAudio}`);
        setAudio(ok && !video.muted ? "on" : "blocked", s);
      });
    }

    s.on(SessionEvent.SESSION_STATE_CHANGED, (state) => {
      onSessionState(state);
      if (state === SessionState.CONNECTED) {
        busy = false;
        emit(true);
        onConnected();
      }
    });

    s.on(SessionEvent.SESSION_DISCONNECTED, (why) => {
      if (session !== s) return; // we already stopped it
      session = null;
      startPromise = null;
      busy = false;
      speaking = false;
      resetAudio();
      detach();
      emit(false);
      const message =
        why === SessionDisconnectReason.SESSION_START_FAILED ? "The avatar could not start. Try again."
        : why === SessionDisconnectReason.SERVER_INITIATED ? "The session ended (three-minute limit)."
        : "Disconnected.";
      onStatus(message);
      onDisconnected(why, message);
    });

    s.on(AgentEventsEnum.USER_SPEAK_STARTED, () => onUserSpeakStarted());
    s.on(AgentEventsEnum.USER_SPEAK_ENDED, () => onUserSpeakEnded());
    s.on(AgentEventsEnum.AVATAR_SPEAK_STARTED, () => {
      noteSpeechStart(s);
      speaking = true; emit(true); onSpeakStarted();
    });
    s.on(AgentEventsEnum.AVATAR_SPEAK_ENDED, () => {
      speaking = false; emit(true); onSpeakEnded();
    });

    s.on(AgentEventsEnum.USER_TRANSCRIPTION, (e) => onUserTurn(e.text));
    s.on(AgentEventsEnum.AVATAR_TRANSCRIPTION, (e) => {
      if (dropTurn) { dropTurn = false; console.info("[audio] the cut opening's transcript turn is dropped"); return; }
      onAvatarTurn(e.text);
    });
  }

  async function start() {
    if (busy || session) return;
    busy = true;
    // Per-session state, cleared on the way in as well as on the way out: a start must never
    // inherit anything from the session before it, whatever path ended that one.
    speaking = false;
    startPromise = null;
    resetAudio();
    const req = request();
    emit(false);
    onStatus("Connecting");
    onStarting(req);

    try {
      const answer = await fetchToken(req, tokenUrl);
      onToken(answer);
      const s = new LiveAvatarSession(answer.session_token, sessionConfig);
      wire(s);
      session = s;
      startPromise = s.start();
      await startPromise;
      startPromise = null;
      // stream_ready attaches the video; state CONNECTED flips the controls.
    } catch (err) {
      /* A failed connect, whatever failed: the token call, LiveAvatar's session start, or (SDK 0.0.23, new since
         our previous pin) a start() that rejects because the session ended or was stopped while it waited on the
         microphone.
         SESSION_DISCONNECTED may already have run for this session; either way the page gets its normal
         failure state with the button released, and the error goes to the console, not the page. */
      console.error("start failed", err);
      session = null;
      startPromise = null;
      busy = false;
      emit(false);
      onStartFailed(err);
    }
  }

  async function stop(reason) {
    if (!session) return;
    const s = session;
    session = null;
    busy = true;
    speaking = false;
    resetAudio();
    emit(true);
    onStatus(reason || "Ending");
    /* Wait for an in-flight start() first. The queue already runs this after start() has settled, so this is a
       guard rather than a path. On SDK 0.0.23 stop() does end a start() that is waiting on the microphone (that
       start() rejects), but before that point (the token and room connect) it is still ignored, so stopping
       early would leave the session running. */
    if (startPromise) { try { await startPromise; } catch { /* start already reported */ } startPromise = null; }
    try { await s.stop(); } catch (err) { console.warn("stop error", err); }
    detach();
    busy = false;
    emit(false);
    onStatus(reason || "Ended");
  }

  function send(method, text) {
    if (!session) return false;
    try { session[method](text); return true; }
    catch (err) { console.warn(method + " failed", err); return false; }
  }

  window.addEventListener("pagehide", () => { if (session) session.stop().catch(() => {}); });

  return {
    // Called straight from the page's click handler (Go, Start): audio is unlocked here, synchronously, while the
    // click's activation is live, before the queue or the token call awaits anything.
    queueStart() {
      unlockAudio();
      return enqueue(start);
    },
    queueStop: (reason) => enqueue(() => stop(reason)),

    // A settings change while live: stop, then start again with whatever the selectors now say.
    // A second change while the restart is still queued does not queue another; the queued restart
    // reads the selectors when it runs. The change handler is a user gesture too, so it unlocks audio as well.
    queueRestart(reason) {
      unlockAudio();
      if (restartQueued) return queue;
      restartQueued = true;
      return enqueue(async () => {
        restartQueued = false;
        await stop(reason);
        await start();
      });
    },

    // Send to the agent, which answers. The Ask page's composer.
    message: (text) => send("message", text),
    // Speak this text verbatim, no LLM in the path. The Read page.
    repeat: (text) => send("repeat", text),

    // Cut off whatever the avatar is saying now. The SDK throws if the session is not connected,
    // so this is a no-op unless there is something to interrupt.
    interrupt() {
      if (!session) return false;
      try { session.interrupt(); return true; }
      catch (err) { console.warn("interrupt failed", err); return false; }
    },

    /* Speech waits here. Resolves "on" once playback is on (at once if it already is), "unchecked" if there is no
       stream to check (stream_ready never came, so there is nothing to wait for and the caller goes by its own
       readiness rule), "timeout" if the check or the visitor's tap has not turned it on within boundMs, and "ended"
       if the session ends first. Never waits past boundMs. */
    whenAudible(boundMs = SOUND_WAIT_MS) {
      if (!session) return Promise.resolve("ended");
      if (audio === "on") return Promise.resolve("on");
      if (audio === "unknown" && audioCheck !== session) return Promise.resolve("unchecked");
      return new Promise((resolve) => {
        const done = (result) => {
          clearTimeout(timer);
          audioWaiters = audioWaiters.filter((w) => w !== done);
          resolve(result);
        };
        const timer = setTimeout(() => done("timeout"), boundMs);
        audioWaiters.push(done);
      });
    },

    isLive: () => session !== null,
    isAudible: () => session !== null && audio === "on" && !pending,
    isBusy: () => busy,
    isSpeaking: () => speaking,
  };
}
