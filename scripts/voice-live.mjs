// scripts/voice-live.mjs (npm run gate:voice)
//
// The Voice page, run live in a real browser against the built site, with a microphone the test controls. It is
// the deploy gate: amplify.yml runs it after npm run build, and a red run fails the build, so Amplify publishes
// nothing and the live page stays as it was.
//
//   node scripts/voice-live.mjs [--browser chromium|firefox] [--site website] [--runs read,zeros,disable]
//                               [--whisper] [--json] [--debug]
//
// The three runs:
//   read     a real reading (LibriVox, A Tale of Two Cities, chapter 1, public domain; 20 s at 16 kHz in
//            test/fixtures/voice-live/) is recorded for 20 s and stopped: the guard never trips, the capture is
//            non-zero, and the cards populate.
//   zeros    an all-zero input: the page stops itself, says "Your microphone is sending me silence", and does it
//            within the guard's bound, 3 s of capture plus at most one 2048-frame block, and not before.
//   disable  the reading, with track.enabled set to false 5 s in: the page stops itself within a block or one
//            250 ms watch tick, and says the microphone was switched off.
//
// Where the microphone comes from, by browser:
//   chromium  Chromium's fake capture device, fed the fixture WAV (--use-file-for-fake-audio-capture).
//   firefox   Firefox's fake device (media.navigator.streams.fake) for read and disable. It plays a tone, not the
//             reading, so read checks only that the guard does not trip and the capture is non-zero. Firefox's
//             fake device cannot play a file, so zeros uses a synthetic microphone (below) carrying exact zeros.
// There is no webkit: Playwright's WebKit for Windows has no Web Audio at all (AudioContext, AudioWorkletNode,
// OfflineAudioContext and navigator.mediaDevices are all undefined), so the page cannot record in it. Safari is
// covered by test/voice-page.test.mjs (stall, muted, ended, enabled false) and test/voice-capture-worklet.test.mjs.
// The synthetic microphone replaces getUserMedia's answer with a MediaStreamAudioDestinationNode's stream with
// nothing connected to it, so its track carries exact zeros. Everything after getUserMedia is the page's
// own path: the track, the AudioContext, the capture worklet, the guard, the resample and the measurement.
//
// Whisper is off unless --whisper: the server answers 404 for the Whisper worker, so no model is downloaded and the
// gate needs no network beyond the browser install. The page then shows word rate as "not available", which
// is its designed path when Whisper cannot load; every other card is measured.
//
// Instrumentation, injected before the page's own scripts, only watches: it keeps the tracks getUserMedia hands
// over, and counts what the capture worklet posts (frames, non-zero samples, the context's rate).

import http from 'node:http';
import { readFile } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'voice-live');
const READING = path.join(FIXTURES, 'dickens-ttc-ch01-20s.wav');
const ZEROS = path.join(FIXTURES, 'all-zero-1s.wav');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const flag = (name) => process.argv.includes(`--${name}`);
const BROWSER = arg('browser', 'chromium');
if (!['chromium', 'firefox'].includes(BROWSER)) { console.error(`voice-live: --browser chromium or firefox, not ${BROWSER}`); process.exit(2); }
const SITE = path.resolve(ROOT, arg('site', 'website'));
const RUNS = arg('runs', 'read,zeros,disable').split(',');
const WHISPER = flag('whisper');

const RECORD_S = 20;          // the read run records this long, then presses Stop
const DISABLE_AT_S = 5;       // the disable run switches the track off this far in
const MIN_VALUED = 15;        // the read run's cards with a number (21 cards; word rate is "not available" without Whisper)
const BLOCK = 2048;           // the capture worklet's block
const BOUND_S = 3;            // the guard's exact-silence bound (DEAD_SILENCE_SECONDS)
const WATCH_MS = 250;         // the guard's watch tick

// ---------- the site ----------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.wav': 'audio/wav', '.woff2': 'font/woff2' };

