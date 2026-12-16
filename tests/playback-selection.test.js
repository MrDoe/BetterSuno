// tests/playback-selection.test.js
//
// Playback is latest-request-wins. A song selection starts a new generation;
// cache reads, encrypted resolves, progressive fallbacks, media error handlers
// and play() rejections from an older generation must never re-attach a source,
// call play(), change playback state, or revoke the current track's blob URL.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOWNLOADER_SOURCE = fs.readFileSync(path.join(ROOT, 'downloader.js'), 'utf8');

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

function loadFunctionSource(source, name) {
  const decl = new RegExp(`^\\s*(?:async\\s+)?function ${name}\\(`, 'm');
  const match = source.match(decl);
  assert.ok(match, `expected downloader.js to declare ${name}`);
  const start = source.indexOf('function ' + name, match.index);
  const parenOpen = source.indexOf('(', start);
  const parenClose = findClosingParen(source, parenOpen, name);
  const body = extractBraceBlock(source, source.indexOf('{', parenClose), name);
  const asyncPrefix = /\basync\s+function\b/.test(match[0]) ? 'async ' : '';
  return `${asyncPrefix}${source.slice(start, parenClose + 1)}${body}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

function createAudioStub({ playPromises = [] } = {}) {
  const listeners = new Map();
  return {
    paused: true,
    src: '',
    currentTime: 0,
    playCalls: 0,
    loads: 0,
    playPromises: [...playPromises],
    pause() {
      this.paused = true;
    },
    removeAttribute(name) {
      if (name === 'src') this.src = '';
    },
    load() {
      this.loads += 1;
      this.currentTime = 0;
    },
    play() {
      this.playCalls += 1;
      this.paused = false;
      const next = this.playPromises.length ? this.playPromises.shift() : null;
      return next || Promise.resolve();
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    emit(type) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn();
      }
    }
  };
}

function createPlaybackHarness(overrides = {}) {
  const functionNames = [
    'isCurrentPlaybackRequest',
    'revokeBlobUrl',
    'clearActiveAudioErrorHandler',
    'clearPendingMcpSeek',
    'detachAudioSource',
    'dropCurrentBlobUrl',
    'invalidatePlaybackWork',
    'stopPlayback',
    'pausePlayback',
    'armPendingMcpSeek',
    'resumeAttachedAudio',
    'toggleCurrentAudioPlayback',
    'togglePlay'
  ];
  const declarations = functionNames
    .map(name => loadFunctionSource(DOWNLOADER_SOURCE, name))
    .join('\n\n');

  const audioElement = createAudioStub({ playPromises: overrides.playPromises || [] });
  const playbackStates = [];
  const marked = [];
  const createdUrls = [];
  const revokedUrls = [];
  let urlCounter = 0;
  const urlApi = {
    createObjectURL(blob) {
      const url = `blob:test-${++urlCounter}`;
      createdUrls.push({ url, blob });
      return url;
    },
    revokeObjectURL(url) {
      revokedUrls.push(url);
    }
  };
  const miniPlayer = { style: {} };
  const playerTitle = { textContent: '' };
  const playPauseBtn = { innerHTML: '', textContent: '' };
  const songMap = new Map();
  const dependencies = {
    audioElement,
    miniPlayer,
    playerTitle,
    playPauseBtn,
    setPlaybackState: (state) => { playbackStates.push(state); },
    updatePlayerProgressUi() {},
    updatePlayerTabUi() {},
    refreshVisibleSongPlaybackState() {},
    haptic() {},
    markSongPlayed: (songId) => { marked.push(songId); return true; },
    autoCachePlayedSong() {},
    getAudioBlobFromIDB: async (songId) => (
      typeof overrides.getAudioBlob === 'function' ? overrides.getAudioBlob(songId) : null
    ),
    getSelectedFormat: () => 'm4a',
    getProgressivePlaybackUrl: (song, format) => (
      typeof overrides.getProgressivePlaybackUrl === 'function'
        ? overrides.getProgressivePlaybackUrl(song, format)
        : null
    ),
    resolveEncryptedAudioBlob: (song) => (
      typeof overrides.resolveEncrypted === 'function'
        ? overrides.resolveEncrypted(song)
        : Promise.reject(new Error('no encrypted resolver configured'))
    ),
    getPlayableAudioUrl: (song) => song?.audio_url || '',
    isSunoDecoyUrl: (url) => !!url && /forbidden/i.test(String(url)),
    getSongLookupMap: () => songMap,
    URL: urlApi
  };

  const keys = Object.keys(dependencies);
  const controller = new Function(
    ...keys,
    `
    let currentPlayingSongId = null;
    let currentBlobUrl = null;
    let playbackRequestGeneration = 0;
    let playbackIsLoading = false;
    let audioSourceAttached = false;
    let lastPlaybackUiSongId = null;
    let activeAudioErrorHandler = null;
    let activeMcpSeekHandler = null;
    ${declarations}
    return {
      togglePlay,
      pausePlayback,
      stopPlayback,
      toggleCurrentAudioPlayback,
      getState() {
        return {
          currentPlayingSongId,
          currentBlobUrl,
          playbackRequestGeneration,
          playbackIsLoading,
          audioSourceAttached,
          lastPlaybackUiSongId,
          activeAudioErrorHandler,
          activeMcpSeekHandler
        };
      }
    };
    `
  )(...keys.map(key => dependencies[key]));

  return {
    ...controller,
    audioElement,
    miniPlayer,
    playerTitle,
    playPauseBtn,
    playbackStates,
    marked,
    createdUrls,
    revokedUrls,
    songMap
  };
}

const SONG_A = { id: 'clip-a', title: 'A', audio_url: 'https://cdn.example/a.m4a', audio_encrypted: true };
const SONG_B = { id: 'clip-b', title: 'B', audio_url: 'https://cdn.example/b.m4a', audio_encrypted: true };
const SONG_C = { id: 'clip-c', title: 'C', audio_url: 'https://cdn.example/c.m4a', audio_encrypted: true };
const BLOB_A = { size: 1, name: 'a' };
const BLOB_B = { size: 2, name: 'b' };
const BLOB_C = { size: 3, name: 'c' };

test('a stale cached-audio read cannot replace a newer track', async () => {
  const readA = deferred();
  const harness = createPlaybackHarness({
    getAudioBlob: (songId) => songId === SONG_A.id ? readA.promise : Promise.resolve(BLOB_B)
  });

  const playA = harness.togglePlay(SONG_A);
  const playB = harness.togglePlay(SONG_B);
  await playB;

  const stateAfterB = harness.getState();
  assert.equal(stateAfterB.currentPlayingSongId, SONG_B.id);
  assert.equal(harness.audioElement.src, stateAfterB.currentBlobUrl);
  assert.equal(harness.audioElement.playCalls, 1);

  readA.resolve(BLOB_A);
  await playA;

  const state = harness.getState();
  assert.equal(state.currentPlayingSongId, SONG_B.id, 'the latest selection stays current');
  assert.equal(harness.audioElement.src, state.currentBlobUrl, 'the stale read must not re-attach A');
  assert.equal(harness.audioElement.playCalls, 1, 'the stale request must not call play()');
  assert.equal(harness.createdUrls.length, 1, 'no blob URL is created for the superseded track');
});

test('out-of-order encrypted resolves only attach the latest track', async () => {
  const resolveA = deferred();
  const resolveB = deferred();
  const harness = createPlaybackHarness({
    getAudioBlob: () => Promise.resolve(null),
    resolveEncrypted: (song) => song.id === SONG_A.id ? resolveA.promise : resolveB.promise
  });

  const playA = harness.togglePlay(SONG_A);
  const playB = harness.togglePlay(SONG_B);

  resolveB.resolve(BLOB_B);
  await playB;
  const urlB = harness.getState().currentBlobUrl;
  assert.equal(harness.audioElement.src, urlB);
  assert.equal(harness.audioElement.playCalls, 1);

  resolveA.resolve(BLOB_A);
  await playA;

  const state = harness.getState();
  assert.equal(state.currentPlayingSongId, SONG_B.id);
  assert.equal(harness.audioElement.src, urlB, 'B keeps its source after A resolves late');
  assert.equal(harness.audioElement.playCalls, 1, 'A must not play over B');
  assert.deepEqual(harness.revokedUrls, [], 'the current blob URL is not revoked');
});

test('stop while resolving cancels the pending track completely', async () => {
  const resolveA = deferred();
  const harness = createPlaybackHarness({
    getAudioBlob: () => Promise.resolve(null),
    resolveEncrypted: () => resolveA.promise
  });

  const playA = harness.togglePlay(SONG_A);
  harness.stopPlayback();

  resolveA.resolve(BLOB_A);
  await playA;

  const state = harness.getState();
  assert.equal(state.currentPlayingSongId, null);
  assert.equal(state.playbackIsLoading, false);
  assert.equal(harness.audioElement.src, '', 'stop detaches the previous source');
  assert.equal(harness.audioElement.playCalls, 0, 'a stopped resolve must never start playback');
  assert.equal(harness.playbackStates.at(-1), 'paused');
});

test('pausing during loading cancels late completion and a later play reloads the same track', async () => {
  const readA = deferred();
  let cacheRead = readA.promise;
  const harness = createPlaybackHarness({
    getAudioBlob: () => cacheRead
  });

  const firstPlay = harness.togglePlay(SONG_A);
  harness.pausePlayback();

  readA.resolve(BLOB_A);
  await firstPlay;
  assert.equal(harness.getState().currentPlayingSongId, SONG_A.id, 'pausing keeps the selected track');
  assert.equal(harness.getState().playbackIsLoading, false);
  assert.equal(harness.audioElement.src, '');
  assert.equal(harness.audioElement.playCalls, 0, 'the paused loader must stay silent');

  cacheRead = Promise.resolve(BLOB_A);
  await harness.togglePlay(SONG_A);

  assert.equal(harness.audioElement.playCalls, 1, 'pressing play again starts a fresh request');
  assert.ok(harness.getState().currentBlobUrl, 'the reloaded track gets a source');
  assert.deepEqual(harness.marked, [SONG_A.id], 'a pause/reload must not count as a second play');
});

test('a stale play() rejection cannot pause the newly selected track', async () => {
  const rejectA = deferred();
  const harness = createPlaybackHarness({
    getAudioBlob: (songId) => Promise.resolve(songId === SONG_A.id ? BLOB_A : BLOB_B),
    playPromises: [rejectA.promise]
  });

  await harness.togglePlay(SONG_A);
  await harness.togglePlay(SONG_B);
  const statesBeforeRejection = harness.playbackStates.slice();

  rejectA.reject(new Error('AbortError: old play request'));
  await flushMicrotasks();

  assert.equal(harness.getState().currentPlayingSongId, SONG_B.id);
  assert.deepEqual(harness.playbackStates, statesBeforeRejection,
    'the stale rejection must not emit a paused state for the new track');
});

test('a stale progressive-stream fallback cannot overwrite the latest track', async () => {
  const resolveA = deferred();
  const harness = createPlaybackHarness({
    getAudioBlob: () => Promise.resolve(null),
    getProgressivePlaybackUrl: (song) => song.id === SONG_A.id ? 'https://cdn.example/a-progressive.m4a' : null,
    resolveEncrypted: (song) => song.id === SONG_A.id ? resolveA.promise : Promise.resolve(BLOB_B)
  });

  await harness.togglePlay(SONG_A);
  assert.equal(harness.audioElement.src, 'https://cdn.example/a-progressive.m4a');
  harness.audioElement.emit('error'); // starts the async licensed fallback for A

  await harness.togglePlay(SONG_B);
  const urlB = harness.getState().currentBlobUrl;
  const playCallsAfterB = harness.audioElement.playCalls;

  resolveA.resolve(BLOB_A);
  await flushMicrotasks();

  assert.equal(harness.getState().currentPlayingSongId, SONG_B.id);
  assert.equal(harness.audioElement.src, urlB, 'B keeps its blob source');
  assert.equal(harness.audioElement.playCalls, playCallsAfterB, 'the stale fallback must not play');
  assert.deepEqual(harness.revokedUrls, [], 'the stale fallback must not revoke B');
});

test('MCP start_time seeks apply only to their own playback request', async () => {
  const harness = createPlaybackHarness({
    getAudioBlob: (songId) => Promise.resolve(
      songId === SONG_A.id ? BLOB_A : songId === SONG_B.id ? BLOB_B : BLOB_C
    )
  });

  await harness.togglePlay(SONG_A, { startTime: 25 });
  await harness.togglePlay(SONG_B, { startTime: 10 });
  harness.audioElement.emit('playing');

  assert.equal(harness.audioElement.currentTime, 10, 'only B’s start_time is applied');

  await harness.togglePlay(SONG_C, { startTime: 40 });
  harness.stopPlayback();
  harness.audioElement.emit('playing');
  assert.equal(harness.audioElement.currentTime, 0, 'stop removes the pending seek listener');
});

test('switching tracks revokes only the previous blob URL and stop revokes the current one', async () => {
  const harness = createPlaybackHarness({
    getAudioBlob: (songId) => Promise.resolve(songId === SONG_A.id ? BLOB_A : BLOB_B)
  });

  await harness.togglePlay(SONG_A);
  const urlA = harness.getState().currentBlobUrl;
  await harness.togglePlay(SONG_B);
  const urlB = harness.getState().currentBlobUrl;

  assert.notEqual(urlA, urlB);
  assert.deepEqual(harness.revokedUrls, [urlA], 'only A is revoked after switching to B');

  harness.stopPlayback();
  assert.deepEqual(harness.revokedUrls, [urlA, urlB], 'stop revokes the current source once');
});
