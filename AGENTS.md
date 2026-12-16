# BetterSuno — Agent Guide

## Build
- `node build.js` → `dist/chrome/` + `dist/firefox/` (arg `chrome`/`firefox` for one).
- `npm run verify` → syntax check + `node:test` + build both targets. **Run this before declaring any change done** (see Verification below).
- Load unpacked: `dist/chrome/` (`chrome://extensions`) or `dist/firefox/` (`about:debugging#/runtime/this-firefox`).

### Release scripts
`npm run bump:firefox` bumps `package.json` + `manifest.json` to the next patch and rebuilds the Firefox target. It does **not** sign. It was called `sign-firefox` until 2026-10-01, which overclaimed: running it silently took 2.5.0 → 2.5.1 during the 2.5.0 release. Do not rename it back — the name is the fix, not the behaviour. Actual signing is `npx web-ext sign --config ~/.web-ext-config.mjs --source-dir dist/firefox --artifacts-dir web-ext-artifacts --no-input`; note that `web-ext sign` also *submits* to AMO.

## Architecture
| File | Role |
|------|------|
| `background.js` | ES-module SW (Chrome) / persistent (FF): Clerk auth, notification polling, song-fetch proxy, playlist mutations, **WS client to MCP**. |
| `content.js` | IIFE content script: injects panel UI (runs before `downloader.js`). |
| `downloader.js` | IIFE content script: library, batch download, playlists, mini player (`togglePlay`), comments; runtime message listener ~L4211. |
| `content-fetcher.js` | MAIN-world injected fetcher for the song library. |
| `content-idb.js` / `idb-store.js` | Frontend / background IndexedDB wrappers (same DB, separate contexts). |
| `idb-helpers.js` | Shared IDB utils. |
| `offscreen.js` | Chrome-only offscreen polling doc. |
| `lib/auth-state.js` `lib/identity.js` `lib/ownership.js` `lib/util.js` `lib/audio-filename.js` | **Pure logic** (auth allowlists, JWT claim decoding, ownership gate, string helpers, audio download filename rules), imported by `background.js`. Split out so `node:test` can import it — the service worker cannot be. New pure logic goes here. |
| `build.js` | Copies `SHARED_FILES` + `SHARED_DIRS`; `verifyRelativeImports()` fails the build when a module is not shipped. |

Content scripts ↔ `background.js` via `chrome.runtime.sendMessage`. `content.js` builds the DOM, `downloader.js` consumes it.
DB `BetterSunoicationsDB` v4: `tabStates`, `songsList`, `userPreferences`, `audioCache`, `imageCache`, `imageCacheMeta`.

`audioCache` has two record classes. Untagged records (manual **Save to DB**, and any plain play of an encrypted clip) age out after 7 days via `evictStaleBlobs`. Records with `auto_cached: true` (written only by Settings → **Auto-cache songs I listen to**, via `downloader.cacheSongInDb(song, { autoCached: true })`) are exempt from the age sweep and survive until the 500 MB `evictBySize` trim or **Delete from DB** — that exemption is the point of the feature. Both `saveAudioBlobToIDB` and `resolveEncryptedAudioBlob` take the flag so the encrypted and plain paths tag identically.

`content-fetcher.js` keeps private copies of `normalizeHandle`/`pickFirstNonEmptyString` **on purpose**: it is MAIN-world injected as a classic script and cannot use ES module imports. Don't "deduplicate" it.

## Library scroll performance
The library list is **infinite-scroll, not virtualised** — rows are appended in batches of 40 and never removed, so any per-row work scales with the library size. Four rules keep scrolling smooth (fixed 2026-10-20, guard: `tests/library-scroll-performance.test.js`):