function serve() {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (!WHISPER && url.endsWith('/voice-whisper-worker.js')) { res.writeHead(404); res.end(); return; }
    const file = path.join(SITE, url === '/' ? 'index.html' : url);
    if (!file.startsWith(SITE)) { res.writeHead(403); res.end(); return; }
    readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------- the browser ----------

/* Injected before the page's scripts. cfg.synthetic: null (the browser's own getUserMedia) or "zeros". */
function instrument(cfg) {
  window.__tracks = [];
  window.__cap = { rate: null, blocks: 0, frames: 0, nonZero: 0 };
  async function synthetic() {
    const ac = new AudioContext();
    const dest = ac.createMediaStreamDestination();
    // Nothing is connected, so the destination's track carries exact digital silence.
    await ac.resume();
    window.__synthCtx = ac;
    return dest.stream;
  }
  const md = navigator.mediaDevices;
  const real = md.getUserMedia ? md.getUserMedia.bind(md) : null;
  md.getUserMedia = async (constraints) => {
    const stream = cfg.synthetic ? await synthetic() : await real(constraints);
    window.__tracks.push(...stream.getAudioTracks());
    return stream;
  };
  const AWN = window.AudioWorkletNode;
  if (AWN) {
    window.AudioWorkletNode = class extends AWN {
      constructor(ctx, ...rest) {
        super(ctx, ...rest);
        window.__cap.rate = ctx.sampleRate;
        this.port.addEventListener('message', ({ data }) => {
          const c = window.__cap;
          c.blocks++;
          for (let i = 0; i < data.length; i++) if (data[i] !== 0) c.nonZero++;
          c.frames += data.length;
        });
      }
    };
  }
}

function source(browser, run) {
  if (browser === 'chromium') return { synthetic: null, file: run === 'zeros' ? ZEROS : READING };
  return run === 'zeros' ? { synthetic: 'zeros', file: ZEROS } : { synthetic: null, file: READING, tone: true };   // firefox
}

async function launch(browser, src) {
  if (browser === 'chromium') {
    return chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${src.file}`] });
  }
  return firefox.launch({ firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'media.autoplay.default': 0 } });
}

const PAGE_STATE = () => {
  const cards = [...document.querySelectorAll('#cards .card.metric')];
  const t = window.__tracks[0];
  return {
    status: document.getElementById('status').textContent,
    button: document.getElementById('record').textContent,
    results: !document.getElementById('results').hidden,
    cards: cards.length,
    valued: cards.filter((c) => c.classList.contains('metric-value')).length,
    noSpeechCards: cards.filter((c) => /No speech was found/.test(c.textContent)).length,
    noSpeechMessage: !!document.querySelector('#cards .no-speech'),
    picker: !document.getElementById('mic-choice').hidden,
    cap: { ...window.__cap },
    track: t ? { label: t.label, muted: t.muted, enabled: t.enabled, readyState: t.readyState } : null,
    sample: cards.filter((c) => c.classList.contains('metric-value')).slice(0, 3).map((c) => `${c.querySelector('h4').textContent} ${c.querySelector('.metric-value').textContent}`),
  };
};

async function runOne(browserName, run) {
  const src = source(browserName, run);
  const server = await serve();
  const browser = await launch(browserName, src);
  const errors = [];
  try {
    const context = await browser.newContext();
    if (browserName === 'chromium') await context.grantPermissions(['microphone']);
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    if (flag('debug')) page.on('console', (m) => console.log(`        [console ${m.type()}] ${m.text()}`));
    await page.addInitScript(instrument, { synthetic: src.synthetic });
    await page.goto(`http://127.0.0.1:${server.address().port}/voice.html`);
    await page.waitForFunction(() => !document.getElementById('record').disabled);
    await page.click('#record');
    await page.waitForFunction(() => document.getElementById('record').textContent === 'Stop' || /^(Your|No sound|The|This|I could)/.test(document.getElementById('status').textContent), null, { timeout: 15000 });

    const t0 = Date.now();
    let s = await page.evaluate(PAGE_STATE), tripped = null, disabled = null;
    const until = run === 'zeros' ? 10 : run === 'disable' ? DISABLE_AT_S + 5 : RECORD_S;
    while (Date.now() - t0 < until * 1000) {
      if (run === 'disable' && !disabled && Date.now() - t0 >= DISABLE_AT_S * 1000) {
        disabled = { ms: Date.now() - t0, frames: await page.evaluate(() => { window.__tracks[0].enabled = false; return window.__cap.frames; }) };
      }
      s = await page.evaluate(PAGE_STATE);
      if (s.button !== 'Stop') { tripped = { ms: Date.now() - t0, frames: s.cap.frames }; break; }
      await page.waitForTimeout(20);
    }
    if (!tripped) {
      await page.click('#record');
      await page.waitForFunction(() => document.getElementById('record').textContent !== 'Stop' && !/…$/.test(document.getElementById('status').textContent), null, { timeout: 180000 });
      s = await page.evaluate(PAGE_STATE);
    }
    return judge(browserName, run, src, s, tripped, disabled, errors);
  } finally {
    await browser.close();
    server.close();
  }
}

// ---------- the verdicts ----------

function judge(browserName, run, src, s, tripped, disabled, errors) {
  const checks = [];
  const check = (what, ok) => checks.push({ what, ok: !!ok });
  const rate = s.cap.rate;
  if (run === 'read') {
    check('the guard did not trip', !tripped);
    check('the capture is non-zero', s.cap.nonZero > 0);
    if (src.tone) {
      check('the recording finished', /^Done/.test(s.status));
    } else {
      check('the cards populate', s.results && !s.noSpeechMessage && s.noSpeechCards === 0 && s.valued >= MIN_VALUED);
      check('the status says done', s.status === 'Done. Your reading is below.');
    }
  } else if (run === 'zeros') {
    const bound = BOUND_S * rate;
    check('the page stopped itself', !!tripped);
    check('it says the microphone is sending silence', s.status === "Your microphone is sending me silence. Check that the right microphone is selected and that it isn't muted, then try again.");
    check(`within the bound: at least ${bound} frames and under ${bound + BLOCK}`, tripped && s.cap.frames >= bound && s.cap.frames < bound + BLOCK);
    check('every captured sample was exactly 0', s.cap.nonZero === 0);
    check('nothing was measured', !s.results && s.cards === 0);
    // A browser names its microphones only once one has been allowed; a synthetic microphone never asks.
    if (!src.synthetic) check('the microphone picker is offered', s.picker);
  } else if (run === 'disable') {
    check('the page stopped itself after enabled = false', !!tripped && !!disabled && tripped.ms >= disabled.ms);
    check('it says the microphone was switched off', /^Your microphone was switched off for this page, so it is sending me silence\./.test(s.status));
    check(`within one block or one ${WATCH_MS} ms watch tick`, tripped && disabled && (s.cap.frames - disabled.frames <= 2 * BLOCK || tripped.ms - disabled.ms <= WATCH_MS + 100));
    check('it was hearing sound before', s.cap.nonZero > 0);
    check('nothing was measured', !s.results && s.cards === 0);
  }
  check('no page error', errors.length === 0);
  return { browser: browserName, run, mic: src.synthetic ? `synthetic ${src.synthetic}` : src.tone ? 'fake device (tone)' : `fake device (${path.basename(src.file)})`, ok: checks.every((c) => c.ok), checks, tripped, disabled, state: s, errors };
}

// ---------- main ----------

const started = Date.now();
const results = [];
for (const run of RUNS) {
  let r;
  try {
    r = await runOne(BROWSER, run);
  } catch (err) {
    r = { browser: BROWSER, run, ok: false, checks: [{ what: `the run completed (${err.message.split('\n')[0]})`, ok: false }] };
  }
  results.push(r);
  const s = r.state;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${BROWSER} ${run}  [${r.mic || '?'}]`);
  for (const c of r.checks) console.log(`        ${c.ok ? 'ok  ' : 'RED '} ${c.what}`);
  if (s) {
    const at = r.tripped ? `stopped by the page at ${r.tripped.frames} frames (${(r.tripped.frames / s.cap.rate).toFixed(3)} s of capture), ${r.tripped.ms} ms after recording began` : 'stopped by Stop';
    console.log(`        rate ${s.cap.rate} Hz, ${s.cap.nonZero}/${s.cap.frames} samples non-zero; ${at}${r.disabled ? `; enabled = false at ${r.disabled.frames} frames, ${r.disabled.ms} ms` : ''}`);
    console.log(`        status: ${s.status}`);
    if (s.cards) console.log(`        cards ${s.cards}, with a number ${s.valued}: ${s.sample.join('; ')}`);
    if (r.errors.length) console.log(`        page errors: ${r.errors.join(' | ')}`);
  }
  if (flag('json')) console.log(JSON.stringify(r));
}
const red = results.filter((r) => !r.ok).length;
console.log(`\n${BROWSER}: ${results.length - red} of ${results.length} runs green, ${((Date.now() - started) / 1000).toFixed(1)} s wall`);
process.exitCode = red ? 1 : 0;
