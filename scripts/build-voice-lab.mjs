// scripts/build-voice-lab.mjs: builds website/js/vendor/voice-lab-analysis.js, the Voice lab's analysis bundle.
//
// It bundles build/voice-lab-entry.js, which re-exports pieces of SeniorMinder's vendored metric code (the pitch
// tracker's voiced frames and period marks, the pause detector, the syllable onsets), with the esbuild that
// vendor/seniorminder's own browser build installs, and with the same build-time swaps that build makes
// (vendor/seniorminder/scripts/build-voice-browser.mjs): the logger is a no-op, child_process a spawn that throws, the
// transcriber and enhanced processing classes that throw if constructed. Any other bare import fails the build, and the
// output is refused if it references Node (that script's own FORBIDDEN list).
//
// scripts/build-voice.mjs runs this after the measurement bundle, once the vendored tree has been verified against
// VENDORED.json. The test (test/voice-lab.test.mjs) builds it into a temporary folder with the same function.

import { readFileSync, rmSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SITE = fileURLToPath(new URL('..', import.meta.url));
const VENDOR = path.join(SITE, 'vendor', 'seniorminder');
const TOOL = path.join(VENDOR, 'scripts', 'voice-browser');
const STUBS = path.join(TOOL, 'stubs');
const VOICE_SRC = path.join(VENDOR, 'packages', 'voice', 'src');
export const DEFAULT_OUT = path.join(SITE, 'website', 'js', 'vendor', 'voice-lab-analysis.js');

const STUB_PACKAGES = { '@seniorminder/logger': 'logger.js', 'child_process': 'spawn.js', 'node:child_process': 'spawn.js' };
const STUB_SOURCES = new Set(['SpeechTranscriber.js', 'EnhancedProcessingService.js']);

const browserStubs = {
    name: 'voice-lab-stubs',
    setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === 'entry-point') return undefined;
            if (STUB_PACKAGES[args.path]) return { path: path.join(STUBS, STUB_PACKAGES[args.path]) };
            if (args.path.startsWith('.')) {
                const abs = path.resolve(args.resolveDir, args.path);
                if (path.dirname(abs) === VOICE_SRC && STUB_SOURCES.has(path.basename(abs))) return { path: path.join(STUBS, 'unavailable.js') };
                return undefined;
            }
            return { errors: [{ text: `"${args.path}" (imported by ${path.relative(SITE, args.importer)}) is not in the lab bundle` }] };
        });
    },
};

/** Builds the bundle to `out`. Returns { out, bytes }. Throws on any refusal. */
export async function buildVoiceLab({ out = DEFAULT_OUT } = {}) {
    let esbuild;
    try {
        esbuild = createRequire(path.join(TOOL, 'package.json'))('esbuild');
    } catch {
        throw new Error('esbuild is not installed for this build: run npm run build:voice (it installs it first)');
    }
    const { forbiddenIn } = await import(pathToFileURL(path.join(VENDOR, 'scripts', 'build-voice-browser.mjs')).href);
    const stamp = JSON.parse(readFileSync(path.join(VENDOR, 'VENDORED.json'), 'utf8'));
    const banner = [
        '// voice-lab-analysis.js: pieces of SeniorMinder\'s voice-health metric code (pitch track, period marks, pauses, syllables) for the Voice lab.',
        `// Source commit: ${stamp.commit} (SeniorMinder, vendored into edzanelli.com and verified against vendor/seniorminder/VENDORED.json)`,
        '// Built by scripts/build-voice-lab.mjs from build/voice-lab-entry.js. Generated file; do not edit.',
    ].join('\n');
    mkdirSync(path.dirname(out), { recursive: true });
    await esbuild.build({
        entryPoints: [path.join(SITE, 'build', 'voice-lab-entry.js')],
        outfile: out,
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        charset: 'utf8',
        legalComments: 'none',
        banner: { js: banner },
        plugins: [browserStubs],
        logLevel: 'silent',
    });
    const code = readFileSync(out, 'utf8');
    const hits = forbiddenIn(code);
    if (hits.length) {
        rmSync(out, { force: true });
        throw new Error(`the lab bundle references Node, refused:\n${hits.map((h) => `  ${h.name} at line ${h.line}: ${h.text}`).join('\n')}`);
    }
    return { out, bytes: Buffer.byteLength(code) };
}