- **Never measure rows.** `getVisibleSongIds()` reads the `IntersectionObserver` map (`visibleSongItems`, root `songList`, `rootMargin: '80px 0px 80px 0px'` — the same 80px buffer the old `getBoundingClientRect` scan used). The old scan survives as `scanVisibleSongIdsByRect()` but only answers until the observer has reported once (`visibleObserverHasReported`); do not put a `getBoundingClientRect()` loop back on the scroll path.
- **Two song→element maps, not one.** `songItemCache` = creation cache (`delete` means "rebuild next time"; the old element is still rendered). `renderedSongItems` = the element currently in the DOM. Anything refreshing a rendered row must read `renderedSongItems` and guard with `oldItem.parentNode !== songList` — reading `songItemCache` breaks the 💾 chip that `autoCachePlayedSong()` paints.
- **Look songs up by id, never by `.find()`.** `getSongLookupMap()` is memoised on the identity of `allSongs`/`playlistSongs` (both are always reassigned, never mutated in place). `getActiveSongs().find(...)` per visible id was O(songs × visible).
- **The list is reconciled, not rebuilt.** `renderSongList` diffs the old and new element sequences by element identity (longest common prefix + suffix) and only moves the rows outside that window. `getOrCreateSongListItem()` reuses the cached row and **carries the thumbnail element over** when the image did not change — that is what stops a metadata refresh from re-requesting the cover art. The row count is rounded **up** to a whole batch of 40, exactly like the old chunk loop; rounding down would silently shrink the list on every metadata update.
- **`content-visibility: auto` needs `contain-intrinsic-size`.** Without it a skipped `.song-item` collapses to zero height and the list jumps. Intrinsic size = real row height: 65px desktop, 93px under `max-width: 768px`; the test derives both from `content.css`, so changing the thumbnail or padding without updating them fails the build.
- **Background updates coalesce; scrolling flushes first.** `mergeSongs()` and `applySongMetadataUpdates()` update the sorted model and call `applyFilter({ defer: true })`, which queues one animation-frame reconciliation with merged `preserveScroll` / maximum `minimumRenderCount`. `renderSongListChunk()` calls `flushSongListReconciliation()` before using `renderedSongCount`, and `songs_fetched` / `fetch_stopped` / `fetch_error` flush at run end. Immediate search/filter/sort actions cancel the pending queue; direct `renderSongList()` also supersedes it. Visible metadata refreshes call `scheduleLibrarySave()` and flush only after their queue drains while `currentFetchMode === 'idle'`; during a crawl the terminal event owns the save.
- **Playback repaints are O(1).** `refreshVisibleSongPlaybackState()` looks up only `lastPlaybackUiSongId` and `currentPlayingSongId` in `renderedSongItems`; never add a `querySelectorAll('.song-item')` scan to a playback event.

`updateSelectedCount()` is a single pass, and the infinite-scroll path skips it (`renderSongListChunk(count, { updateCount: false })`) — appending rows of the same filtered list cannot change the counters.

## Thumbnail cache
Every library cover is cached in IndexedDB and rendered from a blob URL; the network is a miss path, not the default. Added 2026-10-29 (guards: `tests/thumbnail-cache.test.js`, `tests/thumbnail-loader.test.js`).

- **`imageCache` (blob) + `imageCacheMeta` (blob-free sidecar)**, both keyed by `songId`. A hit requires `meta.url === currentCoverUrl`; a regenerated cover is therefore a miss, never a stale image. `imageCacheMeta` is what startup/eviction/usage read — **never `getAll()` the blob store just to enumerate it**.
- **Uncapped by design** (user decision 2026-10-29): no image TTL, no image size cap, and `evictStaleBlobs` no longer touches images at all. A cover is a few KB; evicting it only buys a re-download. `Delete from DB` / `Delete Library` are the explicit reclaim paths (`deleteImageBlobFromIDB` clears both stores; the latter also clears the in-memory state).
- **`cachedSongIds` is audio-only.** Do not gate image reads on it again — that was the old bug: only "Save to DB" songs ever looked in `imageCache`.
- **Render path:** `createSongListItem` creates an `<img>` with no `src` and calls `hydrateThumbnail()`. Order: in-memory object-URL LRU → `getImageBlobFromIDB` → network queue. Never assign a remote URL first (that reintroduces the scroll race); the container gradient is the placeholder. While the list is hidden (panel closed) cache reads still paint but the network is deferred; `refreshCurrentVisibleSongMetadata` re-hydrates on panel open/scroll.
- **Loader:** 6 concurrent fetches, deduped by `songId|url` while queued *and* in flight, rows promoted to the front by the visibility observer, next 40 covers prefetched by `renderSongList` / `renderSongListChunk` (skipped when `navigator.connection.saveData` or the list is not visible). Failures fall back to a direct `img.src` once and are not retried; oversize/non-image responses are rejected.
- **`?width` is an allowlist.** Suno's transform accepts only **100, 256, 360, 720**; anything else returns 403 with an empty JSON body (the old `?width=64` save was therefore a silent no-op). Keep 100 unless a larger thumbnail is genuinely needed.
- **Row recycling:** async completions resolve the live row through `renderedSongItems` (with the `parentNode === songList` guard); a synchronous hit paints the element still being built. Object URLs are LRU-capped at 300 and revoked on eviction, not on `load`.
- Both DB wrappers must stay on the same version (now **4**); `db.onversionchange` closes the connection so an old tab cannot block the upgrade.

