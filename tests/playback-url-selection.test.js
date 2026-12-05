// tests/playback-url-selection.test.js
//
// Uncached playback prefers Suno's unencrypted progressive media assets
// (`media_urls` entries without `encoding`) so the audio element can stream
// them natively: playback starts after the first buffer instead of waiting for
// the whole clip to download + decrypt through the license path.
//
// Verified 2026-12-03: current clips advertise ONLY the encrypted m4a-opus asset,
// so the picker returns null in practice and the licensed path runs. The
// preference stays because it costs nothing and an unencrypted entry would still
// stream natively. What must NOT come back is a feed lookup on the play path —
// the feed has no unencrypted asset to offer, so it only adds a round trip.
//
// These tests pin:
//   * the picker's rules (format match, never an encrypted entry, never the
//     /api/forbidden decoy, no media_urls ⇒ licensed path stays),
//   * the order inside togglePlay (progressive check before resolve+decrypt)
//     and the absence of any feed round trip there,
//   * the error fallback (straight to decrypt, never the decoy),
//   * resolveEncryptedAudioBlob single-flight and its non-blocking IDB write.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOWNLOADER_SOURCE = fs.readFileSync(path.join(ROOT, 'downloader.js'), 'utf8');

// Brace-matched block extraction that skips strings and comments — same helper
// as the other downloader.js source tests.
function extractBraceBlock(source, openIndex, what) {
  assert.notEqual(openIndex, -1, `expected a body brace for ${what}`);

  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i = source.indexOf('\n', i);
      if (i === -1) break;
      continue;
    }
    if (ch === '/' && next === '*') {
      i = source.indexOf('*/', i);
      assert.notEqual(i, -1, `unterminated block comment in ${what}`);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) break;
        i += 1;
      }
      assert.notEqual(i, source.length, `unterminated ${quote} literal in ${what}`);
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
    i += 1;
  }
  throw new Error(`unbalanced braces while extracting ${what}`);
}

function findClosingParen(source, parenOpen, what) {
  let depth = 0;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  assert.fail(`unbalanced parentheses while extracting ${what}`);
}

// The source text of a real `function name(...) { ... }` declaration.
function loadFunctionSource(source, name) {
  const decl = new RegExp(`^\\s*(?:async\\s+)?function ${name}\\(`, 'm');
  const match = source.match(decl);
  assert.ok(match, `expected downloader.js to declare ${name}`);

  const start = source.indexOf('function ' + name, match.index);
  const parenOpen = source.indexOf('(', start);
  const parenClose = findClosingParen(source, parenOpen, name);
  const body = extractBraceBlock(source, source.indexOf('{', parenClose), name);
  return `${source.slice(start, parenClose + 1)}${body}`;
}

// ---------------------------------------------------------------------------
// Pure picker
// ---------------------------------------------------------------------------

function loadPlaybackUrlHelpers() {
  const declarations = [
    loadFunctionSource(DOWNLOADER_SOURCE, 'pickProgressiveMediaEntry'),
    loadFunctionSource(DOWNLOADER_SOURCE, 'getProgressivePlaybackUrl')
  ].join('\n');

  // `pickProgressiveMediaEntry` calls isSunoDecoyUrl; the real implementation is
  // a one-line URL test, so a stub keeps the extraction surface small.
  const factory = new Function('isSunoDecoyUrl', `${declarations}
    return { pickProgressiveMediaEntry, getProgressivePlaybackUrl };`);
  return factory((url) => !!url && /forbidden/i.test(String(url)));
}

test('prefers the format-matching progressive entry', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();
  const song = {
    media_urls: [
      { url: 'https://cdn.example/clip.mp3', content_type: 'audio/mpeg' },
      { url: 'https://cdn.example/clip.m4a', content_type: 'audio/mp4' }
    ]
  };

  assert.equal(getProgressivePlaybackUrl(song, 'm4a'), 'https://cdn.example/clip.m4a');
});

