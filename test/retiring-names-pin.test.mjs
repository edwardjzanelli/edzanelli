/* Pin (eza-0023-a, 2026-12-21): nothing in the repository names an OpenAI model that leaves the API on 2027-01-14,
   or a LiveAvatar Web SDK version older than 0.0.23, except in a comment that carries a date on the same line. Run
   with: npm test

   Why. OpenAI removes gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini on 2027-01-14; a request naming one is then an
   error, and the Lambda's moderation fails closed, so the Read page would refuse every script. LiveAvatar warned that
   Web SDK 0.0.21 and older may stop showing or playing the avatar once Chrome 160 rolls out (week of 2027-01-05).
   A dated comment is history ("on 2026-12-21 the baseline was ..."); anything else is a live use or a stale claim.

   What is scanned: every file git tracks or would add (tracked, plus untracked files that are not ignored), so
   website/ (build output) and node_modules/ are out, and a new file is in before it is committed. Text files only.
   package-lock.json is checked structurally rather than by line (its other packages have their own 0.0.x versions),
   and a package.json's own "version" field is a package's version, never the SDK's (the vendored SeniorMinder
   packages are 0.0.1). Every other 0.0.N below the floor is flagged, in prose too.
   This file is the one exemption: it has to spell the names to look for them. */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = "test/retiring-names-pin.test.mjs";

/* The retiring models in every form a person writes them, any case: the API names (gpt-4o, gpt-4o-mini, gpt-4.1,
   gpt-4.1-mini), and the display forms a page or a README uses ("GPT-4o", "GPT 4o", "ChatGPT 4o mini", "4o mini",
   "4o-mini", "4.1 mini", "4.1-mini"). A bare "4.1" is not a model name on its own and is left alone; a bare "4o" is.
   Widened 2026-12-21 after the Ask menu's "ChatGPT 4o mini" (src/pages/ask.html:39) got past the API-name pattern. */
const RETIRING_MODEL = new RegExp([
  String.raw`(?<![\w.])(?:gpt[-\s]?)?4o(?:[-\s]mini)?(?!\w|\.\d)`,   // 4o, 4o mini, 4o-mini, GPT-4o, gpt 4o mini
  String.raw`(?<![\w.])(?:gpt[-\s]?)?4\.1[-\s]mini(?!\w|\.\d)`,      // 4.1 mini, 4.1-mini, GPT-4.1 mini
  String.raw`\bgpt[-\s]?4\.1(?!\w|\.\d)`,                             // gpt-4.1, GPT 4.1
].join("|"), "gi");
const SDK_FLOOR = 23;                                              // 0.0.23
const OLD_SDK = /(?<![\w.])0\.0\.(\d+)(?!\w|\.\d)/g;                 // a 0.0.N version; flagged when N < SDK_FLOOR
const DATE = /\b20\d\d-\d\d-\d\d\b/;
const TEXT = /\.(?:m?js|cjs|json|md|txt|html|css|ya?ml|sh|ps1)$/i;

/* Character ranges of each line that are comment. JS-like files: // and block comments, with ' " ` strings
   skipped so a URL in a string is not a comment. Strings are taken to end at the line's end, which is enough for
   this repository (a template literal spanning lines with a model name in it would be read as code, which is the
   strict side). HTML: <!-- -->. YAML and shell: #. Anything else has no comments, so every mention is a red. */
function commentSpans(text, file) {
  const lines = text.split("\n");
  const ext = path.extname(file).toLowerCase();
  const spans = lines.map(() => []);
  if ([".js", ".mjs", ".cjs", ".css"].includes(ext)) {
    let inBlock = false;
    lines.forEach((line, i) => {
      let quote = null, start = inBlock ? 0 : -1;
      for (let c = 0; c < line.length; c++) {
        const two = line.slice(c, c + 2);
        if (inBlock) {
          if (two === "*/") { spans[i].push([start, c + 2]); inBlock = false; c++; }
          continue;
        }
        if (quote) {
          if (line[c] === "\\") { c++; continue; }
          if (line[c] === quote) quote = null;
          continue;
        }
        if (ext !== ".css" && (line[c] === '"' || line[c] === "'" || line[c] === "`")) { quote = line[c]; continue; }
        if (ext !== ".css" && two === "//") { spans[i].push([c, line.length]); break; }
        if (two === "/*") { inBlock = true; start = c; c++; }
      }
      if (inBlock) spans[i].push([start, line.length]);
    });
  } else if (ext === ".html") {
    let inBlock = false;
    lines.forEach((line, i) => {
      let c = 0, start = inBlock ? 0 : -1;
      while (c < line.length) {
        if (inBlock) {
          const end = line.indexOf("-->", c);
          if (end < 0) { spans[i].push([start, line.length]); c = line.length; }
          else { spans[i].push([start, end + 3]); inBlock = false; c = end + 3; }
        } else {
          const open = line.indexOf("<!--", c);
          if (open < 0) break;
          inBlock = true; start = open; c = open + 4;
        }
      }
    });
  } else if ([".yml", ".yaml", ".sh", ".ps1"].includes(ext)) {
    lines.forEach((line, i) => { const h = line.indexOf("#"); if (h >= 0) spans[i].push([h, line.length]); });
  }
  return { lines, spans };
}