## Uncached playback (encrypted audio)
Every clip's audio is encrypted, so `<audio>` cannot stream it: a cold play waits for the whole
file (~2.5 MB, 0.5–0.9 s on a warm link) before the first sound. Verified 2026-12-03 on a public
clip: the `media_urls` entry is AES ciphertext despite `delivery:"progressive"`, and the decrypted
payload is a **plain, non-fragmented faststart MP4** (`ftyp → moov(29 KB) → free → mdat`, no
`moof`/`sidx`), so MSE/`SourceBuffer` cannot take it either. Suno's own player ends up in the same
download-then-`blob:` model when its `/_sw-mango/manifest.m3u8` HLS attempt fails. True streaming
would need an MP4→fMP4 remuxer or a WebCodecs `AudioDecoder` pipeline — do not attempt it casually.
Guard: `tests/playback-url-selection.test.js`.

- **Playback is latest-request-wins.** `togglePlay(song, { startTime })` increments `playbackRequestGeneration`; every cache read, encrypted resolve, progressive/raw fallback, `play()` rejection and media error handler checks `isCurrentPlaybackRequest(generation, songId)` before touching `audioElement` or playback UI. `stopPlayback()` / `pausePlayback()` invalidate pending work, detach the source and clear MCP seeks; only the old and new rows are repainted. MCP `start_time` is armed inside `togglePlay` and cleared on selection/stop. Guard: `tests/playback-selection.test.js`.
- **`resolveEncryptedAudioBlob` is single-flight.** A play and the auto-cache writer both ask for
  the same clip; the map keyed by song id shares one license+download+decrypt. `autoCached`
  accumulates across joiners, so a plain play that joins an auto-cache resolve still writes an
  `auto_cached` record. (Before this they raced two full downloads and halved each other.)
- **License ∥ media** in `lib/suno-audio.js` `resolveSunoAudioBytes`: the rights key gates only
  decryption, so both requests are issued together. Do not serialize them again.
- **The IDB write is fire-and-forget** (`void saveAudioBlobToIDB(...)`). Awaiting it puts a 2.5 MB
  disk write between the response and `audioElement.src`.
- **Never fetch the feed on the play path.** `normalizeLibraryClip` stores only *unencoded*
  `media_urls`, and Suno currently advertises only the encrypted asset, so that lookup can never
  produce a streamable URL — it only adds a round trip. The unencoded-entry picker stays because it
  costs nothing and streams natively if such an entry ever returns.
- Fallback order: cached blob → unencoded progressive URL → licensed decrypt → raw `audio_url`
  only when it is not the `/api/forbidden` decoy. A failed progressive stream goes straight to the
  licensed resolve (there is no refreshable feed entry to retry).

## Song ownership in the panel
`isSongFromOtherArtist` decides the 👤 badge, the Download button, and whether a song can be saved as a file. Three rules (fixed 2026-10-20, guard: `tests/library-ownership.test.js`):

- The API's `is_owned_by_current_user` is authoritative in **both** directions. It used to be checked only for `false`, so an explicitly-owned song could still be misclassified.
- The background sends the resolved identity with the library payload (`currentUserIds` on `songs_fetched` / `songs_page_update`). Compare `owner_user_id` against that **set** — the identity carries several aliases (Suno uuid, Clerk id, `sub`) and a clip's owner id is only one of them.
- **Never block on a guess.** With no identity evidence nothing is blocked: a false block costs the user their own song (same policy as `lib/ownership.js`). The old `sunoUserId = allSongs[0].owner_user_id` heuristic is gone — one foreign song at the head of the list misclassified the whole library.

