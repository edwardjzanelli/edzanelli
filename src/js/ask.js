/* Ask Ed. Spec v1.2 sections 4, 7, 8, 9.
   The page controller: selectors, Start/Stop, the composer, and the transcript. The session itself
   lives in avatar-session.js, which the Read page shares.
   Any selector change while live restarts the session with the new settings. */

import { createAvatarSession, SOUND_WAIT_MS } from "./avatar-session.js";
import { ASK_SESSION_CONFIG, ASK_OPENING, serverMessage, SOUND_BLOCKED_STATUS, soundOffMessage } from "./avatar-config.js";

const LLM_LABELS = { openai: "OpenAI", claude: "Claude", gemini: "Gemini" };

const el = {
  avatar: document.getElementById("avatar"),
  language: document.getElementById("language"),
  llm: document.getElementById("llm"),
  speed: document.getElementById("speed"),
  start: document.getElementById("start"),
  stop: document.getElementById("stop"),
  video: document.getElementById("video"),
  poster: document.getElementById("poster"),
  status: document.getElementById("status"),
  composer: document.getElementById("composer"),
  text: document.getElementById("text"),
  send: document.getElementById("send"),
  transcript: document.getElementById("transcript"),
};

let currentLlm = null; // label for the avatar turns of the live session

// ---------- UI helpers ----------

function setStatus(text) { el.status.textContent = text; }

function setControls({ live, busy, speaking, audible }) {
  el.start.hidden = live;
  el.stop.hidden = !live;
  el.poster.hidden = live;
  el.start.disabled = busy;
  el.stop.disabled = busy;
  // The text box is usable only in a live session; Send is also held while the avatar is talking, and until the
  // voice can be heard (a question sent into blocked playback would be answered into silence).
  el.text.disabled = !live;
  el.send.disabled = !live || speaking || !audible;
}

function addTurn(role, text, label) {
  if (!text || !text.trim()) return;
  const turn = document.createElement("div");
  turn.className = "turn turn-" + role;
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = role === "user" ? "You" : label;
  const body = document.createElement("span");
  body.textContent = text.trim();
  turn.append(who, body);
  el.transcript.appendChild(turn);
  turn.scrollIntoView({ block: "nearest" });
}

function addDivider(text) {
  const d = document.createElement("div");
  d.className = "turn-divider";
  d.textContent = text;
  el.transcript.appendChild(d);
}

function selection() {
  return { avatar: el.avatar.value, language: el.language.value, llm: el.llm.value, speed: Number(el.speed.value) };
}

function describe(sel) {
  return `${el.avatar.options[el.avatar.selectedIndex].text}, ${el.language.options[el.language.selectedIndex].text}, answers by ${LLM_LABELS[sel.llm]}, speed ${sel.speed.toFixed(2)}`;
}

// ---------- session ----------

const avatar = createAvatarSession({
  video: el.video,
  sessionConfig: ASK_SESSION_CONFIG,
  // The server speaks this line on its own when the session starts; avatar-session.js makes sure it is heard from its
  // first word (held until the sound is on, or cut and spoken again).
  opening: ASK_OPENING,
  request: selection,
  onState: setControls,
  onStatus: setStatus,
  onStarting: (sel) => {
    currentLlm = LLM_LABELS[sel.llm];
    addDivider("New conversation: " + describe(sel));
  },
  onConnected: () => setStatus("Listening. Speak, or type below."),
  // Sound blocked at stream ready: the stage shows "Tap to turn on sound". If it is still off after SOUND_WAIT_MS
  // the conversation ends with a visible line rather than go on unheard.
  onStreamReady: () => {
    avatar.whenAudible(SOUND_WAIT_MS).then((sound) => {
      if (sound === "timeout" && avatar.isLive()) avatar.queueStop(soundOffMessage("Start"));
    });
  },
  onSound: (state) => {
    if (state === "blocked") setStatus(SOUND_BLOCKED_STATUS);
    else if (el.status.textContent === SOUND_BLOCKED_STATUS) setStatus("Listening. Speak, or type below.");
  },
  // The Lambda's messages are written for visitors; any other error stays in the console.
  onStartFailed: (err) => setStatus(["The demo is unavailable right now.", serverMessage(err)].filter(Boolean).join(" ")),
  onUserSpeakStarted: () => setStatus("Hearing you"),
  onUserSpeakEnded: () => setStatus("Thinking"),
  onSpeakStarted: () => setStatus("Speaking (" + currentLlm + ")"),
  onSpeakEnded: () => setStatus("Listening"),
  onUserTurn: (text) => addTurn("user", text),
  onAvatarTurn: (text) => addTurn("avatar", text, currentLlm),
});

// ---------- wiring ----------

el.start.addEventListener("click", () => avatar.queueStart());
el.stop.addEventListener("click", () => avatar.queueStop("Ended"));

for (const sel of [el.avatar, el.language, el.llm, el.speed]) {
  sel.addEventListener("change", () => {
    if (!avatar.isLive() && !avatar.isBusy()) return;
    avatar.queueRestart("Switching");
  });
}

el.composer.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = el.text.value.trim();
  if (!text || !avatar.isLive() || avatar.isSpeaking() || !avatar.isAudible()) return;
  // Not added to the transcript here: the SDK echoes typed text back as a user.transcription
  // event, which is what adds the turn (adding it here too printed it twice).
  avatar.message(text);
  el.text.value = "";
});

setControls({ live: false, busy: false, speaking: false, audible: false });
setStatus("");
