// tests/download-formats.test.js
//
// The download dialog offers exactly three audio formats: M4A (stream), WAV
// (local render) and WAV (1 credit). The MP3 option was removed on 2026-12-06:
// Suno advertises only the encrypted m4a-opus asset, so "MP3" never produced
// an MP3 file — it silently saved the M4A stream instead. This test pins the
// removal so the option does not creep back in.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

test('the download dialog offers no MP3 format', () => {
  const content = read('content.js');
  assert.doesNotMatch(content, /formatMp3/);
  assert.doesNotMatch(content, /value="mp3"/);

  // The three remaining formats must stay.
  for (const value of ['m4a', 'wav', 'wav_credit']) {
    assert.match(content, new RegExp(`value="${value}"`), `format ${value} must remain in the dialog`);
  }
});

test('the download path has no mp3 container logic', () => {
  const background = read('background.js');
  assert.doesNotMatch(background, /requested === 'mp3'/);
  assert.doesNotMatch(background, /no direct MP3 asset advertised/);
});

test('the content-script format helpers have no mp3 branch', () => {
  const downloader = read('downloader.js');
  assert.doesNotMatch(downloader, /requested === 'mp3'/);
  assert.doesNotMatch(downloader, /formatMp3/);
});