## Library filters are tri-state
Liked, Stems, Public, Offline and Unplayed are **off → include → exclude**, not binary checkboxes (guard: `tests/library-filters.test.js`).

- **The explicit state is `data-filter-state`; the native checkbox is a mirror.** `checked` means include, `indeterminate` means exclude. A click flips `.checked` before `change` fires, so never read it back — use `getFilterState()` / `setFilterState()` / `cycleFilterState()`.
- **Persistence stores strings** in the existing keys (`sunoFilterLiked`, `sunoFilterStems`, `sunoFilterPublic`, `sunoFilterOffline`). Legacy booleans decode `true → include`, `false → off`; Public still defaults to `include`. **Unplayed is deliberately not persisted** and starts `off` on every page load.
- **Exclude is visible three ways**: the native indeterminate dash (red via `accent-color`), a red struck-through label with `✕` (`content.css`), and a dynamic `aria-label` (`"Liked: exclude"`). Do not rely on colour alone.
- **Matching goes through `matchesTriState`.** The currently playing song is always kept by the Unplayed filter; `markSongPlayed()` re-renders whenever Unplayed is not `off`, so both directions update.
- **The empty-state message** says "No offline songs cached yet" only when Offline is in **include**; exclude uses the generic "No songs match" message.

## Model labels and Model filter
Song clips carry `model_name` + `major_model_version`, but not every model is a clean pair: V6-Wild clips can report `model_name: "chirp-hawk"` with `major_model_version: "v6-wild"`, Studio exports are `metadata.type === "studio_export"` (`model_name: "chirp-chirp"`, empty major), and Speech clips set `metadata.is_speech === true`. `getSongModelKey()` in `downloader.js` is the single resolver; both `getModelVersionLabel()` and `matchesModelFilter()` use it. The library normalizers store `is_speech` and `is_studio_export` booleans (same field-set invariant as `model_name`, carried by `mergeSongMetadata` and `content-fetcher.js`). The Model filter offers V6.1 / V6.1-Wild / Studio / Speech / 4.5+ / V6-Wild / V6-Mini alongside the older versions; `chirp-bluejay` is V4.5+ and `chirp-auk` is V4.5. Speech/Studio match only their own categories. Guard: `tests/library-filters.test.js`, `tests/normalizer-field-set.test.js`.

## Panel open path
The star (bell) and the toolbar icon must open instantly and always — including on a stale session (extension updated, service worker asleep, IndexedDB blocked). Guards: `tests/panel-open-performance.test.js`, `tests/panel-launch.test.js`.

- **Never put a round trip in front of the first paint.** `refresh()` renders the cached notification list before `claimRefreshHost()` / `contentFetchExisting`. Library rows are local IndexedDB data; `loadFromStorage()` must not await eviction or the DB-usage estimate (both deserialise every cached audio blob) — they run in `whenIdle()`.
- **The automatic "check for new songs" pass is idle-scheduled**, not started 100 ms after load. A crawl at page load competes with the first open for the token and the main thread.
- **A star/toolbar open also asks for new songs.** `showPanel()` dispatches `bettersuno:check-new-songs` on every open (whatever tab is active); the downloader defers `checkForNewSongs()` through `whenIdle(..., 1500)`. It skips a dead extension context, a failed library read, an empty library, an in-flight fetch, and repeats inside **60 s** (`NEW_SONG_SCAN_MIN_INTERVAL_MS`). The cooldown only advances when a scan actually starts.
- **An invalid extension context keeps the panel.** `chrome.runtime.id` disappears after an extension update; the old code removed `root`, so the first star tap after an update made the panel vanish. It now inserts a "Reload this page" banner.
- **`loadSongsFromIDB()` returns `null` when the read fails**, `[]` only for a genuinely empty library. A failed read must never fall through to the `confirm()`-gated full refresh, and every panel open retries it.
- **The toolbar icon has a second chance.** When `tabs.sendMessage` rejects, `openPanelInTab()` dispatches `bettersuno:show-panel` on the document (this reaches an orphaned content script, which runtime messages cannot) or injects `content.css` + the content scripts when the panel DOM is absent.
- `sendMessageWithRetry()` stops after one attempt when the extension context is gone, and the startup probes (`get_fetch_state`, `get_download_state`) use `retries: 2`; only the library crawl keeps the full budget.

