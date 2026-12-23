// One build command: `npm run build` → dist/tdf-chat.user.js (userscript) and dist/tdf-chat.js
// (site include), from the same entry; only the banner and the output file differ.
// The entry is virtual: src/core/bootstrap.js, then every src/features/*/index.js found, so
// no slice edits a shared entry file (TDF-0009 Shared Contract, Build).
// A third output, dist/tdf-forum-sticky-header.js, is the forum pages' include, a bundle of its
// own from src/forum/index.js (TDF-0028).
// SIDE: with publish settings, also writes dist/tdf-chat.publish.user.js: both bundles in one file.
// Every output is checked before any is written, and the build fails on any wrong state.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

/** @typedef {{ author: string, forumMatch: string }} Publish */

const ENTRY = 'tdf-chat:entry';
const FLAG_PREFIX = '__tdfChat2';

/** @param {string} root */
export function findFeatures(root) {
  const dir = path.join(root, 'src', 'features');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(dir, d.name, 'index.js')))
    .map((d) => d.name)
    .sort();
}

/** The chat's version: package.json's, shared by the userscript and the chat include. @param {string} root */
function version(root) {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

/**
 * The forum include's own version, from src/forum/version.json, so a chat-only deploy leaves the
 * forum include's banner unchanged and a forum-only deploy leaves the chat's unchanged.
 * @param {string} root
 */
export function forumVersion(root) {
  const file = path.join(root, 'src', 'forum', 'version.json');
  if (!existsSync(file)) throw new Error('src/forum/version.json not found; it holds the forum include\'s version');
  /** @type {unknown} */
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`src/forum/version.json is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const value = config !== null && typeof config === 'object' ? /** @type {{ version?: unknown }} */ (config).version : undefined;
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error(`src/forum/version.json must set "version" to x.y.z, found: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * The userscript's @match, from the untracked build.local.json beside build.mjs, so the
 * real host never enters the repo. build.local.example.json is the committed template.
 * @param {string} root
 * @returns {string}
 */
export function readMatch(root) {
  const { match } = readConfig(root);
  if (!isLine(match)) {
    throw new Error('build.local.json must set "match" to a non-empty, single-line string');
  }
  return match;
}

/**
 * @param {string} root
 * @returns {Publish}
 */
export function readPublish(root) {
  const { author, forumMatch } = readConfig(root);
  if (!isLine(author)) throw new Error('build.local.json must set "author" to a non-empty, single-line string');
  if (!isLine(forumMatch)) throw new Error('build.local.json must set "forumMatch" to a non-empty, single-line string');
  return { author, forumMatch };
}

/**
 * @param {string} root
 * @returns {{ match?: unknown, author?: unknown, forumMatch?: unknown }}
 */
function readConfig(root) {
  const file = path.join(root, 'build.local.json');
  if (!existsSync(file)) {
    throw new Error('build.local.json not found; copy build.local.example.json to build.local.json and set "match"');
  }
  /** @type {unknown} */
  let config;
  try {
    // Windows PowerShell 5.1 and some editors write a UTF-8 BOM, which JSON.parse rejects.
    config = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`build.local.json is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  return config !== null && typeof config === 'object' ? config : {};
}

/**
 * MUST: one non-empty line, so nothing else can enter a header.
 * @param {unknown} value
 * @returns {value is string}
 */
function isLine(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value);
}

/** @param {string} root @param {string} match */
function userscriptBanner(root, match) {
  return [
    '// ==UserScript==',
    '// @name         TDF Chat 2.0',
    '// @namespace    tdf-chat-2',
    `// @version      ${version(root)}`,
    '// @description  Modern message view with local chat history for the TDF chat',
    `// @match        ${match}`,
    '// @grant        none',
    '// @run-at       document-idle',
    '// ==/UserScript==',
  ].join('\n');
}

/**
 * WHY: the listing compares four dotted parts at most, so the forum version is one number.
 * INV: raising either the chat or the forum version raises the result.
 * @param {string} root
 */
export function publishVersion(root) {
  const [major, minor, patch] = forumVersion(root).split('.').map(Number);
  if (minor > 99 || patch > 99) {
    throw new Error(`src/forum/version.json minor and patch must be at most 99 for the published @version, found: ${forumVersion(root)}`);
  }
  return `${version(root)}.${major * 10000 + minor * 100 + patch}`;
}

/**
 * INV: each bundle is in its own function, and the page path starts only one of them.
 * @param {string} root
 * @param {string} match the chat's @match; its path selects the chat
 * @param {Publish} publish
 * @param {string} chat the chat bundle, without a banner
 * @param {string} forum the forum bundle, without a banner
 */
function publishScript(root, match, publish, chat, forum) {
  const chatPath = /^[^:]+:\/\/[^/]*(\/[^*]*)/.exec(match)?.[1];
  if (!chatPath) throw new Error('build.local.json "match" must have a path, to tell the chat page from the forum pages');
  if (chatPath === '/') {
    throw new Error('build.local.json "match" path up to its first "*" is "/", which starts the chat on every forum page; name the chat page\'s path');
  }
  if (/[?#]/.test(chatPath)) {
    throw new Error('build.local.json "match" path must not contain "?" or "#": the page path never does, so the chat would never start');
  }
  return `// ==UserScript==
// @name         TDF Chat 2.0
// @namespace    tdf-chat-2
// @version      ${publishVersion(root)}
// @author       ${publish.author}
// @description  Modern message view with local chat history for the TDF chat, plus a sticky header for the forum
// @match        ${publish.forumMatch}
// @grant        none
// @run-at       document-start
// @license      MIT
// ==/UserScript==

// Self-contained: all of the code is in this file, and it loads no other script.
// Two parts: the chat runs on the chat page, the sticky header on the other forum pages.

(() => {
// ---- Part 1: TDF Chat 2.0 (chat page only) ----
const startTdfChat = () => {
${chat}};

// ---- Part 2: forum sticky header (other forum pages) ----
const startStickyHeader = () => {
${forum}};

const start = location.pathname.startsWith(${JSON.stringify(chatPath)}) ? startTdfChat : startStickyHeader;

// At document-start the page may have no <head> yet, and the script's styles go there.
if (document.head) start();
else {
  const observer = new MutationObserver(() => {
    if (!document.head) return;
    observer.disconnect();
    start();
  });
  observer.observe(document, { childList: true, subtree: true });
}
})();
`;
}

/**
 * WHY: the listed script must not lead users to the hosted copy.
 * @param {string} code
 * @returns {string[]}
 */
export function checkNoHostedLink(code) {
  return code
    .split('\n')
    .flatMap((line, i) => (/amazonaws/i.test(line) ? [`line ${i + 1} links to the hosted script's storage: ${line.trim()}`] : []));
}

/** @param {string} root */
function includeBanner(root) {
  return `// TDF Chat 2.0 v${version(root)} — site include build (source available upon request)`;
}

/** @param {string} root */
function forumBanner(root) {
  return `// TDF Forum sticky header v${forumVersion(root)} — site include build (source available upon request)`;
}

/**
 * The page-only contract (TDF-0009 Shared Contract): no userscript-manager API, in either output.
 * @param {string} code
 * @returns {string[]}
 */
export function checkNoManagerApi(code) {
  return code
    .split('\n')
    .flatMap((line, i) => (/\bGM[_.]|\bunsafeWindow\b/.test(line) ? [`line ${i + 1} uses a userscript-manager API: ${line.trim()}`] : []));
}

/**
 * The userscript must run unsandboxed: any grant other than `none` gives it its own `window`,
 * and the include would no longer see its `__tdfChat2Loaded` flag.
 * @param {string} code
 * @returns {string[]}
 */
export function checkGrantNone(code) {
  const header = /\/\/ ==UserScript==\n([\s\S]*?)\/\/ ==\/UserScript==/.exec(code);
  if (!header) return ['no userscript metadata header'];
  const grants = [...header[1].matchAll(/^\/\/\s*@grant\s+(.*?)\s*$/gm)].map((m) => m[1]);
  if (grants.length === 1 && grants[0] === 'none') return [];
  return [`the header must grant exactly "none", found: ${grants.length ? grants.join(', ') : 'no @grant'}`];
}

/**
 * The double-load guard, checked by behaviour rather than statement order: esbuild emits
 * imported modules' declarations ahead of bootstrap.js's body, so the guard is not literally
 * the bundle's first statement. Instead the bundle runs as a second copy would — every
 * `__tdfChat2*` flag already set — and must touch nothing else on `window` or `document`.
 * `globalThis`, `self` and `top` are the window, as in a page; a bare global write and work
 * queued as a microtask are caught too. Timers and other Web APIs are absent, so using one
 * before the guard fails as "not defined".
 * @param {string} code
 * @returns {string[]}
 */
export function checkSecondCopyInert(code) {
  /** @type {string[]} */
  const touched = [];
  /** @param {string} name */
  const recorder = (name) =>
    new Proxy(
      {},
      {
        get(_, key) {
          if (name === 'window' && typeof key === 'string' && key.startsWith(FLAG_PREFIX)) return true;
          touched.push(`${name}.${String(key)} read`);
          return undefined;
        },
        set(_, key) {
          touched.push(`${name}.${String(key)} written`);
          return true;
        },
        has(_, key) {
          touched.push(`${name}.${String(key)} tested`);
          return false;
        },
        defineProperty(_, key) {
          touched.push(`${name}.${String(key)} defined`);
          return true;
        },
        deleteProperty(_, key) {
          touched.push(`${name}.${String(key)} deleted`);
          return true;
        },
      },
    );
  const window = recorder('window');
  /** @type {Record<string, unknown>} */
  const sandbox = { window, document: recorder('document'), globalThis: window, self: window, top: window };
  const own = new Set(Object.keys(sandbox));
  try {
    vm.runInNewContext(code, sandbox, { microtaskMode: 'afterEvaluate' });
  } catch (err) {
    // The error comes from the vm's realm, so `instanceof Error` is false for it.
    const message = /** @type {{ message?: unknown }} */ (err)?.message;
    touched.push(`threw: ${typeof message === 'string' ? message : JSON.stringify(err)}`);
  }
  for (const key of Object.keys(sandbox)) if (!own.has(key)) touched.push(`global ${key} written`);
  return touched.map((t) => `a second copy is not inert (${t})`);
}

/**
 * The opt-out gate (TDF-0037): every feature entry calls chat2Off (src/core/optOut.js) before it
 * starts, so turning Chat 2.0 off cannot leave one feature running. Read from the source, with
 * comments stripped, since the bundle no longer says which entry a call came from.
 * @param {string} root
 * @param {string[]} features
 * @returns {string[]}
 */
export function checkEntriesGated(root, features) {
  return features.flatMap((name) => {
    const source = readFileSync(path.join(root, 'src', 'features', name, 'index.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    return /\bchat2Off\(/.test(source)
      ? []
      : [`src/features/${name}/index.js does not call chat2Off; every feature entry must check it before starting (src/core/optOut.js)`];
  });
}

/**
 * Every check for one output, as `<name>: <problem>` lines.
 * @param {string} name
 * @param {string} code
 * @param {{ userscript: boolean }} kind
 * @returns {string[]}
 */
export function verify(name, code, { userscript }) {
  return [
    ...checkNoManagerApi(code),
    ...(userscript ? checkGrantNone(code) : []),
    ...checkSecondCopyInert(code),
  ].map((problem) => `${name}: ${problem}`);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * @param {{ match: string, root?: string, outfile?: string, publish?: Publish }} options
 *   `match` is the userscript's @match (the CLI reads it with readMatch); `outfile` is the
 *   userscript; the include (`tdf-chat.js`) and the forum include
 *   (`tdf-forum-sticky-header.js`) are written beside it, and so is
 *   `tdf-chat.publish.user.js` when `publish` is given.
 */
export async function build({ match, root = ROOT, outfile, publish } = /** @type {any} */ ({})) {
  if (!isLine(match)) {
    throw new Error('build() needs a non-empty, single-line "match" option');
  }
  const features = findFeatures(root);
  const entry = [
    `import './src/core/bootstrap.js';`,
    ...features.map((name) => `import './src/features/${name}/index.js';`),
  ].join('\n');

  /** @type {esbuild.Plugin} */
  const virtualEntry = {
    name: 'tdf-chat-entry',
    setup(b) {
      b.onResolve({ filter: /^tdf-chat:entry$/ }, () => ({ path: ENTRY, namespace: 'tdf-chat' }));
      b.onLoad({ filter: /.*/, namespace: 'tdf-chat' }, () => ({ contents: entry, resolveDir: root, loader: 'js' }));
    },
  };

  /** @type {esbuild.BuildOptions} */
  const options = {
    entryPoints: [ENTRY],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    charset: 'utf8',
    loader: { '.css': 'text' },
    // The Settings flyout shows this, so a member can tell which build is loaded.
    define: { __TDF_CHAT_VERSION__: JSON.stringify(version(root)) },
    plugins: [virtualEntry],
    logLevel: 'warning',
  };
  const userscript = outfile ?? path.join(root, 'dist', 'tdf-chat.user.js');
  const include = path.join(path.dirname(userscript), 'tdf-chat.js');
  const forum = path.join(path.dirname(userscript), 'tdf-forum-sticky-header.js');
  // Built in memory and written only once all pass, so a failed build leaves nothing to upload.
  /** @param {string} banner @param {string} file @param {esbuild.BuildOptions} [entry] */
  const bundle = async (banner, file, entry) =>
    (await esbuild.build({ ...options, ...entry, banner: { js: banner }, outfile: file, write: false })).outputFiles[0].text;
  const userscriptCode = await bundle(userscriptBanner(root, match), userscript);
  const includeCode = await bundle(includeBanner(root), include);
  // A real file entry, not built-if-present: a missing forum include fails the build.
  const forumEntry = { entryPoints: [path.join(root, 'src', 'forum', 'index.js')], plugins: [] };
  const forumCode = await bundle(forumBanner(root), forum, forumEntry);
  const published = publish && {
    file: path.join(path.dirname(userscript), 'tdf-chat.publish.user.js'),
    code: publishScript(root, match, publish, await bundle('', userscript), await bundle('', forum, forumEntry)),
  };
  // AVOID: checkSecondCopyInert here; the wrapper reads location and document. Both bundles in it are checked below.
  const publishedProblems = published
    ? [...checkNoManagerApi(published.code), ...checkGrantNone(published.code), ...checkNoHostedLink(published.code)].map(
        (problem) => `${path.basename(published.file)}: ${problem}`,
      )
    : [];

  const problems = [
    ...checkEntriesGated(root, features),
    ...verify(path.basename(userscript), userscriptCode, { userscript: true }),
    ...verify(path.basename(include), includeCode, { userscript: false }),
    ...verify(path.basename(forum), forumCode, { userscript: false }),
    ...publishedProblems,
  ];
  if (problems.length) throw new Error(`the build failed its checks; nothing was written:\n  ${problems.join('\n  ')}`);
  mkdirSync(path.dirname(userscript), { recursive: true });
  writeFileSync(userscript, userscriptCode);
  writeFileSync(include, includeCode);
  writeFileSync(forum, forumCode);
  if (published) writeFileSync(published.file, published.code);
  return { features, outputs: { userscript, include, forum, published: published?.file } };
}

/**
 * The `npm run build` entry: reads `root`'s build.local.json and builds there.
 * Reports any failure on stderr and returns the process exit code.
 * @param {string} [root]
 * @returns {Promise<number>}
 */
export async function main(root = ROOT) {
  try {
    const { features } = await build({ match: readMatch(root), publish: readPublish(root), root });
    console.log(`built dist/tdf-chat.user.js, dist/tdf-chat.js, dist/tdf-forum-sticky-header.js and dist/tdf-chat.publish.user.js (features: ${features.join(', ') || 'none'})`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
