import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build, checkEntriesGated, checkGrantNone, checkSecondCopyInert, main, publishVersion, readMatch, readPublish, verify } from '../build.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MATCH = 'https://chat.example.com/forum/chat/*';

/** A stub feature entry behind its own flag and the opt-out gate, as every real entry is. */
const gated = (body) =>
  `import { chat2Off } from '../../core/optOut.js';\nif (!window.__tdfChat2Stub && !chat2Off(window)) {\n${body}\n}\n`;

test('build emits the userscript banner and discovers feature modules', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  try {
    cpSync(path.join(repo, 'src', 'core'), path.join(root, 'src', 'core'), { recursive: true });
    cpSync(path.join(repo, 'src', 'forum'), path.join(root, 'src', 'forum'), { recursive: true });
    cpSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
    mkdirSync(path.join(root, 'src', 'features', 'stub'), { recursive: true });
    writeFileSync(
      path.join(root, 'src', 'features', 'stub', 'index.js'),
      "import { onInbound } from '../../core/events.js';\n" + gated("onInbound((r) => console.log('STUB_FEATURE_MARKER', r.id));"),
    );
    const outfile = path.join(root, 'dist', 'tdf-chat.user.js');
    const { features } = await build({ match: MATCH, root, outfile });
    assert.deepEqual(features, ['stub']);
    const out = readFileSync(outfile, 'utf8');
    assert.ok(out.startsWith('// ==UserScript=='));
    assert.ok(out.split('\n').includes('// @namespace    tdf-chat-2'));
    assert.match(out, /^\/\/ @match\s+https:\/\/chat\.example\.com\/forum\/chat\/\*$/m);
    assert.match(out, /@grant\s+none/);
    assert.ok(out.includes('STUB_FEATURE_MARKER'));
    // The bootstrap guard runs before any feature module.
    assert.ok(out.indexOf('__tdfChat2Loaded') < out.indexOf('STUB_FEATURE_MARKER'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A temp root with the real core and one feature whose index.js is `source`. */
function rootWith(source) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  cpSync(path.join(repo, 'src', 'core'), path.join(root, 'src', 'core'), { recursive: true });
  cpSync(path.join(repo, 'src', 'forum'), path.join(root, 'src', 'forum'), { recursive: true });
  cpSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
  if (source !== undefined) {
    mkdirSync(path.join(root, 'src', 'features', 'stub'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'features', 'stub', 'index.js'), source);
  }
  return root;
}

test('one build emits the site include beside the userscript, from the same bundle', async () => {
  const root = rootWith("import { onInbound } from '../../core/events.js';\n" + gated('onInbound(() => {});'));
  try {
    const { outputs } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'tdf-chat.user.js') });
    assert.equal(outputs.include, path.join(root, 'dist', 'tdf-chat.js'));
    const userscript = readFileSync(outputs.userscript, 'utf8');
    const include = readFileSync(outputs.include, 'utf8');
    assert.ok(!include.includes('==UserScript=='));
    const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(include.split('\n')[0], `// TDF Chat 2.0 v${version} — site include build (source available upon request)`);
    for (const file of [outputs.include, outputs.userscript, outputs.forum]) {
      assert.ok(!readFileSync(file, 'utf8').includes('github.com/bcbankhead'), file);
    }
    const body = (code, skip) => code.split('\n').slice(skip).join('\n');
    assert.equal(body(include, 1), body(userscript, userscript.split('\n').indexOf('// ==/UserScript==') + 1));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the build defines __TDF_CHAT_VERSION__ as the package.json version', async () => {
  const root = rootWith(gated("console.log('VERSION=' + __TDF_CHAT_VERSION__);"));
  try {
    const { outputs } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'tdf-chat.user.js') });
    const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const file of [outputs.userscript, outputs.include]) {
      const code = readFileSync(file, 'utf8');
      assert.ok(!code.includes('__TDF_CHAT_VERSION__'));
      // esbuild folds the concatenation into one literal.
      assert.ok(code.includes(`VERSION=${version}`));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the built Settings panel's VERSION resolves to the package.json version, not 'dev'", async () => {
  // The real tree, so panel.js's own guard is what gets bundled; only the outputs go to a temp dir.
  const out = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  try {
    const { outputs } = await build({ match: MATCH, root: repo, outfile: path.join(out, 'tdf-chat.user.js') });
    const { version } = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
    for (const file of [outputs.userscript, outputs.include]) {
      const expr = readFileSync(file, 'utf8').match(/\bvar VERSION = (.+);/)?.[1];
      assert.ok(expr, 'the bundle declares the panel VERSION');
      assert.equal(new Function(`return ${expr};`)(), version);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the build fails when an output uses a userscript-manager API', async () => {
  for (const call of ["GM_log('x');", "GM.info;", "unsafeWindow.x = 1;"]) {
    const root = rootWith(`${call}\n`);
    try {
      await assert.rejects(build({ match: MATCH, root }), /uses a userscript-manager API/, call);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a build that fails its checks writes neither output', async () => {
  const root = rootWith("GM_log('x');\n");
  try {
    await assert.rejects(build({ match: MATCH, root }), /tdf-chat\.user\.js: line \d+ uses[\s\S]*tdf-chat\.js: line \d+ uses/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify applies the grant check to the userscript only', () => {
  const code = ['// ==UserScript==', '// @grant window.close', '// ==/UserScript==', '(() => {})();'].join('\n');
  assert.match(verify('u.js', code, { userscript: true })[0], /^u\.js: the header must grant exactly "none"/);
  assert.deepEqual(verify('i.js', code, { userscript: false }), []);
});

test('the build fails when a second copy would not be inert', async () => {
  const root = rootWith("window.addEventListener('load', () => {});\n");
  try {
    await assert.rejects(build({ match: MATCH, root }), /a second copy is not inert \(window\.addEventListener read\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a feature with its own load flag passes the second-copy check', async () => {
  const root = rootWith(gated("window.__tdfChat2Stub = true; window.addEventListener('load', () => {});"));
  try {
    await build({ match: MATCH, root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the build fails when a feature entry does not call chat2Off, and writes nothing', async () => {
  // A mention in a comment is not a call.
  const root = rootWith('if (!window.__tdfChat2Stub) { window.__tdfChat2Stub = true; }\n// chat2Off(window)\n/* chat2Off(window) */\n');
  try {
    await assert.rejects(build({ match: MATCH, root }), /src\/features\/stub\/index\.js does not call chat2Off/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every real feature entry calls chat2Off', () => {
  const features = ['composer', 'gallery', 'options', 'profile', 'rail', 'tagging'];
  assert.deepEqual(checkEntriesGated(repo, features), []);
});

test('the header check accepts only a single @grant none', () => {
  const header = (...lines) => ['// ==UserScript==', '// @name x', ...lines, '// ==/UserScript==', '(() => {})();'].join('\n');
  assert.deepEqual(checkGrantNone(header('// @grant        none')), []);
  assert.match(checkGrantNone(header())[0], /no @grant/);
  assert.match(checkGrantNone(header('// @grant GM_xmlhttpRequest'))[0], /GM_xmlhttpRequest/);
  assert.match(checkGrantNone(header('// @grant none', '// @grant GM_info'))[0], /none, GM_info/);
  assert.match(checkGrantNone('(() => {})();')[0], /no userscript metadata header/);
});

test('the second-copy check flags code that runs past the guard', () => {
  assert.deepEqual(checkSecondCopyInert('(() => { if (!window.__tdfChat2Loaded) document.title = "x"; })();'), []);
  assert.match(checkSecondCopyInert('(() => { document.title = "x"; })();')[0], /document\.title written/);
  assert.match(checkSecondCopyInert('"onload" in window;')[0], /window\.onload tested/);
  assert.match(checkSecondCopyInert('delete window.x;')[0], /window\.x deleted/);
  assert.match(checkSecondCopyInert('Object.defineProperty(window, "y", { value: 1 });')[0], /window\.y defined/);
  assert.match(checkSecondCopyInert('getComputedStyle(document.body);')[0], /threw: getComputedStyle is not defined/);
  assert.match(checkSecondCopyInert('throw { code: 1 };')[0], /threw: \{"code":1\}/);
  assert.match(checkSecondCopyInert('globalThis.a = 1;')[0], /window\.a written/);
  assert.match(checkSecondCopyInert('self.addEventListener;')[0], /window\.addEventListener read/);
  assert.match(checkSecondCopyInert('(() => { b = 1; })();')[0], /global b written/);
  assert.match(checkSecondCopyInert('Promise.resolve().then(() => { document.title = "x"; });')[0], /document\.title written/);
});

test('build succeeds with no feature modules', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  try {
    cpSync(path.join(repo, 'src', 'core'), path.join(root, 'src', 'core'), { recursive: true });
    cpSync(path.join(repo, 'src', 'forum'), path.join(root, 'src', 'forum'), { recursive: true });
    cpSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
    const { features } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'out.js') });
    assert.deepEqual(features, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A temp root holding only build.local.json, written as `contents` unless that is undefined. */
function configRoot(contents) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  if (contents !== undefined) writeFileSync(path.join(root, 'build.local.json'), contents);
  return root;
}

test('readMatch returns the match from build.local.json', () => {
  const root = configRoot(JSON.stringify({ match: MATCH }));
  try {
    assert.equal(readMatch(root), MATCH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readMatch names the example file when build.local.json is missing', () => {
  const root = configRoot(undefined);
  try {
    assert.throws(() => readMatch(root), /build\.local\.json not found; copy build\.local\.example\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readMatch accepts a build.local.json written with a UTF-8 BOM', () => {
  const root = configRoot(`﻿${JSON.stringify({ match: MATCH })}`);
  try {
    assert.equal(readMatch(root), MATCH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('main exits 1 and names the example file when build.local.json is missing', async (t) => {
  const root = configRoot(undefined);
  const error = t.mock.method(console, 'error', () => {});
  try {
    assert.equal(await main(root), 1);
    assert.match(String(error.mock.calls[0]?.arguments[0]), /build\.local\.json not found; copy build\.local\.example\.json/);
    assert.ok(!existsSync(path.join(root, 'dist')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readMatch rejects a missing, empty or multi-line match, naming the file', () => {
  for (const config of [{}, { match: '' }, { match: '   ' }, { match: 42 }, { match: `${MATCH}\n// @grant GM_info` }, { match: 'a\rb' }]) {
    const root = configRoot(JSON.stringify(config));
    try {
      assert.throws(() => readMatch(root), /build\.local\.json must set "match"/, JSON.stringify(config));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const root = configRoot('{ not json');
  try {
    assert.throws(() => readMatch(root), /build\.local\.json is not valid JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build rejects without a usable match option', async () => {
  await assert.rejects(build(), /build\(\) needs a non-empty, single-line "match" option/);
  await assert.rejects(build({ match: `${MATCH}\n// @grant GM_info` }), /needs a non-empty, single-line "match"/);
});

test('the committed example config is valid and uses the neutral host', () => {
  const root = configRoot(readFileSync(path.join(repo, 'build.local.example.json'), 'utf8'));
  try {
    assert.equal(readMatch(root), MATCH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the forum include is written beside the chat files, with its own banner and its own version', async () => {
  const root = rootWith(undefined);
  try {
    const { outputs } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'tdf-chat.user.js') });
    assert.equal(outputs.forum, path.join(root, 'dist', 'tdf-forum-sticky-header.js'));
    const { version } = JSON.parse(readFileSync(path.join(root, 'src', 'forum', 'version.json'), 'utf8'));
    const code = readFileSync(outputs.forum, 'utf8');
    assert.equal(code.split('\n')[0], `// TDF Forum sticky header v${version} — site include build (source available upon request)`);
    assert.ok(code.includes('__tdfChat2ForumLoaded'));
    assert.ok(!code.includes('__tdfChat2Loaded'), 'the chat bootstrap is not in the forum bundle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the chat and forum versions are independent: each banner reads only its own source', async () => {
  const root = rootWith(undefined);
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...pkg, version: '9.9.9' }));
    writeFileSync(path.join(root, 'src', 'forum', 'version.json'), JSON.stringify({ version: '1.2.3' }));
    const { outputs } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'tdf-chat.user.js') });
    assert.match(readFileSync(outputs.include, 'utf8').split('\n')[0], /^\/\/ TDF Chat 2\.0 v9\.9\.9 — /);
    assert.match(readFileSync(outputs.userscript, 'utf8'), /^\/\/ @version\s+9\.9\.9$/m);
    const forum = readFileSync(outputs.forum, 'utf8');
    assert.match(forum.split('\n')[0], /^\/\/ TDF Forum sticky header v1\.2\.3 — /);
    assert.ok(!forum.includes('9.9.9'), 'the chat version does not reach the forum include');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [name, contents, expected] of [
  ['a version that is not x.y.z', JSON.stringify({ version: 'next' }), /src\/forum\/version\.json must set "version" to x\.y\.z, found: "next"/],
  ['no "version" key', JSON.stringify({}), /src\/forum\/version\.json must set "version" to x\.y\.z, found: undefined/],
  ['a non-object value', 'null', /src\/forum\/version\.json must set "version" to x\.y\.z/],
  ['invalid JSON', '{ version: ', /src\/forum\/version\.json is not valid JSON: /],
  ['no file', null, /src\/forum\/version\.json not found/],
]) {
  test(`src/forum/version.json with ${name} fails the build, naming the file, and writes nothing`, async () => {
    const root = rootWith(undefined);
    try {
      const file = path.join(root, 'src', 'forum', 'version.json');
      if (contents === null) rmSync(file);
      else writeFileSync(file, contents);
      await assert.rejects(build({ match: MATCH, root }), expected);
      assert.ok(!existsSync(path.join(root, 'dist')), 'nothing was written');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('src/forum/version.json with a leading BOM is read', async () => {
  const root = rootWith(undefined);
  try {
    writeFileSync(path.join(root, 'src', 'forum', 'version.json'), '﻿' + JSON.stringify({ version: '4.5.6' }));
    const { outputs } = await build({ match: MATCH, root, outfile: path.join(root, 'dist', 'tdf-chat.user.js') });
    assert.match(readFileSync(outputs.forum, 'utf8').split('\n')[0], /^\/\/ TDF Forum sticky header v4\.5\.6 — /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a userscript-manager API in the forum include fails the build and writes nothing', async () => {
  const root = rootWith(undefined);
  try {
    writeFileSync(path.join(root, 'src', 'forum', 'index.js'), "GM_log('x');\n");
    await assert.rejects(build({ match: MATCH, root }), /tdf-forum-sticky-header\.js: line \d+ uses a userscript-manager API/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing forum include fails the build and writes nothing', async () => {
  const root = rootWith(undefined);
  try {
    // Only the entry: src/forum/version.json stays, so the failure is the missing source.
    rmSync(path.join(root, 'src', 'forum', 'index.js'));
    await assert.rejects(build({ match: MATCH, root }), /Could not resolve .*forum.*index\.js/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the real forum include's second copy is inert", async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  try {
    const { outputs } = await build({ match: MATCH, root: repo, outfile: path.join(out, 'tdf-chat.user.js') });
    assert.deepEqual(checkSecondCopyInert(readFileSync(outputs.forum, 'utf8')), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

const PUBLISH = { author: 'Someone https://chat.example.com/forum/profile', forumMatch: 'https://chat.example.com/forum/*' };

function publishRoot(chatSource = gated("window.__ran.push('chat');")) {
  const root = rootWith(chatSource);
  writeFileSync(path.join(root, 'src', 'forum', 'index.js'), "if (!window.__tdfChat2ForumLoaded) window.__ran.push('forum');\n");
  return root;
}

function runPublished(code, pathname, head = true) {
  /** @type {string[]} */
  const ran = [];
  const document = { head: head ? {} : null, documentElement: {} };
  let observed = () => {};
  let disconnected = false;
  class MutationObserver {
    constructor(callback) {
      observed = () => disconnected || callback();
    }
    observe() {}
    disconnect() {
      disconnected = true;
    }
  }
  // WHY: the loaded flag is preset so the real core bootstrap stays off this stub page.
  const window = { __ran: ran, __tdfChat2Loaded: true, localStorage: { getItem: () => null } };
  vm.runInNewContext(code, { window, document, location: { pathname }, MutationObserver });
  const parse = () => {
    document.head = {};
    observed();
    observed();
  };
  return { ran, parse };
}

async function published(root) {
  const { outputs } = await build({ match: MATCH, publish: PUBLISH, root });
  return readFileSync(outputs.published, 'utf8');
}

test('the published userscript has its own header and leaves no hosted link', async () => {
  const root = publishRoot();
  try {
    const code = await published(root);
    const header = code.slice(0, code.indexOf('// ==/UserScript==')).split('\n');
    for (const line of [
      '// @name         TDF Chat 2.0',
      '// @namespace    tdf-chat-2',
      `// @version      ${publishVersion(root)}`,
      `// @author       ${PUBLISH.author}`,
      '// @description  Modern message view with local chat history for the TDF chat, plus a sticky header for the forum',
      `// @match        ${PUBLISH.forumMatch}`,
      '// @grant        none',
      '// @run-at       document-start',
      '// @license      MIT',
    ]) assert.ok(header.includes(line), line);
    assert.ok(!/@downloadURL|@updateURL|amazonaws/.test(code));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the published userscript runs only the chat on the chat path and only the header elsewhere', async () => {
  const root = publishRoot();
  try {
    const code = await published(root);
    assert.deepEqual(runPublished(code, '/forum/chat/index.php').ran, ['chat']);
    assert.deepEqual(runPublished(code, '/forum/viewtopic.php').ran, ['forum']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the published userscript waits for document.head, then starts once', async () => {
  const root = publishRoot();
  try {
    const page = runPublished(await published(root), '/forum/index.php', false);
    assert.deepEqual(page.ran, []);
    page.parse();
    assert.deepEqual(page.ran, ['forum']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a build without publish settings writes no published userscript', async () => {
  const root = publishRoot();
  try {
    const { outputs } = await build({ match: MATCH, root });
    assert.equal(outputs.published, undefined);
    assert.ok(!existsSync(path.join(root, 'dist', 'tdf-chat.publish.user.js')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a link to the hosted storage fails the build and writes nothing', async () => {
  const root = publishRoot(gated("window.__ran.push('https://bucket.s3.amazonaws.com/x.js');"));
  try {
    await assert.rejects(published(root), /tdf-chat\.publish\.user\.js: line \d+ links to the hosted/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the published @version rises with either version and exceeds the last hand-published one', () => {
  const root = rootWith(undefined);
  /** @param {string} chat @param {string} forum */
  const at = (chat, forum) => {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: chat }));
    writeFileSync(path.join(root, 'src', 'forum', 'version.json'), JSON.stringify({ version: forum }));
    return publishVersion(root);
  };
  const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;
  try {
    const base = at('2.0.31', '2.0.9');
    assert.equal(base, '2.0.31.20009');
    assert.ok(newer(base, '2.0.31.1'));
    assert.ok(newer(at('2.0.32', '2.0.9'), base));
    for (const forum of ['2.0.10', '2.1.0', '3.0.0']) assert.ok(newer(at('2.0.31', forum), base), forum);
    for (const forum of ['2.100.0', '2.0.100']) assert.throws(() => at('2.0.31', forum), /at most 99/, forum);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readPublish rejects a missing, empty or multi-line author or forumMatch', () => {
  for (const key of ['author', 'forumMatch']) {
    for (const value of [undefined, '', '  ', 'a\nb']) {
      const root = configRoot(JSON.stringify({ ...PUBLISH, [key]: value }));
      try {
        assert.throws(() => readPublish(root), new RegExp(`build\\.local\\.json must set "${key}"`), `${key}=${value}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('main exits 1 and writes nothing when the publish settings are missing', async (t) => {
  const root = configRoot(JSON.stringify({ match: MATCH }));
  const error = t.mock.method(console, 'error', () => {});
  try {
    assert.equal(await main(root), 1);
    assert.match(String(error.mock.calls[0]?.arguments[0]), /must set "author"/);
    assert.ok(!existsSync(path.join(root, 'dist')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real tree builds a published userscript from the committed example settings', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'tdf-build-'));
  try {
    const example = path.join(repo, 'build.local.example.json');
    const config = configRoot(readFileSync(example, 'utf8'));
    const publish = readPublish(config);
    rmSync(config, { recursive: true, force: true });
    const { outputs } = await build({ match: MATCH, publish, root: repo, outfile: path.join(out, 'tdf-chat.user.js') });
    const code = readFileSync(outputs.published, 'utf8');
    assert.ok(code.includes('__tdfChat2Loaded') && code.includes('__tdfChat2ForumLoaded'));
    new vm.Script(code);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a match with no path fails the published build and writes nothing', async () => {
  const root = publishRoot();
  try {
    await assert.rejects(build({ match: 'https://chat.example.com', publish: PUBLISH, root }), /"match" must have a path/);
    assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [name, match, expected] of [
  ['a match of the whole host', 'https://chat.example.com/*', /"match" path up to its first "\*" is "\/"/],
  ['a match of the bare root', 'https://chat.example.com/', /"match" path up to its first "\*" is "\/"/],
  ['a match with a query', 'https://chat.example.com/forum/chat/index.php?x=*', /"match" path must not contain "\?" or "#"/],
  ['a match with a fragment', 'https://chat.example.com/forum/chat/index.php#room*', /"match" path must not contain "\?" or "#"/],
]) {
  test(`${name} fails the published build and writes nothing`, async () => {
    const root = publishRoot();
    try {
      await assert.rejects(build({ match, publish: PUBLISH, root }), expected);
      assert.ok(!existsSync(path.join(root, 'dist')), 'dist/ left behind');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('main writes the published userscript from build.local.json', async (t) => {
  const root = publishRoot();
  t.mock.method(console, 'log', () => {});
  try {
    writeFileSync(path.join(root, 'build.local.json'), JSON.stringify({ match: MATCH, ...PUBLISH }));
    assert.equal(await main(root), 0);
    assert.ok(readFileSync(path.join(root, 'dist', 'tdf-chat.publish.user.js'), 'utf8').includes(`// @author       ${PUBLISH.author}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('npm run deploy uploads the published userscript last, after the tests and build', () => {
  const steps = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts.deploy.split(' && ');
  assert.deepEqual(steps.slice(0, 2), ['npm test', 'npm run build']);
  assert.match(steps.at(-1), /^aws s3 cp dist\/tdf-chat\.publish\.user\.js s3:\/\/sb76images\/tdf_chat_2\.0\/tdf-chat\.publish\.user\.js .*--content-type text\/javascript --cache-control max-age=300/);
});