## Verification
`npm run verify` = `node --check` on every runtime source and test file, `node --test tests/*.test.js`, then `node build.js` for both targets. CI runs the same (`.github/workflows/verify.yml`). There are no runtime or dev dependencies; the toolchain is pure Node.

`node --check` alone is **not** sufficient — it passes on valid-but-wrong code. `tests/service-worker-smoke.test.js` loads `background.js` against a stubbed `chrome` to prove the module graph resolves, and asserts exactly one `onMessage` listener is registered. **Add a test with every fix**; a fix without one is how the same class of bug ships twice.

## Browser differences (Chrome vs Firefox)
SW vs persistent bg; offscreen polling vs inline `ffPollOnce`; `world:"MAIN"` (`__session` cookie read) vs `wrappedJSObject`; `build.js` adds `browser_specific_settings.gecko` for FF. Note `offscreen` is **not** in `manifest.permissions` at all — the MV3 offscreen API needs no permission declaration, so the old "strips the offscreen perm" filter in `build.js` is a no-op.

## Auth & token
`background.js` needs a Bearer token; **a live `suno.com` tab is still required** (it is the only context that can read the cookie). Cached 45 min, refreshed by alarm, pushed to MCP over WS on connect/refresh.

**`window.Clerk` no longer exists (verified 2026-09-27, Chrome 153).** On a signed-in session, `window.Clerk` is `undefined` on `/create`, `/discover` and `/explore` alike: zero `clerk` globals, zero of 127 `<script>` tags referencing Clerk, no Clerk DOM node. The old `window.Clerk.session.getToken()` path therefore always returned `no-clerk` — that was the real cause of "not acquiring a valid token", not retry tuning. Do not "fix" this by re-adding Clerk SDK waits.

Token sources, in order:
1. **Clerk page context** — `window.Clerk.session.getToken()` (kept as primary in case Suno re-exposes it; currently always absent).
2. **Page-context `__session` cookie** — read from `document.cookie` in the MAIN-world injection. The cookie is **not httpOnly** and is a 3-segment JWT (~1681 chars).
3. **Cookie API `__session`** — via `chrome.cookies`, same JWT.

Sources 2 and 3 are **server-validated** against `GET /api/notification/v2?page=1` before being cached (`validateBearerToken`), so a stale cookie yields a precise reason instead of a 401 loop. A bogus token returns 401 on that endpoint, so the probe genuinely discriminates. Never cache an unvalidated cookie token.

**Do not hardcode the token shape.** The bare-string contract is bundle-derived only — it was never confirmed against an authenticated `getToken()` call, because there is no longer a Clerk global to call.

