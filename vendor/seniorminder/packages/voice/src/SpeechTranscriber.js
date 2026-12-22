// ==================================================
// 📄 src/voice/SpeechTranscriber.js
// ==================================================
// Uses @xenova/transformers to run Whisper entirely in JavaScript
// Model is loaded once and kept in memory for fast subsequent calls
//
// Performance:
//   First call:  ~3-5s (download + load model)
//   Each call:   ~1-2s (inference only)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { AppLogger } from '@seniorminder/logger';
import { decodeWav } from '@seniorminder/common/WavDecoder';
import { resolveWhisperModel } from '@seniorminder/device';

/**
 * ══ r338-a item 5 — THE WHISPER SESSIONS RAN WITH ONNX RUNTIME'S MEMORY ARENA ON (prod1 2026-12-18) ═══════════════════════
 * prod1's second reader (the listener-ear child, Xenova/whisper-base.en) was ready at ~495 MB, past 1300 MB ~40 s later,
 * and recycled "with nothing pending" ~every 40 s, its V8 heap ~18-30 MB and external ~50 MB (twice 466 MB, RSS 1714 MB).
 * MEASURED on the desk with the same model (temp probes, r338-a report): ready 464 MB; the FIRST ENCODER RUN takes RSS
 * to 1322 MB and the second peaks at 1713 MB; the ~20 decoder steps after it add nothing; after it ~700 MB stays resident
 * for the life of the process, with external back at ~100 MB and a forced GC changing nothing. That 700 MB is ONNX
 * Runtime's CPU memory ARENA: it keeps the largest blocks the 30 s encoder ever needed. The encoder session alone,
 * loaded from its file: arena ON 1172 MB after the first run, arena OFF 489 MB, flat over runs.
 *
 * Why the arena was on: this file passed `session_options` to `pipeline()`, and @xenova/transformers 2.17.2 drops them
 * (models.js constructSession: `InferenceSession.create(buffer, { executionProviders })`); and onnxruntime-node 1.14
 * IGNORES every session option when a model is created from a BUFFER — the native buffer path never parses them
 * (measured: the encoder from its buffer with enableCpuMemArena:false is 1171 MB, the same as the default; from its
 * path 488 MB; an executionProviders entry 'wasm' is accepted from a buffer and refused from a path, so nothing at all
 * is read there). Options merged into a buffer create are therefore not enough.
 *
 * THE FIX, at the one site every Whisper session is made: installWhisperSessionOptions wraps InferenceSession.create;
 * a create from a buffer whose bytes are a model file in a registered onnx directory (the pipeline's own cache, byte for
 * byte) is made FROM THAT FILE'S PATH, with WHISPER_SESSION_OPTIONS (arena OFF, memory pattern OFF) and the 'cpu'
 * provider only, so ONNX Runtime reads them. A buffer that matches no file is created as before and said loudly.
 *
 * THE COST, measured on the desk: a decode is slower with the arena off (the encoder's working blocks are allocated
 * fresh each run: encoder alone 1.15 s → 1.65 s; 120 whisper-base decodes 2.6 s → 3.9 s each). The arena off for the
 * encoder alone (decoder on) bought no speed back (3.5 s) and kept 240 MB more, so every session runs with it off.
 */
export const WHISPER_SESSION_OPTIONS = Object.freeze({
    enableCpuMemArena: false,
    enableMemPattern: false,
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
    logVerbosityLevel: 0,
});

const _whisperOnnxDirs = new Set();
/** The onnx directory of a model this process loads (the pipeline's cache); buffers are matched against its files. */
export function registerWhisperOnnxDir(dir) { if (dir) _whisperOnnxDirs.add(path.resolve(dir)); }

/**
 * The model file holding exactly these bytes, in one of `dirs`, or null. Size first, then every byte. Never throws.
 * @param {Uint8Array} bytes
 */
export function whisperModelFileForBuffer(bytes, dirs = _whisperOnnxDirs, fsImpl = fs) {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return null;
    const want = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const d of dirs) {
        let names = [];
        try { names = fsImpl.readdirSync(d).filter((n) => n.endsWith('.onnx')); } catch { continue; }
        for (const n of names) {
            const p = path.join(d, n);
            try {
                if (fsImpl.statSync(p).size !== bytes.byteLength) continue;
                if (Buffer.compare(fsImpl.readFileSync(p), want) === 0) return p;
            } catch { /* unreadable: not this one */ }
        }
    }
    return null;
}

/**
 * Wrap `InferenceSession.create` so every Whisper session is made from its FILE with `opts` (onnxruntime-node 1.14
 * reads no option from a buffer). The caller's executionProviders keep only 'cpu' (the path parser refuses 'wasm').
 * Idempotent: a second install on the same class is a no-op. Returns true when the wrap is in place.
 * @param {{create: Function}} InferenceSession
 * @param {object} [opts]
 * @param {{resolve?: Function, log?: Function}} [o]
 */