test('an unknown format (e.g. a stale mp3 preference) still streams any playable asset', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();
  const song = {
    media_urls: [
      { url: 'https://cdn.example/clip.mp3', content_type: 'audio/mpeg' },
      { url: 'https://cdn.example/clip.m4a', content_type: 'audio/mp4' }
    ]
  };

  // MP3 was removed from the download UI on 2026-12-06 (Suno never advertises
  // an MP3 asset), but a stale 'mp3' preference must still stream something
  // playable via the any-playable fallback rather than the decrypt path.
  assert.equal(getProgressivePlaybackUrl(song, 'mp3'), 'https://cdn.example/clip.mp3');
});

test('falls back to any playable progressive asset when the format is absent', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();
  const song = { media_urls: [{ url: 'https://cdn.example/clip.mp3', content_type: 'audio/mpeg' }] };

  // The download preference is m4a, but streaming *something* beats decrypting.
  assert.equal(getProgressivePlaybackUrl(song, 'm4a'), 'https://cdn.example/clip.mp3');
});

test('never returns the encrypted entry, even when it is the only one', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();
  const song = {
    media_urls: [
      { url: 'https://cdn.example/enc.m4a', encoding: 'aes-ctr', content_type: 'audio/mp4' },
      { url: 'https://cdn.example/plain.m4a', content_type: 'audio/mp4' }
    ]
  };

  assert.equal(getProgressivePlaybackUrl(song, 'm4a'), 'https://cdn.example/plain.m4a');

  // MCP sends raw clip objects, so encoded entries can reach the picker.
  assert.equal(
    getProgressivePlaybackUrl({ media_urls: [{ url: 'https://cdn.example/enc.m4a', encoding: 'aes-ctr' }] }, 'm4a'),
    null,
    'an encoded entry must never reach the audio element'
  );
});

test('never returns the /api/forbidden decoy or a non-audio asset', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();

  assert.equal(
    getProgressivePlaybackUrl({ media_urls: [{ url: 'https://studio-api.example/api/forbidden' }] }, 'm4a'),
    null
  );
  assert.equal(
    getProgressivePlaybackUrl({ media_urls: [{ url: 'https://cdn.example/cover.png', content_type: 'image/png' }] }, 'm4a'),
    null
  );
});

test('missing media_urls returns null so the licensed decrypt path stays', () => {
  const { getProgressivePlaybackUrl } = loadPlaybackUrlHelpers();

  assert.equal(getProgressivePlaybackUrl({}, 'm4a'), null);
  assert.equal(getProgressivePlaybackUrl({ media_urls: [] }, 'm4a'), null);
  assert.equal(getProgressivePlaybackUrl(null, 'm4a'), null);
});

// ---------------------------------------------------------------------------
// togglePlay structure
// ---------------------------------------------------------------------------

test('togglePlay attempts the progressive stream before the licensed decrypt path', () => {
  const togglePlay = loadFunctionSource(DOWNLOADER_SOURCE, 'togglePlay');

  const progressiveIndex = togglePlay.indexOf('getProgressivePlaybackUrl(song, desiredFormat)');
  const decryptIndex = togglePlay.indexOf('resolveEncryptedAudioBlob(song)');

  assert.notEqual(progressiveIndex, -1, 'togglePlay must consult the progressive playback URL');
  assert.notEqual(decryptIndex, -1, 'togglePlay must keep the licensed decrypt fallback');
  assert.ok(
    progressiveIndex < decryptIndex,
    'the progressive stream must be attempted before downloading + decrypting the clip'
  );
});

test('the play path never spends a feed round trip on media_urls', () => {
  // normalizeLibraryClip stores only *unencoded* media_urls, and Suno currently
  // advertises only the encrypted asset (verified 2026-12-03). A feed lookup on
  // play therefore cannot produce a streamable URL — it only delays first sound.
  const togglePlay = loadFunctionSource(DOWNLOADER_SOURCE, 'togglePlay');

  assert.doesNotMatch(togglePlay, /fetch_songs_by_ids/);
  assert.doesNotMatch(togglePlay, /resolveProgressivePlaybackUrl/);
});

