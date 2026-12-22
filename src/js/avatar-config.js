/* The two avatar pages' LiveAvatarSession configs, and what a failed start says. Pure: no SDK, no DOM, so the
   tests import it as it is shipped. SDK @heygen/liveavatar-web-sdk 0.0.23 (pinned exactly in package.json).

   voiceChat is an object on 0.0.23; the boolean form is deprecated. A plain `false` no longer keeps the
   microphone shut: the SDK reads `voiceChat?.autoStart`, which is undefined on a boolean, and starts voice chat.
   The Read page must never ask for the microphone, so it says so the way 0.0.23 reads it. */

// Ask: voice chat starts when the session connects, microphone on and unmuted (0.0.23's default for {}).
// If the visitor leaves the permission prompt open, start() stops waiting after 10 s and connects without it.
export const ASK_SESSION_CONFIG = { voiceChat: {} };

// Read: the avatar only speaks. autoStart false is what stops the SDK opening the microphone at all.
export const READ_SESSION_CONFIG = { voiceChat: { autoStart: false } };

/* The text of a failed start, for a page's status line. A start fails when the token Lambda refuses or cannot be
   reached, when LiveAvatar refuses the session, or, on 0.0.23, when the session ends while start() is still
   waiting on the microphone (start() then rejects). Only the Lambda's own messages are written for visitors, so
   only those are shown; anything else (an SDK or network error) leaves just the page's own line, never the raw
   error text. The error itself goes to the console. */
export function serverMessage(err) {
  return err && err.fromServer && typeof err.message === "string" ? err.message.trim() : "";
}

/* Sound (avatar-session.js). While the browser still blocks playback when the stream is ready, the stage shows
   "Tap to turn on sound" and the status line says why; nothing is said until the tap. If sound is still off after
   SOUND_WAIT_MS, the session ends with soundOffMessage, naming the page's own button. */
export const SOUND_BLOCKED_STATUS = "Sound is off in this browser. Tap to turn on sound.";
export const soundOffMessage = (button) => `Sound stayed off, so the avatar did not speak. Press ${button} to try again.`;

/* Ask's opening line, word for word what LiveAvatar context 430a8177 (lambda/session-token/config.json context_id)
   holds as opening_text, and prompts/ask-ed.txt under OPENING INTRO (a test pins the two). The server speaks it on
   its own when the session starts; when that start is not heard, avatar-session.js cuts it and the page speaks this
   line again with the sound on. Change it in all three places together. */
export const ASK_OPENING = "Hi, I'm Ed's AI avatar. Ask me anything, or ask about Ed's experience and what he has built.";