export function installWhisperSessionOptions(InferenceSession, opts = WHISPER_SESSION_OPTIONS, { resolve = (b) => whisperModelFileForBuffer(b), log = null } = {}) {
    if (!InferenceSession || typeof InferenceSession.create !== 'function') return false;
    if (InferenceSession.create.__smWhisperOptions) return true;
    const orig = InferenceSession.create.bind(InferenceSession);
    const say = (m) => { try { log?.(m); } catch { /* a log never stops a session */ } };
    const wrapped = (arg0, arg1, arg2, arg3) => {
        // create(path|Uint8Array, options) or create(arrayBuffer, byteOffset, byteLength, options)
        const ranged = typeof arg1 === 'number';
        const callerOpts = (ranged ? arg3 : arg1) || {};
        let file = typeof arg0 === 'string' ? arg0 : null;
        if (!file) {
            const bytes = arg0 instanceof Uint8Array ? arg0
                : arg0 instanceof ArrayBuffer ? new Uint8Array(arg0, ranged ? arg1 : 0, ranged && typeof arg2 === 'number' ? arg2 : undefined) : null;
            file = bytes ? resolve(bytes) : null;
            if (!file) say(`[whisper-session] a model buffer (${bytes?.byteLength ?? '?'} bytes) matches no file in the registered onnx directories — created from the buffer: ONNX Runtime defaults apply (arena ON)`);
        }
        if (file) {
            const eps = (callerOpts.executionProviders || []).filter((e) => (typeof e === 'string' ? e : e?.name) === 'cpu');
            const o = opts;
            say(`[whisper-session] ${path.basename(file)} created from its file: arena ${o.enableCpuMemArena === false ? 'OFF' : 'ON'}, memory pattern ${o.enableMemPattern === false ? 'OFF' : 'ON'}`);
            return orig(file, { ...o, ...callerOpts, executionProviders: eps.length ? eps : ['cpu'] });
        }
        if (ranged) return orig(arg0, arg1, arg2, { ...opts, ...callerOpts });
        return orig(arg0, { ...opts, ...callerOpts });
    };
    wrapped.__smWhisperOptions = opts;
    InferenceSession.create = wrapped;
    return true;
}

/**
 * r305-a round 2, item 7 (Ed 2026-11-25) — the Whisper files a quantized pipeline loaded: <cacheDir>/<modelId>/onnx/*_quantized.onnx
 * (transformers.js reads the quantized encoder and merged decoder when quantized: true). Reads the directory; never throws.
 * @returns {{modelId: string, dir: string, files: string[]}}
 */
export function describeLoadedWhisperModel(cacheDir, modelId) {
    const dir = path.join(String(cacheDir || ''), String(modelId || ''), 'onnx');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /_quantized\.onnx$/.test(f)).sort(); } catch { files = []; }
    return { modelId: String(modelId || ''), dir, files };
}

const MODULE_NAME = 'SpeechTranscriber';

// ══ WHERE WHISPER'S MODEL LIVES, AND WHY IT USED TO DEPEND ON WHO LAUNCHED THE PROCESS ══════════════
//
// This file set `env.cacheDir = process.env.TRANSFORMERS_CACHE || './.cache/transformers'` — a
// RELATIVE path, resolved against the working directory of whatever process happened to construct a
// transcriber. So the cache followed the launcher, and every launcher got its own.
//
// ⚠ MEASURED ON THIS CHECKOUT, 2026-09-21. Four caches, in four directories, holding the same two
// models between them:
//
//     .cache/transformers                        117 MB   (scripts run from the repo root)
//     packages/electron-app/.cache/transformers  1.2 GB   (the app — see the unit's WorkingDirectory)
//     packages/orchestrator/.cache/transformers  117 MB
//     packages/dev-tools/.cache/transformers     117 MB
//
// ⚠ AND ON A PI THE APP'S IS NOT THE REPO ROOT'S. installer/pi/config/seniorminder.service sets
// `WorkingDirectory=/home/seniorminder/seniorminder/packages/electron-app`, and ProcessTranscriber
// forks its child with no `cwd` option, so the child inherits it. Both the main process and the
// transcription child therefore resolve
//
//     /home/seniorminder/seniorminder/packages/electron-app/.cache/transformers
//
// while anything a person runs from `~/seniorminder` — the installer, a warm script, a bench —
// resolves `/home/seniorminder/seniorminder/.cache/transformers`. A warm that filled the second one
// would leave the app looking at the first, and the device would still download the model the first
// time it needed it. That is the whole reason this function exists.
//
// ── THE RULE ───────────────────────────────────────────────────────────────────────────────────────
//   1. TRANSFORMERS_CACHE wins, always. An operator who names a directory gets that directory.
//   2. Otherwise the CANONICAL directory is the repository root's `.cache/transformers`, so every
//      process in the tree agrees regardless of where it was started from.
//   3. ⚠ BUT A DEVICE MUST NEVER RE-DOWNLOAD BECAUSE THIS PATH MOVED. dev1 and Richard's box already
//      hold their model under the app's own cwd. So when the model being asked for ALREADY EXISTS in
//      one of the known directories, that directory is ADOPTED and nothing is fetched. A new Pi has
//      none of them and gets the canonical one; an existing box keeps what it has, and — the part
//      that matters — the app and the warm script now agree about WHICH, because they both ask here.
//
// ⚠ AND IF THE REPOSITORY ROOT CANNOT BE IDENTIFIED, THE OLD BEHAVIOUR IS WHAT HAPPENS. A packaged
// build (asar) has no repo root above this file; there, and anywhere else this is not a checkout, the
// answer is the cwd-relative path it has always been. This changes the shipping path, not every path.

/** The known places a transformers cache can already exist, in preference order. */
function _cacheCandidates(root, cwd) {
    const out = [];
    if (root) {
        out.push(path.join(root, '.cache', 'transformers'));
        // The Pi's live one: the unit's WorkingDirectory.
        out.push(path.join(root, 'packages', 'electron-app', '.cache', 'transformers'));
    }
    // Whatever THIS process's cwd is — today's behaviour, and what every legacy box has.
    out.push(path.resolve(cwd, '.cache', 'transformers'));
    return [...new Set(out)];
}

/** The repository root above this file, or null when there is no checkout above it (a packaged app). */
export function transformersRepoRoot(here = path.dirname(fileURLToPath(import.meta.url))) {
    // src → voice → packages → root
    const candidate = path.resolve(here, '..', '..', '..');
    try {
        if (fs.existsSync(path.join(candidate, 'package.json'))
            && fs.existsSync(path.join(candidate, 'packages'))) return candidate;
    } catch { /* an unreadable parent is the same as no root */ }
    return null;
}