test('a failed progressive stream falls back straight to the licensed resolve', () => {
  const togglePlay = loadFunctionSource(DOWNLOADER_SOURCE, 'togglePlay');

  assert.match(togglePlay, /playbackSourceKind === 'progressive'/, 'the error handler must branch on the progressive source');
  assert.match(
    togglePlay,
    /Progressive stream failed, falling back to licensed resolve/,
    'the failure must fall back to the licensed decrypt path'
  );
  assert.doesNotMatch(togglePlay, /forceRefresh: true/, 'there is no refreshable feed entry to retry');
});

test('the raw-URL fallback never plays the /api/forbidden decoy', () => {
  const togglePlay = loadFunctionSource(DOWNLOADER_SOURCE, 'togglePlay');

  assert.match(togglePlay, /!isSunoDecoyUrl\(rawUrl\)/);
});

// ---------------------------------------------------------------------------
// resolveEncryptedAudioBlob: single flight + non-blocking cache write
// ---------------------------------------------------------------------------

function loadResolveEncryptedAudioBlob(overrides = {}) {
  const declaration = loadFunctionSource(DOWNLOADER_SOURCE, 'resolveEncryptedAudioBlob');
  const factory = new Function(
    'sendMessageWithRetry', 'saveAudioBlobToIDB', 'base64ToBytes', 'encryptedAudioResolves',
    `${declaration}\nreturn resolveEncryptedAudioBlob;`
  );

  const state = { sends: 0, saves: [], gate: null, savePromise: null };
  state.gate = new Promise(resolve => { state.releaseGate = resolve; });

  const fn = factory(
    overrides.sendMessageWithRetry || (async () => {
      state.sends += 1;
      await state.gate;
      return { ok: true, data: 'AAAA' };
    }),
    overrides.saveAudioBlobToIDB || ((songId, blob, opts) => {
      state.saves.push({ songId, blob, opts });
      return state.savePromise || Promise.resolve();
    }),
    (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
    new Map()
  );

  return { fn, state };
}

test('a play and the auto-cache writer share one resolve instead of two downloads', async () => {
  const { fn, state } = loadResolveEncryptedAudioBlob();
  const song = { id: 'clip-1', audio_url: 'https://cdn.example/enc.m4a' };

  const played = fn(song);
  const autoCached = fn(song, { autoCached: true });
  state.releaseGate();

  const [a, b] = await Promise.all([played, autoCached]);

  assert.equal(state.sends, 1, 'the clip must be downloaded and decrypted once');
  assert.equal(a, b, 'both callers must receive the same Blob');
  assert.equal(state.saves.length, 1, 'the blob must be written to IDB once');
  assert.equal(state.saves[0].opts.autoCached, true, 'the shared record must keep the auto_cached tag');
});

test('the first caller wins the auto_cached flag in either order', async () => {
  const { fn, state } = loadResolveEncryptedAudioBlob();
  const song = { id: 'clip-2', audio_url: 'https://cdn.example/enc.m4a' };

  const autoCached = fn(song, { autoCached: true });
  const played = fn(song);
  state.releaseGate();
  await Promise.all([autoCached, played]);

  assert.equal(state.saves.length, 1);
  assert.equal(state.saves[0].opts.autoCached, true);
});

test('playback does not wait for the IndexedDB write', async () => {
  const { fn, state } = loadResolveEncryptedAudioBlob();
  state.savePromise = new Promise(() => {}); // a write that never settles

  const pending = fn({ id: 'clip-3', audio_url: 'https://cdn.example/enc.m4a' });
  state.releaseGate();
  const blob = await pending;

  assert.equal(blob.size, 3, 'the Blob must be returned before the save resolves');
  assert.equal(state.saves.length, 1, 'the save must still be started');
});

test('the cache write is fired without await', () => {
  const resolve = loadFunctionSource(DOWNLOADER_SOURCE, 'resolveEncryptedAudioBlob');

  assert.match(resolve, /void saveAudioBlobToIDB\(/, 'the write must be fire-and-forget');
  assert.doesNotMatch(resolve, /await saveAudioBlobToIDB\(/);
});