// Every mention that is not inside a comment carrying a date on the same line.
export function offences(text, file) {
  const { lines, spans } = commentSpans(text.replace(/\r\n/g, "\n"), file);
  const found = [];
  lines.forEach((line, i) => {
    const inDatedComment = (at) => DATE.test(line) && spans[i].some(([a, b]) => at >= a && at < b);
    for (const m of line.matchAll(RETIRING_MODEL)) {
      if (!inDatedComment(m.index)) found.push(`${file}:${i + 1}: ${m[0]}: ${line.trim().slice(0, 120)}`);
    }
    const ownVersion = path.basename(file) === "package.json" && /^\s*"version":/.test(line);
    for (const m of ownVersion ? [] : line.matchAll(OLD_SDK)) {
      if (Number(m[1]) < SDK_FLOOR && !inDatedComment(m.index)) found.push(`${file}:${i + 1}: ${m[0]}: ${line.trim().slice(0, 120)}`);
    }
  });
  return found;
}

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((f) => f && TEXT.test(f) && f !== SELF && f !== "package-lock.json");

test("the scanner finds what it is for (known answers)", () => {
  const code = 'const MODEL = "gpt-4o-mini";\n';
  assert.equal(offences(code, "a.mjs").length, 1, "a model name in code");
  assert.equal(offences("// was gpt-4o-mini until 2026-12-21\n", "a.mjs").length, 0, "a dated line comment");
  assert.equal(offences("// was gpt-4o-mini until recently\n", "a.mjs").length, 1, "an undated comment");
  assert.equal(offences("/* history:\n   gpt-4.1 until 2026-12-21\n*/\n", "a.mjs").length, 0, "a dated line inside a block comment");
  assert.equal(offences('const u = "https://x"; const m = "gpt-4.1"; // 2026-12-21\n', "a.mjs").length, 1,
    "a string with // in it is not a comment, and a date in a later comment does not excuse code");
  assert.equal(offences('"@heygen/liveavatar-web-sdk": "0.0.18"\n', "package.json").length, 1, "an old SDK version");
  assert.equal(offences('"@heygen/liveavatar-web-sdk": "0.0.23"\n', "package.json").length, 0, "the floor itself");
  assert.equal(offences('  "version": "0.0.1",\n', "packages/voice/package.json").length, 0, "a package's own version");
  assert.equal(offences("Read asks for the mic on 0.0.19 and later.\n", "notes.md").length, 1, "an old version in prose");
  assert.equal(offences("Uses gpt-6-luna and SDK 0.0.23.\n", "README.md").length, 0);
  assert.equal(offences("Uses gpt-4o.\n", "README.md").length, 1, "markdown has no comments to hide in, and a period ends a name");
  assert.equal(offences("Was on 0.0.18.\n", "README.md").length, 1, "so does a version at the end of a sentence");
  assert.equal(offences("<!-- gpt-4o until 2026-12-21 -->\n", "a.html").length, 0);
  // The display forms, outside comments: each one is found.
  for (const shown of ["ChatGPT 4o mini", "4o mini", "4o-mini", "GPT-4o", "GPT 4o", "Gpt4o", "4.1 mini", "4.1-mini", "GPT-4.1", "GPT 4.1 mini", "gpt-4.1-mini"]) {
    assert.equal(offences(`<option value="openai">${shown}</option>\n`, "a.html").length, 1, `the display form "${shown}"`);
  }
  assert.equal(offences("<!-- ChatGPT 4o mini until 2026-12-21 -->\n", "a.html").length, 0, "a display form in a dated comment");
  // Not model names: a bare version, words that merely contain the letters, and the models in use.
  for (const fine of ["Node 4.1 or later", "bo4o", "x4o", "4ox", "40 minutes", "ChatGPT 6 Luna", "gpt-6-luna", "Claude Sonnet 4.6"]) {
    assert.equal(offences(`<p>${fine}</p>\n`, "a.html").length, 0, `"${fine}" is not a retiring model`);
  }
  // The label that got past the old pattern is caught by this one.
  const oldAsk = execFileSync("git", ["show", "ccddc4c:src/pages/ask.html"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(offences(oldAsk, "src/pages/ask.html").length, 1, "ccddc4c's Ask menu, \"ChatGPT 4o mini\"");
  assert.ok(files.length > 50, `the scan covers the repository (${files.length} files)`);
  assert.ok(files.includes("lambda/session-token/index.mjs") && files.includes("src/js/read.js"));
});

test("no retiring OpenAI model name and no LiveAvatar SDK below 0.0.23, outside dated comments", () => {
  const found = files.flatMap((f) => offences(readFileSync(path.join(ROOT, f), "utf8"), f));
  assert.deepEqual(found, []);
});

test("package-lock.json holds the SDK at 0.0.23 and nothing below it", () => {
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  const sdk = Object.entries(lock.packages).filter(([k]) => k.endsWith("node_modules/@heygen/liveavatar-web-sdk"));
  assert.ok(sdk.length >= 1);
  for (const [k, v] of sdk) assert.equal(v.version, "0.0.23", k);
  assert.doesNotMatch(JSON.stringify(lock), new RegExp(RETIRING_MODEL.source, "i"));
});