/**
 * PURE-ish (reads the filesystem, writes nothing): the directory @xenova/transformers should cache in.
 *
 * @param {string|null} modelId  e.g. 'Xenova/whisper-tiny.en'. When given, a directory that ALREADY
 *   holds this model is preferred over the canonical one, so moving the default cannot cost a device a
 *   re-download. When null, the canonical directory is returned without looking at the disk.
 * @param {{cwd?: string, env?: object, root?: string|null}} [o]
 * @returns {{dir: string, why: string, adopted: boolean}}
 */
export function resolveTransformersCacheDir(modelId = null, o = {}) {
    const cwd = o.cwd || process.cwd();
    const env = o.env || process.env;
    const root = o.root !== undefined ? o.root : transformersRepoRoot();

    if (env.TRANSFORMERS_CACHE) {
        return { dir: path.resolve(env.TRANSFORMERS_CACHE), why: 'TRANSFORMERS_CACHE is set', adopted: false };
    }
    if (!root) {
        // No checkout above this file — a packaged build. Exactly what it did before.
        return { dir: path.resolve(cwd, '.cache', 'transformers'),
            why: 'no repository root above this file; cwd-relative, as before', adopted: false };
    }
    const canonical = path.join(root, '.cache', 'transformers');
    if (modelId) {
        for (const dir of _cacheCandidates(root, cwd)) {
            let has = false;
            try { has = fs.existsSync(path.join(dir, ...modelId.split('/'))); } catch { has = false; }
            if (!has) continue;
            return {
                dir,
                why: dir === canonical
                    ? `the repository root's cache already holds ${modelId}`
                    : `ADOPTED an existing cache that already holds ${modelId} — moving the default must `
                        + 'never cost a device a re-download',
                adopted: dir !== canonical,
            };
        }
    }
    return { dir: canonical, why: "the repository root's cache", adopted: false };
}

/** @private a file's relative path → size, for every file under `dir`. */
function _fileSizes(dir) {
    const out = new Map();
    const walk = (d, rel) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name); const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(p, r); else out.set(r, fs.statSync(p).size);
        }
    };
    walk(dir, '');
    return out;
}

/** The marker an old cache keeps when something had to stay in it, so a re-run that has nothing to move is silent. */
export const TRANSFORMERS_CACHE_CONVERGED_MARKER = '.converged-to-repo-root';

/**
 * ══ r286-a — THE OLD electron-app CACHE CONVERGES ON THE CANONICAL ONE, ONCE, AT BOOT ═══════════════════════════════
 * Devices whose unit ran from packages/electron-app hold `packages/electron-app/.cache/transformers`; the canonical cache
 * is `<repo root>/.cache/transformers` (resolveTransformersCacheDir), which only ADOPTED the old one model by model. This
 * moves each model the canonical cache lacks (a rename on the same disk, a copy then delete across disks); a model both
 * hold with the same files and sizes is deleted from the old cache; one that differs is left where it is and named. The
 * old directory is removed when empty, else marked. SAFE TO RE-RUN: no old cache, or a marked one with nothing left to
 * move, is a silent no-op — so the move is logged once. A rename another process won (ENOENT) counts as moved.
 * Never throws; TRANSFORMERS_CACHE set or no repository root (a packaged build) does nothing.
 * @param {{root?: string|null, env?: object, log?: (level: string, msg: string) => void}} [o]
 * @returns {{acted: boolean, moved: string[], dropped: string[], kept: string[], why: string}}
 */
export function convergeTransformersCache(o = {}) {
    const env = o.env || process.env;
    const root = o.root !== undefined ? o.root : transformersRepoRoot();
    const log = o.log || ((level, msg) => AppLogger[level](MODULE_NAME, 'convergeTransformersCache', msg));
    const none = (why) => ({ acted: false, moved: [], dropped: [], kept: [], why });
    if (env.TRANSFORMERS_CACHE) return none('TRANSFORMERS_CACHE is set');
    if (!root) return none('no repository root (a packaged build)');
    const oldDir = path.join(root, 'packages', 'electron-app', '.cache', 'transformers');
    const canon = path.join(root, '.cache', 'transformers');
    try {
        if (!fs.existsSync(oldDir)) return none('no old cache');
        // A model is an <org>/<name> directory (Xenova/whisper-tiny.en); anything else at the top is moved as one entry.
        const entries = [];
        for (const top of fs.readdirSync(oldDir, { withFileTypes: true })) {
            if (top.name === TRANSFORMERS_CACHE_CONVERGED_MARKER) continue;
            if (top.isDirectory()) {
                const subs = fs.readdirSync(path.join(oldDir, top.name), { withFileTypes: true }).filter((s) => s.isDirectory());
                if (subs.length) { for (const s of subs) entries.push(`${top.name}/${s.name}`); continue; }
            }
            entries.push(top.name);
        }
        const marked = fs.existsSync(path.join(oldDir, TRANSFORMERS_CACHE_CONVERGED_MARKER));
        const moved = [], dropped = [], kept = [];
        for (const rel of entries) {
            const from = path.join(oldDir, ...rel.split('/'));
            const to = path.join(canon, ...rel.split('/'));
            if (!fs.existsSync(from)) continue;
            if (!fs.existsSync(to)) {
                fs.mkdirSync(path.dirname(to), { recursive: true });
                try { fs.renameSync(from, to); }
                catch (e) {
                    if (e?.code === 'ENOENT') { moved.push(rel); continue; }   // another process moved it first
                    if (e?.code !== 'EXDEV') throw e;
                    fs.cpSync(from, to, { recursive: true }); fs.rmSync(from, { recursive: true, force: true });
                }
                moved.push(rel);
                continue;
            }
            const a = fs.statSync(from).isDirectory() ? _fileSizes(from) : new Map([['', fs.statSync(from).size]]);
            const b = fs.statSync(to).isDirectory() ? _fileSizes(to) : new Map([['', fs.statSync(to).size]]);
            const same = a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
            if (same) { fs.rmSync(from, { recursive: true, force: true }); dropped.push(rel); } else kept.push(rel);
        }
        // Empty <org> directories, then the old cache itself.
        for (const top of fs.readdirSync(oldDir, { withFileTypes: true })) {
            const p = path.join(oldDir, top.name);
            if (top.isDirectory() && fs.readdirSync(p).length === 0) fs.rmdirSync(p);
        }
        const left = fs.readdirSync(oldDir).filter((n) => n !== TRANSFORMERS_CACHE_CONVERGED_MARKER);
        if (left.length === 0) fs.rmSync(oldDir, { recursive: true, force: true });
        else if (!marked) fs.writeFileSync(path.join(oldDir, TRANSFORMERS_CACHE_CONVERGED_MARKER), `${new Date().toISOString()}\n`);
        const acted = moved.length + dropped.length > 0 || (!marked && kept.length > 0);
        if (acted) {
            log(kept.length ? 'warn' : 'info',
                `[whisper-cache] CONVERGED the old cache ${oldDir} on ${canon} (r286-a): moved [${moved.join(', ')}], `
                + `dropped identical copies [${dropped.join(', ')}]`
                + (kept.length ? `, KEPT in the old cache because the canonical copy differs [${kept.join(', ')}]` : '')
                + (left.length === 0 ? '; the old cache is gone.' : '; the old cache is marked, and a re-run is silent.'));
        }
        return { acted, moved, dropped, kept, why: acted ? 'converged' : 'nothing left to move' };
    } catch (e) {
        log('warn', `[whisper-cache] could not converge the old cache ${oldDir} on ${canon} (non-fatal; the resolver still `
            + `adopts it model by model): ${e?.message ?? e}`);
        return none(`failed: ${e?.message ?? e}`);
    }
}