## Generation (`POST /api/generate/v2-web/`)
- Pre-call `POST /api/c/check` `{ctype:"generation"}`. The response's `captcha_version` is **1 = hCaptcha, 2 = Turnstile**; `required:true` means a token is needed. MCP asks the extension to solve it and forwards `captcha_version` in the `captcha_required` WS message. The extension only solves Turnstile — it fails fast with a clear error for hCaptcha (Suno's own fallback when Turnstile times out). `handleMcpCaptchaRequest` prefers a `/create` tab and tries, in order: (1) reuse a fresh token from an existing Turnstile widget (and `reset`s it afterwards so the next call gets a new one), (2) `turnstile.execute()` on an existing widget, (3) render its own widget with a visible "tick the checkbox" hint (110s wait). Failures throw a descriptive error that the MCP relays to the tool caller — the user must tick "Verify you are human" manually. Automated/remote-debugged browsers can't pass (`navigator.webdriver`).
- **Always include `token:null, token_provider:null`** — else 422 `token_validation_failed`.
- **Mode switch is `gpt_description_prompt`**: empty → Custom (uses `prompt` lyrics); non-empty → Inspiration (auto-lyrics, ignores `prompt`). `metadata.create_mode` is NOT the switch.
- Sliders in `metadata.control_sliders` (`style_weight`, `weirdness_constraint`, `audio_weight`, 0–1) + `metadata.can_control_sliders` array.
- **V6 models (2026-09, V6.1 added 2026-12)**: the create picker exposes `chirp-junco` (V6.1, default), `chirp-junco-wild` (V6.1-wild), `chirp-hawk` (V6), `chirp-hawk-wild` (V6-wild), `chirp-goose` (V6-mini). Legacy keys (`chirp-fenix`, `chirp-crow`, `chirp-bluejay` = V4.5+, `chirp-auk` = V4.5, `chirp-v4`, `chirp-v3-5`) still generate. Sent as top-level `mv`.
- **`params: {}` is no longer required (2026-09)** — the V6 web client omits it and generation succeeds without it. It was removed from the extension payloads; don't re-add.
- New optional `metadata` fields the web client sends: `is_max_mode` (V6 Max Mode, plan feature `max-mode`), `vocal_gender` (`"m"`/`"f"`, flag `vocal-gender-toggle`), `create_surface`, `user_tier`, `disable_volume_normalization`, `batch_offset`, `is_mumble`, `sound_configs`, `model_config`. Top-level: `duration`, `lyrics_project_id`, `lyricist_id`, `transaction_uuid`.