/** Once per process: the boot's one convergence (SpeechTranscriber.initialize calls it before the cache is resolved). */
let _convergedThisProcess = false;
export function convergeTransformersCacheOnce(o = {}) {
    if (_convergedThisProcess) return null;
    _convergedThisProcess = true;
    return convergeTransformersCache(o);
}

export class SpeechTranscriber {
    // Provider identifier for database storage
    static PROVIDER = 'Whisper';
    
    // Track active instances to prevent conflicts
    static activeInstance = null;

    /**
     * Resolve the Whisper model id and language from options/env — the single source of
     * truth shared by the constructor and any caller that needs to record what actually
     * ran (e.g. ParallelRecorder's stored transcription metadata). English selects the
     * faster `.en` (English-only) model; any other language selects the multilingual one.
     *
     * @param {Object} [options={}]
     * @param {string} [options.model]    - Model size; defaults to the device-class resolver
     *   (resolveWhisperModel: env override → Pi=tiny / desktop=base). Not the old flat 'tiny'.
     * @param {string} [options.language] - Language code; defaults to LANGUAGE, then 'en' (lower-cased).
     * @returns {{ modelName: string, language: string, modelId: string, isEnglishOnly: boolean }}
     */
    static resolveConfig(options = {}) {
        // WHISPER_MODEL is a device-class default (Pi=tiny, desktop=base) resolved in ONE place
        // (@seniorminder/device). An explicit env override still wins inside resolveWhisperModel.
        const modelName = options.model || resolveWhisperModel();
        const language = (options.language || process.env.LANGUAGE || 'en').toLowerCase();
        const modelId = language === 'en'
            ? `Xenova/whisper-${modelName}.en`
            : `Xenova/whisper-${modelName}`;
        return { modelName, language, modelId, isEnglishOnly: modelId.endsWith('.en') };
    }

    /**
     * @param {Object} [options={}]
     * @param {string} [options.model]    - Whisper model size: `'tiny'`, `'base'`, `'small'`,
     *                                      `'medium'`, or `'large'`.  Defaults to the
     *                                      `WHISPER_MODEL` env var, then `'tiny'`.
     *                                      The `.en` English-only variant is automatically
     *                                      selected when `language` is `'en'` for faster
     *                                      inference.
     * @param {string} [options.language] - BCP-47 language code (lower-cased).  Defaults to
     *                                      the `LANGUAGE` env var, then `'en'`.  Non-English
     *                                      values select the multilingual model variant.
     *
     * Construction is synchronous and lightweight — the ONNX model is NOT loaded here.
     * Call `initialize()` (or let `transcribe()` call it lazily) to load the pipeline.
     */
    constructor(options = {}) {
        const METHOD_NAME = 'constructor';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'SpeechTranscriber initializing...');
        
        // Model options - tiny.en is fastest for English. Resolution lives in the static
        // resolveConfig() so other callers (e.g. ParallelRecorder) derive the same values.
        const { modelName, language, modelId, isEnglishOnly } = SpeechTranscriber.resolveConfig(options);
        this.modelName = modelName;
        this.language = language;
        this.modelId = modelId;

        // English-only (.en) models have NO multilingual/task token set. Forcing
        // { language, task } on them makes the decoder emit empty/garbage on
        // borderline-short clips. Track it so transcribe() omits those options for
        // .en and passes them only for the multilingual variants (non-English LANGUAGE).
        this.isEnglishOnly = isEnglishOnly;

        // Pipeline state
        this.pipeline = null;
        this.isLoading = false;
        this.loadPromise = null;
        this.isDisposed = false;
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 
            `Whisper config: model=${this.modelId}`);
    }

    /**
     * Initialize the transcription pipeline (loads model)
     * Call this during app startup to preload the model
     */
    async initialize() {
        const METHOD_NAME = 'initialize';
        
        if (this.isDisposed) {
            throw new Error('Cannot initialize disposed SpeechTranscriber');
        }
        
        if (this.pipeline) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Pipeline already initialized');
            return;
        }
        
        if (this.isLoading) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Pipeline already loading, waiting...');
            return this.loadPromise;
        }
        
        // Check if another instance is active
        if (SpeechTranscriber.activeInstance && SpeechTranscriber.activeInstance !== this) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 
                'Another SpeechTranscriber instance is active - disposing it first');
            await SpeechTranscriber.activeInstance.dispose();
        }
        
        this.isLoading = true;
        
        this.loadPromise = (async () => {
            const startTime = Date.now();
            AppLogger.info(MODULE_NAME, METHOD_NAME, 
                `Loading Whisper model: ${this.modelId}...`);
            
            try {
                // Dynamic import required: @xenova/transformers is an optional heavy ML
                // dependency with ESM-only characteristics that cause issues when imported
                // at the module level in Electron/Node. Also gracefully handles the case
                // where the package is not installed.
                const { pipeline, env } = await import('@xenova/transformers');

                // Initialize onnx object if it doesn't exist
                env.onnx = env.onnx || {};
                env.onnx.logLevel = 'error';

                env.onnx.wasm = env.onnx.wasm || {};
                env.onnx.wasm.proxy = false;

                // Configure cache directory — ONE resolution, shared with the warm script and the
                // readiness check, so the directory the app reads is the directory they fill. See
                // resolveTransformersCacheDir above for what it used to do and why four caches existed.
                convergeTransformersCacheOnce();   // r286-a — the old electron-app cache moves to the canonical one, once
                const _cache = resolveTransformersCacheDir(this.modelId);
                env.cacheDir = _cache.dir;
                AppLogger.info(MODULE_NAME, 'initialize',
                    `[whisper-cache] ${env.cacheDir} — ${_cache.why}`);

                // r338-a item 5 — every Whisper session is made from its FILE with WHISPER_SESSION_OPTIONS (arena OFF):
                // transformers.js 2.17.2 drops `session_options` and onnxruntime-node 1.14 reads none from a buffer.
                try {
                    registerWhisperOnnxDir(path.join(env.cacheDir, this.modelId, 'onnx'));
                    const ortMod = await import('onnxruntime-node');
                    const ort = ortMod.default ?? ortMod;
                    const ok = installWhisperSessionOptions(ort?.InferenceSession, WHISPER_SESSION_OPTIONS,
                        { log: (m) => AppLogger.info(MODULE_NAME, 'initialize', m) });
                    if (!ok) AppLogger.warn(MODULE_NAME, 'initialize', '[whisper-session] onnxruntime-node InferenceSession not found — ONNX Runtime defaults apply (arena ON)');
                } catch (e) {
                    AppLogger.warn(MODULE_NAME, 'initialize', `[whisper-session] could not install the session options: ${e?.message ?? e} — ONNX Runtime defaults apply (arena ON)`);
                }

                // Disable remote model loading after first download (optional)
                // env.allowRemoteModels = true;

                // Create the ASR pipeline
                this.pipeline = await pipeline(
                    'automatic-speech-recognition',
                    this.modelId,
                    {
                        // Use quantized model for speed
                        quantized: true,
                        // r338-a: no `session_options` here — transformers.js 2.17.2 ignores them. The sessions are made
                        // from their files with WHISPER_SESSION_OPTIONS by the InferenceSession.create wrap above.
                    }
                );

                // r305-a round 2, item 7 — the files this pipeline actually loaded (quantized: true reads the
                // *_quantized.onnx of the model's onnx/ directory under the cache), for the reader's boot line.
                this.loadedModel = describeLoadedWhisperModel(env.cacheDir, this.modelId);

                // Mark this as the active instance
                SpeechTranscriber.activeInstance = this;

                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                AppLogger.info(MODULE_NAME, METHOD_NAME, 
                    `✅ Whisper model loaded in ${elapsed}s`);
                
            } catch (error) {
                AppLogger.error(MODULE_NAME, METHOD_NAME, 
                    `Failed to load Whisper model: ${error.message}`);
                throw error;
            } finally {
                this.isLoading = false;
            }
        })();
        
        return this.loadPromise;
    }

    /**
     * Check if model is loaded and ready
     */
    isReady() {
        return this.pipeline !== null && !this.isDisposed;
    }

    /**
     * Transcribe an audio file
     * @param {string} audioFile - Path to audio file (wav, mp3, etc.)
     * @returns {Object} - { transcription, text, words, confidence, isValid }
     */
    async transcribe(audioFile) {
        const METHOD_NAME = 'transcribe';
        
        if (this.isDisposed) {
            throw new Error('Cannot transcribe with disposed SpeechTranscriber');
        }
        
        // Ensure pipeline is loaded
        if (!this.pipeline) {
            await this.initialize();
        }
        
        // Validate file exists
        if (!fs.existsSync(audioFile)) {
            throw new Error(`Audio file not found: ${audioFile}`);
        }
        
        const fileStats = fs.statSync(audioFile);
        if (fileStats.size === 0) {
            throw new Error('Audio file is empty');
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 
            `Transcribing: ${path.basename(audioFile)} (${(fileStats.size / 1024).toFixed(1)} KB)`);
        
        const startTime = Date.now();
        
        try {
            // Read audio file and convert to format pipeline expects
            const audioData = await this._loadAudioFile(audioFile);
            
            // ---- TEMP instrumentation: transcription empty-on-first-attempt ----
            // Distinguishes the two live hypotheses for "full file in, empty text out":
            //   (H1) audio reaching Whisper is silent/near-zero despite a full sample
            //        count → loss is in capture/decode/denoise (rms≈0 here).
            //   (H2) audio is healthy (rms normal) yet Whisper returns "" → inference
            //        layer: either a concurrent call on the shared, non-reentrant
            //        pipeline (inFlight>1 below) or a transformers first-call quirk.
            // The static counters are shared across ALL SpeechTranscriber instances
            // (state.transcriber + any wake-word/listener instance), so an overlap from
            // a second instance on the same ONNX backend is caught too.
            let maxAmp = 0, sumSq = 0;
            for (let i = 0; i < audioData.length; i++) {
                const a = audioData[i];
                sumSq += a * a;
                const aa = a < 0 ? -a : a;
                if (aa > maxAmp) maxAmp = aa;
            }
            const rms = audioData.length ? Math.sqrt(sumSq / audioData.length) : 0;
            const onDiskBytes = fs.existsSync(audioFile) ? fs.statSync(audioFile).size : 0;
            SpeechTranscriber._callSeq = (SpeechTranscriber._callSeq || 0) + 1;
            const callId = SpeechTranscriber._callSeq;
            SpeechTranscriber._inFlight = (SpeechTranscriber._inFlight || 0) + 1;
            AppLogger.info(MODULE_NAME, METHOD_NAME,
                `🎙️ Pipeline START call=${callId} inFlight=${SpeechTranscriber._inFlight} ` +
                `samples=${audioData.length} maxAmp=${maxAmp.toFixed(4)} rms=${rms.toFixed(5)} ` +
                `onDiskBytes=${onDiskBytes} file=${path.basename(audioFile)}`);

            // Trim LEADING bit-exact-zero samples before inference. The Pi's PipeWire AEC
            // intermittently prepends a flat run of === 0 samples (~300ms–1s of digital
            // silence emitted post-playback, source node still RUNNING) ahead of real speech.
            // Whisper hallucinates or returns "" on a long leading flat-zero run followed by
            // speech (we've seen maxAmp=0.65 speech return "" then transcribe on retry).
            // Exact-zero comparison ONLY (=== 0): real/quiet speech is never bit-exact zero,
            // so this never eats audio. Leading only — trailing silence is covered by the pad
            // below. If the whole buffer is bit-exact zero, leave it intact so the existing
            // empty/hallucination handling still fires normally. Use slice() (not subarray)
            // so the result is a fresh 0-offset Float32Array — guaranteeing whatever reaches
            // this.pipeline can't expose the original buffer's trimmed leading bytes via
            // .buffer to transformers/onnx (the long-clip branch passes trimmedAudio directly;
            // the pad branch's .set() copies regardless).
            let trimmedAudio = audioData;
            let leadingZeros = 0;
            while (leadingZeros < audioData.length && audioData[leadingZeros] === 0) leadingZeros++;
            if (leadingZeros > 0 && leadingZeros < audioData.length) {
                trimmedAudio = audioData.slice(leadingZeros);
                AppLogger.info(MODULE_NAME, METHOD_NAME,
                    `🔇 Trimmed ${leadingZeros} leading bit-exact-zero samples (${(leadingZeros / 16000 * 1000).toFixed(0)}ms) before Whisper for call=${callId}`);
            }

            // Pad short clips with trailing silence before inference. Whisper drops
            // short, healthy-amplitude utterances (a ~2.3s "yes I did", samples≈36800,
            // rms≈0.026 → ""), while longer clips transcribe fine — a known too-short-
            // input failure mode, not a silence/amplitude problem. Padding to a stable
            // ~5s with zeros gives the encoder enough context without altering the
            // spoken content. The pipeline call passes only {language, task} — no
            // chunk_length_s / no_speech_threshold gate is set that we could be tripping —
            // so length is the lever. Longer clips are passed through untouched.
            // Operates on the leading-zero-trimmed clip, so a trimmed clip still gets padded.
            const MIN_PIPELINE_SAMPLES = 80000; // 5s @ 16kHz
            let pipelineAudio = trimmedAudio;
            if (trimmedAudio.length < MIN_PIPELINE_SAMPLES) {
                pipelineAudio = new Float32Array(MIN_PIPELINE_SAMPLES); // zero-filled
                pipelineAudio.set(trimmedAudio);
                AppLogger.info(MODULE_NAME, METHOD_NAME,
                    `🎙️ Padded short clip ${trimmedAudio.length} → ${pipelineAudio.length} samples (trailing silence) for call=${callId}`);
            }

            // Build pipeline options. CRITICAL: whisper-*.en models are English-only and have
            // no multilingual/task tokens — forcing { language, task } on them makes the decoder
            // return "" on borderline-short clips (confirmed: same clip → "" with these options,
            // correct text without). So pass language/task ONLY for the multilingual variants
            // (selected when LANGUAGE is non-English); omit entirely for .en, which infers English
            // with no prefix. The trim/pad transform above was exonerated — params were the cause.
            let pipelineOptions = {};
            if (!this.isEnglishOnly) {
                // Map app language code (en/es/it) to Whisper language name; default 'english'.
                // Use the constructor-resolved `this.language`, NOT a fresh process.env read,
                // so model selection and the per-utterance language token never disagree.
                const whisperLanguage = {
                    en: 'english',
                    es: 'spanish',
                    it: 'italian',
                }[this.language] || 'english';
                pipelineOptions = { language: whisperLanguage, task: 'transcribe' };
            }

            let result;
            try {
                result = await this.pipeline(pipelineAudio, pipelineOptions);
            } finally {
                SpeechTranscriber._inFlight = Math.max(0, (SpeechTranscriber._inFlight || 1) - 1);
                AppLogger.info(MODULE_NAME, METHOD_NAME,
                    `🎙️ Pipeline END   call=${callId} inFlight=${SpeechTranscriber._inFlight} ` +
                    `text="${(result?.text || '').trim().slice(0, 80)}"`);
            }

            const elapsed = Date.now() - startTime;
            
            // Extract transcription text
            const transcription = (result.text || '').trim();
            
            // Extract words with timestamps if available
            const words = this._extractWords(result);
            
            // Calculate confidence from chunks if available
            const confidence = this._calculateConfidence(result);
            
            AppLogger.info(MODULE_NAME, METHOD_NAME, 
                `Transcribed (${elapsed}ms): "${transcription}"`);
            
            // Validate and return with metadata
            return this.validateTranscriptionResult({
                transcription,
                words,
                confidence,
                model: this.modelName,
                provider: SpeechTranscriber.PROVIDER,
                processingDurationMs: elapsed
            });
            
        } catch (error) {
            AppLogger.error(MODULE_NAME, METHOD_NAME, 
                `Transcription failed: ${error.message}`);
            
            return {
                transcription: '',
                text: '',
                words: [],
                confidence: 0.0,
                isValid: false,
                model: this.modelName,
                provider: SpeechTranscriber.PROVIDER,
                processingDurationMs: null
            };
        }
    }

    /**
     * Load a WAV file from disk and convert it to a normalized Float32Array suitable
     * for the `@xenova/transformers` ASR pipeline.
     *
     * Processing steps:
     *   1. Read raw bytes and validate the RIFF/WAVE header.
     *   2-3. Decode through the one WAV decoder (@seniorminder/common/WavDecoder): the sample format
     *      comes from the header — 16-bit PCM and 32-bit float alike (an enrollment take is float;
     *      it used to be cast to Int16 and reach Whisper as noise), channels averaged to mono.
     *   4. Resample to 16 000 Hz via `_resample()` if the source sample rate differs.
     *
     * This method intentionally avoids the `wavefile` npm package due to compatibility
     * issues in the Electron/Node ESM environment.
     *
     * @param {string} audioFile - Absolute path to a WAV file (PCM or float; WavDecoder).
     * @returns {Promise<Float32Array>} Audio samples at 16 000 Hz, mono, in [-1, 1].
     * @throws {Error} If the file is not a valid WAV, has no `data` chunk, or cannot
     *                 be read from disk.
     * @private
     */
    async _loadAudioFile(audioFile) {
        const METHOD_NAME = '_loadAudioFile';
        
        // The one WAV decoder: the sample format from the header, never assumed.
        const { samples: audioData, sampleRate, channels: numChannels, format } = decodeWav(fs.readFileSync(audioFile));
        AppLogger.debug(MODULE_NAME, METHOD_NAME,
            `WAV: ${sampleRate}Hz, ${format}, ${numChannels}ch`);
        
        // Compute max amplitude with a loop to avoid spreading thousands of args
        // into Math.max (which blows the stack on long audio).
        let maxAmp = 0;
        for (let i = 0; i < audioData.length; i++) {
            const a = audioData[i] < 0 ? -audioData[i] : audioData[i];
            if (a > maxAmp) maxAmp = a;
        }
        AppLogger.debug(MODULE_NAME, METHOD_NAME,
            `Audio: ${audioData.length} samples, max amplitude: ${maxAmp.toFixed(4)}`);
        
        // Resample to 16kHz if needed
        if (sampleRate !== 16000) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 
                `Resampling from ${sampleRate}Hz to 16000Hz`);
            return this._resample(audioData, sampleRate, 16000);
        }
        
        return audioData;
    }
    
    /**
     * Resample a Float32Array from one sample rate to another using linear interpolation.
     *
     * Used to convert recordings captured at rates other than 16 000 Hz (e.g. 44 100 Hz
     * from some microphone drivers) into the format required by the Whisper pipeline.
     * Linear interpolation is chosen for simplicity and speed; it introduces minor
     * high-frequency aliasing that is acceptable for speech recognition purposes.
     *
     * Returns the original array unchanged when `fromRate === toRate`.
     *
     * @param {Float32Array} audioData - Source audio samples.
     * @param {number}       fromRate  - Source sample rate in Hz.
     * @param {number}       toRate    - Target sample rate in Hz.
     * @returns {Float32Array} Resampled audio at `toRate`.
     * @private
     */
    _resample(audioData, fromRate, toRate) {
        const METHOD_NAME = '_resample';
        
        if (fromRate === toRate) {
            return audioData;
        }
        
        const ratio = fromRate / toRate;
        const newLength = Math.round(audioData.length / ratio);
        const resampled = new Float32Array(newLength);
        
        for (let i = 0; i < newLength; i++) {
            const srcIndex = i * ratio;
            const srcIndexFloor = Math.floor(srcIndex);
            const srcIndexCeil = Math.min(srcIndexFloor + 1, audioData.length - 1);
            const t = srcIndex - srcIndexFloor;
            
            // Linear interpolation
            resampled[i] = audioData[srcIndexFloor] * (1 - t) + audioData[srcIndexCeil] * t;
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 
            `Resampled ${fromRate}Hz → ${toRate}Hz (${audioData.length} → ${newLength} samples)`);
        
        return resampled;
    }

    /**
     * Extract words with timing from result
     * @private
     */
    _extractWords(result) {
        const words = [];
        
        // Check for chunks (word-level timestamps)
        if (result.chunks && Array.isArray(result.chunks)) {
            for (const chunk of result.chunks) {
                if (chunk.text && chunk.timestamp) {
                    words.push({
                        word: chunk.text.trim(),
                        start: chunk.timestamp[0] || 0,
                        end: chunk.timestamp[1] || 0,
                        probability: 0.95  // transformers.js doesn't provide per-word probability
                    });
                }
            }
        }
        
        return words;
    }

    /**
     * Calculate overall confidence
     * @private
     */
    _calculateConfidence(result) {
        // transformers.js doesn't provide confidence scores directly
        // If we have chunks with text, assume reasonable confidence
        if (result.chunks && result.chunks.length > 0) {
            return 0.85;
        }
        if (result.text && result.text.trim().length > 0) {
            return 0.80;
        }
        return 0.0;
    }

    /**
     * Validate and clean transcription results
     */
    validateTranscriptionResult(result) {
        const METHOD_NAME = 'validateTranscriptionResult';
        
        if (!result) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'Null transcription result');
            return {
                transcription: '',
                text: '',
                words: [],
                confidence: 0.0,
                isValid: false,
                model: null,
                provider: null,
                processingDurationMs: null
            };
        }
        
        // Clean up transcription text
        let cleanTranscription = (result.transcription || '').trim();
        
        // Check for whisper hallucination patterns
        const hallucinations = [
            /^(the and for are but not you all|thank you for watching|thanks for watching)/i,
            /^\s*\.\s*$/,
            /^[^\w]*$/,
            /^[^a-zA-Z0-9]*$/,
            /^\[BLANK_AUDIO\]$/i,
            /(.{10,})\1{3,}/i
        ];
        
        const isHallucination = hallucinations.some(pattern => pattern.test(cleanTranscription));
        // ── T145 (Ed's ruling, dev1 2026-09-01) — CARRY THE REJECTION, DO NOT ONLY LOG IT ────────────
        // This WARN is written INSIDE the transcription child, and ProcessTranscriber's message handler
        // forwards only 'ready', 'transcript' and 'error' — no logs at all. So from the parent's side,
        // and from every log file the operator has, "Whisper returned nothing" and "Whisper returned a
        // hallucination we blanked" are THE SAME OBSERVATION. Twice on 09-01 a cry vanished with no
        // transcript and the answer was unreachable by construction, not by omission. The reason now
        // rides on the result, so the window log can say which happened.
        const rejected = isHallucination ? 'hallucination' : null;
        const rejectedText = isHallucination ? cleanTranscription : null;
        if (isHallucination) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 
                `Detected Whisper hallucination: "${cleanTranscription}"`);
            cleanTranscription = '';
        }
        
        // Validate confidence
        let confidence = result.confidence;
        if (typeof confidence !== 'number' || isNaN(confidence)) {
            confidence = 0.5;
        }
        confidence = Math.max(0.0, Math.min(1.0, confidence));
        
        return {
            transcription: cleanTranscription,
            text: cleanTranscription,  // Alias for compatibility
            words: result.words || [],
            confidence: confidence,
            isValid: cleanTranscription.length > 0,
            model: result.model || null,
            provider: result.provider || null,
            processingDurationMs: result.processingDurationMs || null,
            // T145 — null when nothing was rejected. 'hallucination' plus the blanked text when the
            // validator emptied it, so an EMPTY transcript can say WHICH kind of empty it is.
            rejected,
            rejectedText,
        };
    }

    /**
     * Calculate speech timing from words array
     */
    calculateSpeechTimingFromWords(words) {
        const METHOD_NAME = 'calculateSpeechTimingFromWords';
        
        let speechStart = 0;
        let speechEnd = 0;
        let speechDuration = 0;

        if (words && words.length > 0) {
            const firstValidWord = words.find(word => 
                typeof word.start === 'number' && word.start >= 0);
            const lastValidWord = words.slice().reverse().find(word => 
                typeof word.end === 'number' && word.end >= 0);

            if (firstValidWord && lastValidWord) {
                speechStart = firstValidWord.start;
                speechEnd = lastValidWord.end;
                speechDuration = Math.max(0, speechEnd - speechStart);
            }
        }

        AppLogger.debug(MODULE_NAME, METHOD_NAME, 
            `Speech: ${speechStart.toFixed(2)}s - ${speechEnd.toFixed(2)}s (${speechDuration.toFixed(2)}s)`);
        
        return { speechStart, speechDuration, speechEnd };
    }

    /**
     * Cleanup resources - properly dispose ONNX session
     */
    async dispose() {
        const METHOD_NAME = 'dispose';
        
        if (this.isDisposed) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Already disposed');
            return;
        }
        
        this.isDisposed = true;
        
        if (this.pipeline) {
            AppLogger.info(MODULE_NAME, METHOD_NAME, 'Disposing pipeline and ONNX session...');
            
            try {
                // The pipeline has a model with a session that needs to be released
                // Access the underlying model and dispose its session
                if (this.pipeline.model) {
                    // Try to dispose the ONNX session
                    if (this.pipeline.model.session) {
                        try {
                            // ONNX Runtime sessions have a release() method
                            if (typeof this.pipeline.model.session.release === 'function') {
                                await this.pipeline.model.session.release();
                                AppLogger.debug(MODULE_NAME, METHOD_NAME, 'ONNX session released');
                            }
                        } catch (sessionError) {
                            AppLogger.warn(MODULE_NAME, METHOD_NAME, 
                                `Failed to release ONNX session: ${sessionError.message}`);
                        }
                    }
                    
                    // Some models have multiple sessions (encoder, decoder for Whisper)
                    if (this.pipeline.model.encoder_session) {
                        try {
                            if (typeof this.pipeline.model.encoder_session.release === 'function') {
                                await this.pipeline.model.encoder_session.release();
                            }
                        } catch (e) {}
                    }
                    if (this.pipeline.model.decoder_session) {
                        try {
                            if (typeof this.pipeline.model.decoder_session.release === 'function') {
                                await this.pipeline.model.decoder_session.release();
                            }
                        } catch (e) {}
                    }
                    if (this.pipeline.model.decoder_merged_session) {
                        try {
                            if (typeof this.pipeline.model.decoder_merged_session.release === 'function') {
                                await this.pipeline.model.decoder_merged_session.release();
                            }
                        } catch (e) {}
                    }
                }
                
                // Try calling dispose on the pipeline itself if available
                if (typeof this.pipeline.dispose === 'function') {
                    await this.pipeline.dispose();
                }
            } catch (error) {
                AppLogger.warn(MODULE_NAME, METHOD_NAME, 
                    `Error during pipeline disposal: ${error.message}`);
            }
            
            this.pipeline = null;
        }
        
        // Clear static reference if this was the active instance
        if (SpeechTranscriber.activeInstance === this) {
            SpeechTranscriber.activeInstance = null;
        }
        
        // Give WASM/ONNX runtime time to clean up
        await new Promise(resolve => setTimeout(resolve, 100));
        
        // Hint to garbage collector
        if (global.gc) {
            try {
                global.gc();
                AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Triggered garbage collection');
            } catch (e) {}
        }
        
        AppLogger.info(MODULE_NAME, METHOD_NAME, 'Pipeline disposed');
    }
}