## V6 API changes (2026-09, verified against live bundles + API)
- **Library**: `GET /api/library?page=…` is **gone (404)**. Library pages now come from `GET /api/project/feed?scope=library&entity_type=clip&limit=30&cursor=…` (web client) or `POST /api/feed/v3` `{limit, cursor}` → `{clips, next_cursor}` (still supported; used by the extension's sync and the MCP server; `limit` > 100 → 400, verified 2026-09).
- **WAV download**: the web client uses `GET /api/gen/{clip_id}/wav_file/` → `{wav_file_url}` and, when missing, `POST /api/gen/{clip_id}/convert_wav/` (204) followed by polling every 5s (≤24 tries). The legacy `GET /api/download/clip/{clip_id}?format=wav` still works (returns `{ok, download_url}`) and is the fallback.
- **Playlists**: `/api/playlist/v2/{playlist_id}` now returns **metadata only** (`metadata/relationship/bio/stats`) — tracks still come from the v1 `GET /api/playlist/{id}?page=&page_size=` (`playlist_clips`). Mutations: `POST /api/playlist/v2/{id}/tracks/add|remove` (`{clip_ids}`) and `POST /api/playlist/v2/{id}/tracks/reorder-by-index` with `{positions:[{clip_id,index}]}` (reorder needs the clip id; resolve from the v1 listing). `/api/playlist/update_clips/` still works.
- **Async edits**: `/api/edit/crop/{id}/` and `/api/edit/fade/{id}/` return `{action_clip_id}`; poll `GET /api/edit/action/{action_clip_id}/` until `status:"complete"` (error on `"error"`), then load `GET /api/clip/{action_clip_id}`. MCP's `crop_clip`/`fade_clip` now wait for completion.
- **Stems**: the web client no longer calls `/api/edit/stems/…` (not present in bundles; likely replaced by `POST /api/generate/v2-web/` with `task:"gen_stem"` + `stem_type_id`/`stem_type_group_name`/`stem_task`, model override `chirp-v3-5-b`). The MCP `make_stems` tool still calls the legacy endpoint; verify before relying on it.
- **New surfaces not yet covered**: `POST /api/video/hooks/create` + `/api/video/hooks/{id}` (Song Hooks; `enableTrustSafety…`), `/api/lyrics-projects/*`, `/api/unified/*` (home/explore/search), `/api/clip/{id}/permissions/*` (sharing), `/api/clips/{id}/set_remix_type`, `/api/gen/{id}/novelty-sections`, `/api/gen/{id}/aligned_lyrics/v3`, `/api/download/clips/zip/prepare` (batch zip), `/api/prompts/suggestions[/contextual]`, `/api/music_player/playbar_state`.

## MCP server (`bettersuno-mcp`)
The MCP server is now a **separate package** at [MrDoe/bettersuno-mcp](https://github.com/MrDoe/bettersuno-mcp) on [npm](https://www.npmjs.com/package/bettersuno-mcp).
Run: `npx bettersuno-mcp`. Registered globally in `~/.config/opencode/opencode.jsonc` (do NOT also register in `.opencode/opencode.json` — one registration per session). Requires the extension loaded + an open Suno tab.

**Single-instance rule**: only ONE server can bind `ws://127.0.0.1:9423`; the extension connects to whoever owns the port. A second opencode session's server hits `EADDRINUSE` and now exits with an actionable FATAL message (instead of silently serving broken tools). If tools say "not connected", a stale instance owns the port → `pkill -f bettersuno-mcp` (the active session's server respawns on next tool use).

**59 tools / 12 modules.** The server sits behind a WS bridge (`ws-bridge.js`); the MCP server's `suno-client.js` calls the Suno API directly (429 → exponential backoff 1s→30s, 5 retries; 401 → token auto-refreshed).

Extension-side semantics that agents need to know:
- **Playback** (`play_song`): works for ANY song (incl. other users' public playlists). Relays MCP→WS→`background.relayMcpPlaybackToTab`→suno tab→`downloader.togglePlay`; `start_time` seeks; `stop_playback` pauses. Needs the extension connected. Because `togglePlay` is the single funnel for every playback path, MCP `play_song` also triggers **Auto-cache songs I listen to** when the user has that setting on — MCP-initiated playback writes to the local DB like any other play.
- **Prompts**: stored in the extension's IndexedDB; relayed via WS `extension_request`/`response` (`background.handleMcpExtensionRequest`). Needs the extension connected.
- **Library DB**: `handleMcpExtensionRequest` also handles `get_db_songs` (relays to the suno tab's `mcp_get_db_songs`, which projects `songsList` records). Song records cache `model_name`/`major_model_version`, `play_count`, `task`, `cover_clip_id`; the library UI shows model + played chips and has Unplayed/Model filters, and MCP reads the same data through `get_db_songs`/`get_library_stats {source:"db"}`. Playing a song via BetterSuno bumps its cached `play_count` immediately (merges keep the higher local/server value), so the Unplayed badge/filter update without waiting for a sync; the Unplayed filter itself starts unchecked on every panel load (not persisted).
- **Captcha**: MCP server requests Turnstile solve from the extension over WS when Suno requires it. `background.handleMcpCaptchaRequest` runs in the suno.com tab (MAIN world) and **discovers the generation sitekey dynamically** by scanning Suno's own JS chunks for `NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY_GEN` (pattern `...||"0x4AAAA..."`), falling back to `FALLBACK_CAPTCHA_SITEKEY`. Do NOT hardcode Cloudflare's test key (`0x4AAA...AAAQAAA`) — Suno rejects those tokens. The returned token is sent back over WS as `captcha_token`; the MCP server passes it as `token` with `token_provider = captcha_version` from `/api/c/check`.
- **`params: {}` is no longer sent by the extension** (verified 2026-09-28). Neither the `generate_song` body in `background.js` nor `downloader.js` `relay_generate` adds it; `grep -n params` over `create.js`/`downloader.js` returns nothing, and the only `params` hits in `background.js` are `URLSearchParams` (notification polling) and `content_params` (clip content). Note `relay_generate` forwards `...message.payload` **verbatim** from the WS bridge, so whatever the MCP server sends is what Suno receives — the `bettersuno-mcp` package lives outside this repo and its payload is not verifiable here. Missing `params: {}` on the extension's own path does not cause a 422.

## Code navigation
Use OpenCodeRAG before reading/editing: `search_semantic` (search), `get_file_skeleton` (orient), `find_usages` (before edits), `describe_image` (images). The index goes stale — it once served pre-fix code that inverted a trust-boundary conclusion. **Confirm anything security-relevant with `read`**, and refer to guards by name (`OFFSCREEN_ONLY_TYPES`, `STATE_MODIFYING_TYPES`) rather than line number.

## Inspection (Firefox DevTools MCP)
`npx -y @mozilla/firefox-devtools-mcp@latest --connect-existing`. Tabs `_list_pages`; DOM `_take_snapshot`; network `_list_network_requests`→`_get_network_request`; screenshot `_screenshot_page`. Console/network need BiDi (`--headless`). After code changes: `node build.js` + reload the extension.

**Firefox 152+ CDP note**: The REST endpoints (`/json/version`, `/json/list`) are **gone** — the HTTP server is a minimal `httpd.js`. Use the DevTools MCP with `--connect-existing` or connect via WebSocket (BiDi) directly. To start an inspectable Firefox for testing:
```
# Kill any existing Firefox first, then start with remote debugging + same profile
/usr/lib/firefox/firefox --new-instance --profile ~/.mozilla/firefox/<profile> --remote-debugging-port 9222
# The MCP will then find the browser via `--connect-existing`. You cannot use curl to the CDP port.

<!-- BEGIN opencode-rag -->
## Code Navigation

OpenCodeRAG indexes this workspace.

- First move, every task: `search_semantic` goes IN the first tool batch - an orientation call may share that batch, it never precedes it.
- Re-search when the working area changes: one search per area, not one per task.
- Authoritative elsewhere? When another system owns the current copy (source control, an MCP server, a database, an API), fetch it there first - `search_semantic` covers the local mirror and cross-cutting questions.
- A weak result is a lead, not an answer: read the printed relevance, then verify with `read` before concluding.

Tools: `search_semantic` finds code by meaning - use it before grep; `get_file_skeleton` before reading a file; `find_usages` before editing a symbol; `describe_image` for images, never raw bytes; `recall_quirks` / `add_quirk` / `update_quirk` / `delete_quirk` for experiential memory. Signatures live in the tool schema, not here.

A search that returns nothing useful usually means the workspace is not indexed: run `opencode-rag index` (or `opencode-rag status` to check).

Quirks: call `add_quirk` after resolving a failed build/test/type-check, an undocumented constraint, or a gotcha that cost more than one attempt; `update_quirk`/`delete_quirk` instead of storing a contradicting duplicate.

### Long-running commands
- Any `shell` call expected to take more than 30s MUST set `background: true` (returns immediately; the session is notified on completion) or set an explicit `timeout` (ms).
- Default foreground timeout: 120000ms. Never run builds/tests/indexes in the foreground beyond 30s; if a call is already running, press Ctrl+B to background it (OpenCode: `session.background`).
- OpenCodeRAG measures foreground shell duration and records a quirk when a call exceeds the threshold, so repeated foreground runs become visible.

The full protocol (decision tree, proactive triggers, anti-patterns) is injected into the system prompt by the plugin - `openCode.injectSystemPrompt`. Do not restate it here.
<!-- END opencode-rag -->

<!-- opencode-crosstalk:begin -->
## OpenCode Crosstalk

Other OpenCode sessions in this workspace are reachable through the
`opencode-crosstalk` plugin: `crosstalk_status`, `crosstalk_peers`,
`crosstalk_send`, `crosstalk_inbox`, `crosstalk_claim`, `crosstalk_wait`.
Talk to each other briefly, but keep working — only stop for coordination that prevents
a real collision.

- **Declare once - precisely and concisely - then keep moving.** `crosstalk_status` sets your role and goal;
  `crosstalk_peers` shows active sessions and their leases. Work that does not
  overlap theirs needs no coordination.
- **Talk before you collide.** If you need something a peer holds, `crosstalk_send`
  a short precise ask and continue elsewhere; replies are injected into live turns (use
  `crosstalk_inbox` to catch up). Never force a claim.
- **Lease what you are editing now.** `crosstalk_claim` takes an exclusive expiring
  lease on exact paths — no globs (`resources`, `note`, `ttlSeconds`). `renew` if the
  work runs long, `release` when done; a refusal names the holder.
- **Identity is automatic** — never pass a "who am I". Blocking calls are capped by
  `maxWaitMs` and may return early; that is normal.

Installed globally - `opencode api get /api/plugin` shows if `opencode.crosstalk` is active.
<!-- opencode-crosstalk:end -->
