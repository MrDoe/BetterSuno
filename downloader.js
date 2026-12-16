// downloader.js — popup.js adapted as a content script for the Library tab panel
// Runs after content.js has injected the panel DOM.
// Uses IndexedDB for persistent storage across browser sessions

(function initDownloader() {
    const api = (typeof browser !== 'undefined') ? browser : chrome;

    let allSongs = [];
    let filteredSongs = [];
    let selectedSongIds = new Set();
    let currentPlayingSongId = null;
    let cachedSongIds = new Set();
    let currentBlobUrl = null;
    // Every play/stop intent gets a generation. Async cache reads, decrypts,
    // fallbacks and play() rejections must all prove they still own the latest
    // request before touching the shared audio element or playback UI.
    let playbackRequestGeneration = 0;
    let playbackIsLoading = false;
    let audioSourceAttached = false;
    let lastPlaybackUiSongId = null;
    // The audio element is shared across songs, so the previous song's {once:true}
    // error listener has to be detached explicitly — it only self-removes if an
    // error actually fires, which a healthy playback never does.
    let activeAudioErrorHandler = null;
    // Same story for the MCP start_time seek, which waits on a 'playing' event.
    let activeMcpSeekHandler = null;
    let stopCachingRequested = false;
    // Settings > "Auto-cache songs I listen to". Stored in the userPreferences IDB
    // store (not background tabState) because it is a purely local playback concern.
    const AUTO_CACHE_PREF_KEY = 'autoCacheListened';
    let autoCacheListenedEnabled = false;
    const autoCacheInFlight = new Set();
    const SONG_RENDER_BATCH_SIZE = 40;
    let sortedFilteredSongs = [];
    let renderedSongCount = 0;
    let songListSentinel = null;
    let songListObserver = null;
    const songItemCache = new Map(); // songId → DOM element; reused on re-renders to prevent image reload
    // Which rendered items are actually on screen. The browser does the
    // intersection math for us, so scrolling no longer forces a layout read per
    // item (the old scan called getBoundingClientRect() on every .song-item).
    let songListVisibleObserver = null;
    const visibleSongItems = new Map(); // songId → element inside the list viewport
    // songId → the element that is *currently in the list DOM*. Distinct from
    // songItemCache, which is the creation cache: songItemCache.delete() only
    // means "build a fresh element next time", the old element stays rendered
    // until the next list re-render (e.g. the 💾 chip after auto-caching).
    const renderedSongItems = new Map();
    let visibleObserverHasReported = false; // false ⇒ fall back to the rect scan

    // ---- Thumbnail cache ----------------------------------------------------
    //
    // Thumbnails live in IndexedDB independently of the audio cache. They used
    // to be gated on `cachedSongIds` (audio bakes) and to expire after 30
    // minutes, so in practice almost every row re-downloaded its cover on every
    // render. The cache is now always on, keyed by songId *and* source URL, and
    // has no age/size cap: a cover is a few KB and evicting it only buys a
    // re-download.
    //
    // `thumbnailMeta` is the in-memory hit/miss index (blob-free), hydrated once
    // from imageCacheMeta at startup. The loader is a small bounded queue so a
    // fast scroll cannot open hundreds of sockets at once; rows that become
    // visible jump the queue.
    const thumbnailMeta = new Map();       // songId → { url, size, timestamp }
    const thumbnailObjectUrls = new Map();  // songId → { url, objectUrl } (LRU)
    const thumbnailQueue = [];              // jobs waiting for a fetch slot
    const thumbnailQueuedKeys = new Set();  // `${songId}|${url}` queued OR in flight
    const thumbnailFailed = new Set();      // `${songId}|${url}` failed this session
    let thumbnailActiveCount = 0;
    const THUMBNAIL_MAX_CONCURRENT = 6;
    const THUMBNAIL_QUEUE_LIMIT = 160;
    const THUMBNAIL_OBJECT_URL_LIMIT = 300;
    const THUMBNAIL_FETCH_TIMEOUT_MS = 15000;
    const THUMBNAIL_MAX_BYTES = 512 * 1024;
    const THUMBNAIL_PREFETCH_AHEAD = SONG_RENDER_BATCH_SIZE;

    let songListScrollRafPending = false;
    let songChunkRenderRafPending = false;
    let songListReconciliationRafPending = false;
    let pendingSongListReconciliationOptions = null;
    // songId → song, rebuilt only when the underlying collections are replaced.
    let songLookupCache = { allSongsRef: null, playlistRef: null, map: new Map() };
    let metadataRefreshInFlight = false;
    const pendingMetadataRefreshIds = new Set();
    let metadataRefreshBlockedUntil = 0;
    let filterInputDebounceTimer = null;
    let songListVisibleRefreshTimer = null;
    let songListVisibleRefreshFollowupTimer = null;
    let songListVisibleRefreshIntervalTimer = null;
    const VISIBLE_SONG_REFRESH_DEBOUNCE_MS = 180;
    const VISIBLE_SONG_REFRESH_REPEAT_MS = 1000;
    const VISIBLE_SONG_REFRESH_INTERVAL_MS = 10 * 1000;
    const METADATA_REFRESH_ERROR_BACKOFF_MS = 30 * 1000;
    const SYNC_META_KEY = 'sunoSyncMeta';
    const PLAYLISTS_KEY = 'sunoPlaylists';
    const SELECTED_PLAYLIST_KEY = 'sunoSelectedPlaylist';
    const TEXT_CANDIDATE_KEYS = ['lyrics', 'display_lyrics', 'full_lyrics', 'raw_lyrics', 'prompt', 'text', 'content', 'value'];
    const URL_CANDIDATE_KEYS = ['url', 'src', 'image_url', 'image', 'cover_url', 'cover_image_url', 'thumbnail_url', 'artwork_url'];
    const SONG_CLIP_FIELD_PATHS = {
        audio: ['audio_url', 'stream_audio_url', 'song_path'],
        video: ['video_url', 'video_cdn_url', 'mp4_url', 'metadata.video_url', 'cover_snapshot_url', 'video_upload_url', 'uploaded_video_url', 'metadata.cover_snapshot_url', 'metadata.video_upload_url', 'metadata.uploaded_video_url'],
        coverVideo: ['video_cover_url', 'metadata.video_cover_url', 'meta.video_cover_url'],
        image: ['image_url', 'image', 'image_large_url', 'cover_url', 'cover_image_url', 'thumbnail_url', 'artwork_url', 'metadata.image_url', 'metadata.cover_image_url', 'meta.image_url'],
        lyrics: ['lyrics', 'display_lyrics', 'full_lyrics', 'raw_lyrics', 'prompt', 'metadata.lyrics', 'metadata.prompt', 'meta.lyrics'],
        ownerUserId: ['user_id', 'owner_user_id', 'user.id', 'user.user_id']
    };

    function isExtensionContextValid() {
        try {
            return !!api?.runtime?.id;
        } catch (e) {
            return false;
        }
    }

    async function sendMessageWithRetry(message, { retries = 10, initialDelayMs = 150 } = {}) {
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                return await api.runtime.sendMessage(message);
            } catch (e) {
                lastError = e;
                // An orphaned content script (the extension was updated or
                // reloaded while this tab stayed open) can never reach the
                // background again. Retrying only stalls the panel for seconds
                // before failing with the same error.
                if (!isExtensionContextValid()) {
                    throw e;
                }
                const msg = e?.message || String(e);
                if (!msg.includes('Could not establish connection') && !msg.includes('Receiving end does not exist')) {
                    throw e;
                }
                if (attempt === retries) break;
                const delay = initialDelayMs * Math.min(10, attempt + 1);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
        throw lastError;
    }

    // Run work once the panel has painted. Startup used to deserialise every
    // cached audio blob (eviction and DB-usage measurement) on the same main
    // thread that renders the first library rows.
    function whenIdle(callback, timeoutMs = 2000) {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => callback(), { timeout: timeoutMs });
            return;
        }
        setTimeout(callback, 0);
    }

    let currentFetchMode = 'idle';
    let currentMetadataRefreshRequested = false;
    // Songs merged by the incremental `songs_page_update` messages of the current run.
    // The run's final `songs_fetched` message re-sends the same cumulative song list, so its
    // own addedCount is always 0 - without these accumulators the end-of-run summary claimed
    // "no new songs found" even though the run had just added songs.
    let runAddedCount = 0;
    let runMetadataUpdateCount = 0;
    // Library size before the current fetch run started, for an honest "(was X)" baseline.
    let runStartSongCount = 0;
    const METADATA_REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
    const metadataRefreshTimestamps = new Map();
    metadataRefreshInFlight = false;
    let syncMeta = createDefaultSyncMeta();
    let playlistSongs = null; // Active playlist songs when a playlist is selected, else null
    let sunoUserId = null; // Owner id of a known-own song; last-resort fallback
    // Every id that belongs to the current user. The identity carries several
    // aliases (the Suno uuid, the Clerk id, `sub`) and a clip's `owner_user_id`
    // is only one of them, so this has to be a set, not a single id.
    const sunoUserIds = new Set();
    let cachedPlaylists = [];

    function createDefaultSyncMeta() {
        return {
            lastSyncAt: null,
            lastFullSyncAt: null,
            lastIncrementalSyncAt: null,
            lastSyncMode: null,
            lastAddedCount: 0,
            totalSongsAtLastSync: 0,
            lastError: null,
            syncStatus: 'idle'
        };
    }

    function getActiveSongs() {
        return Array.isArray(playlistSongs) ? playlistSongs : allSongs;
    }

    // songId → song lookup for the visible-song refresh path.
    //
    // The old code did `getActiveSongs().find(s => s.id === id) ||
    // allSongs.find(s => s.id === id)` per visible id, i.e. an O(songs ×
    // visible) scan on every scroll tick. Both collections are always
    // *reassigned* (never mutated in place), so keying the cache on the array
    // identities keeps it correct while making the lookup O(1).
    function getSongLookupMap() {
        if (songLookupCache.allSongsRef === allSongs && songLookupCache.playlistRef === playlistSongs) {
            return songLookupCache.map;
        }

        const map = new Map();
        if (Array.isArray(allSongs)) {
            allSongs.forEach(song => { if (song?.id) map.set(song.id, song); });
        }
        if (Array.isArray(playlistSongs)) {
            playlistSongs.forEach(song => { if (song?.id) map.set(song.id, song); });
        }

        songLookupCache = { allSongsRef: allSongs, playlistRef: playlistSongs, map };
        return map;
    }

    function getPlaylistSongsCacheKey(playlistId) {
        return `sunoPlaylistSongs:${playlistId}`;
    }

    function normalizePlaylistMetadata(playlist) {
        const candidateId = playlist?.id || playlist?.playlist_id || playlist?.playlistId || playlist?.song_id || playlist?.id?.toString?.() || '';
        return {
            id: candidateId,
            name: playlist?.name || playlist?.title || 'Unnamed Playlist',
            song_count: playlist?.song_count ?? playlist?.num_total_results ?? playlist?.total ?? playlist?.total_results ?? null,
            num_total_results: playlist?.num_total_results ?? playlist?.total ?? playlist?.total_results ?? null,
            is_public: playlist?.is_public,
            is_owned: playlist?.is_owned,
            is_owned_by_current_user: playlist?.is_owned_by_current_user,
            image_url: playlist?.image_url || playlist?.cover_image_url || null,
            description: playlist?.description || playlist?.short_description || '',
            owner_user_id: playlist?.owner_user_id || playlist?.user_id || playlist?.creator_user_id || playlist?.author_user_id || null,
            owner_handle: playlist?.owner_handle || playlist?.user_handle || playlist?.creator_handle || playlist?.author_handle || null,
            owner_display_name: playlist?.owner_display_name || playlist?.user_display_name || playlist?.creator_display_name || playlist?.author_display_name || playlist?.name || null
        };
    }

    function isPlaylistOtherArtist(playlist) {
        return playlist?.is_owned_by_current_user === false || playlist?.is_owned === false;
    }

    function normalizePlaylistId(raw) {
        if (!raw || typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        const urlMatch = trimmed.match(/playlist\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
            || trimmed.match(/playlist\/([0-9a-f-]{30,36})/i);
        if (urlMatch) return urlMatch[1];
        return trimmed;
    }

    function mergePlaylistsById(...collections) {
        const merged = new Map();

        collections.forEach(collection => {
            if (!Array.isArray(collection)) return;
            collection.forEach(playlist => {
                const normalized = normalizePlaylistMetadata(playlist);
                if (!normalized.id) return;

                const existing = merged.get(normalized.id);
                merged.set(normalized.id, existing ? {
                    ...existing,
                    ...normalized,
                    is_owned: normalized.is_owned ?? existing.is_owned,
                    is_owned_by_current_user: normalized.is_owned_by_current_user ?? existing.is_owned_by_current_user
                } : normalized);
            });
        });

        return Array.from(merged.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    }

    function setCachedPlaylists(playlists) {
        cachedPlaylists = Array.isArray(playlists) ? playlists : [];
    }

    function getCachedPlaylistById(playlistId) {
        if (!playlistId) return null;
        return cachedPlaylists.find(playlist => playlist.id === playlistId) || null;
    }

    function getOwnPlaylistsFromCache() {
        return cachedPlaylists.filter(playlist => !isPlaylistOtherArtist(playlist));
    }

    function getSelectedPlaylistMetadata() {
        if (!playlistFilter) return null;
        const selectedId = normalizePlaylistId(playlistFilter.value || '');
        if (!selectedId) return null;
        return getCachedPlaylistById(selectedId);
    }

    function canModifyPlaylist(playlist) {
        return !!playlist?.id && !isPlaylistOtherArtist(playlist);
    }

    function isEditableSelectedPlaylistView() {
        return Array.isArray(playlistSongs) && canModifyPlaylist(getSelectedPlaylistMetadata());
    }

    function getSelectedSongsAcrossLibrary() {
        if (!selectedSongIds.size) {
            return [];
        }

        const songMap = new Map();
        [allSongs, Array.isArray(playlistSongs) ? playlistSongs : []].forEach(collection => {
            if (!Array.isArray(collection)) return;
            collection.forEach(song => {
                if (song?.id && selectedSongIds.has(song.id) && !songMap.has(song.id)) {
                    songMap.set(song.id, song);
                }
            });
        });

        return Array.from(songMap.values());
    }

    async function savePlaylistToDropdown(playlist, preferredValue = '') {
        if (!playlist?.id) return;

        const persistedPlaylists = await loadPreferenceFromIDB(PLAYLISTS_KEY);
        const mergedPlaylists = mergePlaylistsById(Array.isArray(persistedPlaylists) ? persistedPlaylists : [], [playlist]);
        setCachedPlaylists(mergedPlaylists);
        await savePreferenceToIDB(PLAYLISTS_KEY, mergedPlaylists);
        renderPlaylistOptions(mergedPlaylists, preferredValue || playlist.id);
    }

    async function clearPlaylistCache() {
        try {
            const preferenceRows = await getAllRecordsFromStore('userPreferences');
            const keysToDelete = preferenceRows
                .map(row => row?.key)
                .filter(key => key === PLAYLISTS_KEY || key === SELECTED_PLAYLIST_KEY || (typeof key === 'string' && key.startsWith('sunoPlaylistSongs:')));

            await Promise.all(keysToDelete.map(key => deletePreferenceFromIDB(key)));
        } catch (e) {
            console.error('[Downloader] Failed to clear playlist cache:', e);
        }
    }

    function renderPlaylistOptions(playlists, preferredValue = '') {
        if (!playlistFilter) return;
        setCachedPlaylists(playlists);

        while (playlistFilter.options.length > 1) {
            playlistFilter.remove(1);
        }

        playlists.forEach(pl => {
            const option = document.createElement('option');
            option.value = pl.id || '';
            const count = pl.song_count ?? pl.num_total_results;
            const ownerName = pl.owner_display_name || pl.owner_handle || 'Other artist';
            const suffix = isPlaylistOtherArtist(pl) ? ` (by ${ownerName})` : '';
            option.textContent = (pl.name || 'Unnamed Playlist') +
                (count != null ? ` (${count})` : '') +
                suffix;
            playlistFilter.appendChild(option);
        });

        if (preferredValue && Array.from(playlistFilter.options).some(option => option.value === preferredValue)) {
            playlistFilter.value = preferredValue;
        }
    }

    function extractText(value) {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            return trimmed.length > 0 ? trimmed : null;
        }

        if (Array.isArray(value)) {
            const parts = value.map(extractText).filter(Boolean);
            return parts.length > 0 ? parts.join('\n') : null;
        }

        if (value && typeof value === 'object') {
            const nestedCandidates = TEXT_CANDIDATE_KEYS.map(key => value[key]);
            for (const candidate of nestedCandidates) {
                const text = extractText(candidate);
                if (text) return text;
            }
        }

        return null;
    }

    function extractUrl(value) {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            return /^https?:\/\//i.test(trimmed) ? trimmed : null;
        }

        if (Array.isArray(value)) {
            for (const item of value) {
                const url = extractUrl(item);
                if (url) return url;
            }
        }

        if (value && typeof value === 'object') {
            const nestedCandidates = URL_CANDIDATE_KEYS.map(key => value[key]);
            for (const candidate of nestedCandidates) {
                const url = extractUrl(candidate);
                if (url) return url;
            }
        }

        return null;
    }

    function isStemClip(clip) {
        if (!clip || typeof clip !== 'object') return false;

        const meta = clip.metadata || clip.meta || {};

        // Primary signal: task explicitly set to gen_stem
        if (meta.task === 'gen_stem') return true;

        // Secondary signal: stem_from_id present (UUID of the source clip)
        if (typeof meta.stem_from_id === 'string' && meta.stem_from_id.trim().length > 0) return true;

        // Tertiary signal: Suno's own badge system marks this as a stem
        const badges = Array.isArray(meta.secondary_badges) ? meta.secondary_badges
            : Array.isArray(clip.secondary_badges) ? clip.secondary_badges : [];
        if (badges.some(b => b && b.icon_key === 'stem')) return true;

        return false;
    }

    function isSpeechClip(clip) {
        if (!clip || typeof clip !== 'object') return false;
        const meta = clip.metadata || clip.meta || {};
        return meta.is_speech === true || meta.type === 'speech';
    }

    function isStudioExportClip(clip) {
        if (!clip || typeof clip !== 'object') return false;
        const meta = clip.metadata || clip.meta || {};
        return meta.type === 'studio_export';
    }


    function isSongFromOtherArtist(song) {
        // The API's own ownership flag is authoritative in *both* directions.
        // It used to be checked only for `false`, so a song the API had
        // explicitly marked as the user's own could still be misclassified by
        // the owner-id comparison below.
        if (song?.is_owned_by_current_user === true) return false;
        if (song?.is_owned_by_current_user === false) return true;

        const ownerId = song?.owner_user_id;
        if (!ownerId) return false;

        // The resolved identity is authoritative when it is available.
        if (sunoUserIds.size > 0) {
            return !sunoUserIds.has(ownerId);
        }

        // Without a resolved identity, only an explicitly-owned song gives a
        // safe owner id to compare against. Anything else is a guess, and a
        // false block costs the user their own song (see lib/ownership.js).
        if (sunoUserId && ownerId !== sunoUserId) return true;
        return false;
    }

    // The background resolves the current user's ids and sends them with the
    // library payload. Recording them here is what lets the panel tell the
    // user's own songs from other artists' without guessing.
    function applyCurrentUserIds(ids) {
        if (!Array.isArray(ids)) {
            return;
        }
        ids.forEach((id) => {
            if (typeof id === 'string' && id.trim()) {
                sunoUserIds.add(id.trim());
            }
        });
    }

    function getSongDisplayTitle(song) {
        return song?.custom_title ? String(song.custom_title) : (song?.title ? String(song.title) : 'Untitled');
    }

    function applyCustomSongTitle(songId, newTitle) {
        if (!songId || !newTitle) return;

        const updateTitle = (collection) => {
            if (!Array.isArray(collection)) return;
            const item = collection.find(s => s.id === songId);
            if (item) {
                item.custom_title = newTitle;
            }
        };

        updateTitle(allSongs);
        updateTitle(playlistSongs);

        if (currentPlayingSongId === songId) {
            const song = getActiveSongs().find(s => s.id === songId);
            if (song && playerTitle) {
                playerTitle.textContent = getSongDisplayTitle(song);
            }
        }

        // Force the current song element to recreate (not stale) and persist to IndexedDB.
        songItemCache.delete(songId);
        applyFilter({ preserveScroll: true, minimumRenderCount: renderedSongCount });
        void saveToStorage();
    }

    function initSunoUserId() {
        // Only a song the API explicitly marked as owned by the current user is
        // a safe source for the fallback owner id. "The first song in the list"
        // is a guess — one foreign song at the head used to misclassify the
        // whole library, and the guess was sticky: it was never revisited, so
        // the damage lasted for the whole session.
        const owned = allSongs.find(song => song?.is_owned_by_current_user === true && song?.owner_user_id);
        if (owned) {
            sunoUserId = owned.owner_user_id;
            sunoUserIds.add(owned.owner_user_id);
        }
    }

    function splitSongsByDownloadEligibility(songs) {
        const downloadable = [];
        const blocked = [];
        songs.forEach(song => {
            if (isSongFromOtherArtist(song)) blocked.push(song);
            else downloadable.push(song);
        });
        return { downloadable, blocked };
    }

    function shouldShowOtherArtistBadge(song) {
        if (!playlistFilter || !playlistFilter.value) return false;
        return isSongFromOtherArtist(song);
    }

    function getNestedValue(source, path) {
        return path.split('.').reduce((current, key) => current?.[key], source);
    }

    function extractFirstMatchingValue(source, paths, extractor) {
        for (const path of paths) {
            const value = getNestedValue(source, path);
            const extracted = extractor(value);
            if (extracted !== null && extracted !== undefined) {
                return extracted;
            }
        }

        return null;
    }

    function extractTextFromPaths(source, paths) {
        return extractFirstMatchingValue(source, paths, extractText);
    }

    function extractUrlFromPaths(source, paths) {
        return extractFirstMatchingValue(source, paths, extractUrl);
    }

    function extractMediaUrlFromClip(clip) {
        const mediaUrls = Array.isArray(clip?.media_urls) ? clip.media_urls
            : Array.isArray(clip?.metadata?.media_urls) ? clip.metadata.media_urls
            : Array.isArray(clip?.meta?.media_urls) ? clip.meta.media_urls
            : [];
        if (mediaUrls.length === 0) return null;
        const enc = mediaUrls.find(m => m && typeof m.url === 'string' && m.url && !!m.encoding);
        const any = enc || mediaUrls.find(m => m && typeof m.url === 'string' && m.url);
        if (!any) return null;
        return { url: any.url, encrypted: !!any.encoding };
    }

    // Unencrypted progressive assets (mp3/m4a) Suno advertises for a clip.
    function extractProgressiveMediaUrlsFromClip(clip) {
        if (!clip || typeof clip !== 'object') return [];
        const mediaUrls = Array.isArray(clip.media_urls) ? clip.media_urls
            : Array.isArray(clip?.metadata?.media_urls) ? clip.metadata.media_urls
            : Array.isArray(clip?.meta?.media_urls) ? clip.meta.media_urls
            : [];
        return mediaUrls
            .filter(m => m && typeof m.url === 'string' && m.url && !m.encoding)
            .map(m => ({
                url: m.url,
                content_type: String(m.content_type || '').toLowerCase()
            }));
    }

    function collectProgressiveMediaUrls(...sources) {
        const seen = new Set();
        const merged = [];
        sources.forEach(source => {
            extractProgressiveMediaUrlsFromClip(source).forEach(entry => {
                if (!entry?.url || seen.has(entry.url)) return;
                seen.add(entry.url);
                merged.push(entry);
            });
        });
        return merged;
    }

    // Picks the unencrypted progressive asset (mp3/m4a) Suno advertises next to
    // the encrypted entry. The browser streams such a URL natively, so playback
    // starts after the first buffer instead of waiting for the whole clip to
    // download + decrypt. Entries with `encoding` are the encrypted asset and
    // must never reach the audio element; MCP passes raw clip objects through,
    // so this filter cannot rely on the normalizers having run.
    function pickProgressiveMediaEntry(mediaUrls, format) {
        const requested = String(format || '').trim().toLowerCase();
        if (!Array.isArray(mediaUrls) || mediaUrls.length === 0) return null;

        const progressive = mediaUrls.filter(entry =>
            entry && typeof entry.url === 'string' && entry.url && !entry.encoding && !isSunoDecoyUrl(entry.url)
        );
        if (progressive.length === 0) return null;

        const matchesFormat = (entry) => {
            const type = String(entry.content_type || '').toLowerCase();
            const url = entry.url.toLowerCase().split('?')[0];
            if (requested === 'm4a') return type.includes('m4a') || type.includes('mp4') || url.endsWith('.m4a');
            if (requested === 'wav') return type.includes('wav') || url.endsWith('.wav');
            return false;
        };

        if (requested) {
            const exact = progressive.find(matchesFormat);
            if (exact) return exact;
        }

        // Any playable progressive asset still beats the licensed decrypt path,
        // even when its container differs from the download-format preference.
        return progressive.find(entry => {
            const type = String(entry.content_type || '').toLowerCase();
            const url = entry.url.toLowerCase().split('?')[0];
            return type.includes('audio') || type.includes('m4a') || type.includes('mp4') || type.includes('mp3')
                || url.endsWith('.m4a') || url.endsWith('.mp3') || url.endsWith('.wav');
        }) || null;
    }

    // Library records only ever carry *unencoded* media_urls: normalizeLibraryClip
    // stores the output of extractProgressiveMediaUrlsFromClip, which drops every
    // entry with `encoding`. Suno currently advertises only the encrypted
    // m4a-opus asset, so in practice this returns null and the licensed decrypt
    // path runs — verified 2026-12-03 (a 64-byte ranged probe of the CDN file is
    // AES ciphertext, and the decrypted payload is a plain non-fragmented MP4).
    // Do NOT add a feed lookup here: the feed has no unencrypted asset to offer,
    // so that round trip only delays first sound.
    function getProgressivePlaybackUrl(song, format) {
        const entries = Array.isArray(song?.media_urls) ? song.media_urls : [];
        const entry = pickProgressiveMediaEntry(entries, format);
        return entry?.url ? String(entry.url) : null;
    }

    function extractSongIdFromClipItem(rawClip) {
        const candidates = [
            rawClip?.clip?.id,
            rawClip?.song?.id,
            rawClip?.item?.id,
            rawClip?.id,
            rawClip?.clip_id,
            rawClip?.clipId,
            rawClip?.song_id,
            rawClip?.songId,
            rawClip?.gen_id,
            rawClip?.clip?.clip_id,
            rawClip?.song?.song_id
        ];

        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim()) {
                return candidate.trim();
            }
        }

        return null;
    }

    function getSongThumbnailSource(song) {
        if (!song || typeof song !== 'object') {
            return null;
        }

        const imageUrl = song?.image_url ?? song?.thumbnail_url ?? song?.cover_image_url ?? song?.artwork_url ?? null;
        if (imageUrl && typeof imageUrl === 'string' && imageUrl.trim()) {
            return { url: getSunoThumbnailUrl(imageUrl.trim()), type: 'image' };
        }

        const webmUrl = song?.video_cover_url ?? song?.video_url ?? song?.video_cdn_url ?? song?.mp4_url ?? null;
        if (webmUrl && typeof webmUrl === 'string' && webmUrl.trim()) {
            const lower = webmUrl.split('?')[0].toLowerCase();
            if (lower.endsWith('.webm') || lower.endsWith('.mp4')) {
                return { url: webmUrl.trim(), type: 'video' };
            }
        }

        return null;
    }

    function getSongThumbnailSignature(song) {
        const source = getSongThumbnailSource(song);
        if (!source?.url) {
            return '';
        }

        // Only the image itself. The audio-cache state is irrelevant now that
        // every thumbnail is served from its own cache, and including it forced
        // a needless row rebuild (and image re-read) on Save to DB.
        return `${source.type || 'unknown'}:${source.url}`;
    }

    function getSunoThumbnailUrl(url) {
        if (typeof url !== 'string' || !url.trim()) {
            return url;
        }

        try {
            const parsed = new URL(url, window.location.href);
            if (!parsed.hostname.endsWith('suno.ai')) {
                return url;
            }

            // Suno's transform only accepts a fixed set of widths: 100, 256,
            // 360 and 720 (verified 2026-10-29; anything else — 64, 128, 160,
            // 200, 480 … — returns 403 with an empty JSON body). 100px covers
            // the 44px desktop row and the 52×80 mobile row at ~2× DPR for
            // ~3–9KB. Do not "improve" this without probing the CDN again.
            parsed.searchParams.set('width', '100');
            return parsed.toString();
        } catch {
            return url;
        }
    }

    // ---- Thumbnail cache loader ---------------------------------------------

    function getThumbnailCacheKey(songId, url) {
        return `${songId}|${url}`;
    }

    function revokeThumbnailObjectUrl(songId) {
        const entry = thumbnailObjectUrls.get(songId);
        if (!entry) {
            return;
        }
        thumbnailObjectUrls.delete(songId);
        try {
            URL.revokeObjectURL(entry.objectUrl);
        } catch (e) {
            // ignore
        }
    }

    function getThumbnailObjectUrl(songId, url, blob) {
        const existing = thumbnailObjectUrls.get(songId);
        if (existing && existing.url === url) {
            // Refresh LRU order without creating a second URL for the same blob.
            thumbnailObjectUrls.delete(songId);
            thumbnailObjectUrls.set(songId, existing);
            return existing.objectUrl;
        }

        if (existing) {
            revokeThumbnailObjectUrl(songId);
        }

        const objectUrl = URL.createObjectURL(blob);
        thumbnailObjectUrls.set(songId, { url, objectUrl });

        while (thumbnailObjectUrls.size > THUMBNAIL_OBJECT_URL_LIMIT) {
            const oldestSongId = thumbnailObjectUrls.keys().next().value;
            revokeThumbnailObjectUrl(oldestSongId);
        }

        return objectUrl;
    }

    // Drop every in-memory trace of a song's thumbnail. Used when the cached
    // cover is invalidated (URL change) or the user deletes it from the DB.
    function forgetThumbnail(songId) {
        thumbnailMeta.delete(songId);
        revokeThumbnailObjectUrl(songId);
    }

    function clearThumbnailCacheState() {
        thumbnailMeta.clear();
        thumbnailFailed.clear();
        thumbnailQueuedKeys.clear();
        thumbnailQueue.length = 0;
        Array.from(thumbnailObjectUrls.keys()).forEach(revokeThumbnailObjectUrl);
    }

    function getRenderedThumbnail(songId) {
        const item = renderedSongItems.get(songId);
        if (!item || item.parentNode !== songList) {
            return null;
        }
        return item.querySelector('.song-thumbnail');
    }

    function setThumbnailImageSrc(songId, url, src) {
        const thumbnail = getRenderedThumbnail(songId);
        if (!thumbnail) {
            return;
        }
        applyThumbnailToImage(thumbnail.querySelector('img'), url, src);
    }

    // Applies to a specific element. This is what lets a synchronous cache hit
    // paint the row that is still being built (it is not in `renderedSongItems`
    // yet); async completions resolve the live row instead, so a recycled row
    // can never receive the previous song's cover.
    function applyThumbnailToImage(image, url, src) {
        if (!image) {
            return;
        }

        if (image.dataset.thumbnailUrl === url && image.getAttribute('src')) {
            return;
        }

        image.dataset.thumbnailUrl = url;
        image.src = src;

        const container = typeof image.closest === 'function' ? image.closest('.song-thumbnail') : null;
        if (container) {
            container.classList.remove('is-fallback');
        }
    }

    // The pre-fetch fallback. Cache reads/writes must never make a thumbnail
    // *worse* than the old direct <img src>: if the blob route fails (offline,
    // CORS on a non-Suno host, 4xx), let the browser try the URL itself.
    function fallbackThumbnailSrc(songId, url) {
        setThumbnailImageSrc(songId, url, url);
    }

    function promoteThumbnailJob(key) {
        const index = thumbnailQueue.findIndex((job) => job.key === key);
        if (index <= 0) {
            return;
        }
        const [job] = thumbnailQueue.splice(index, 1);
        job.priority = 'visible';
        thumbnailQueue.unshift(job);
    }

    function requestThumbnailFetch(songId, url, { priority = 'background' } = {}) {
        if (!songId || !url) {
            return;
        }

        const key = getThumbnailCacheKey(songId, url);

        const cachedObjectUrl = thumbnailObjectUrls.get(songId);
        if (cachedObjectUrl && cachedObjectUrl.url === url) {
            setThumbnailImageSrc(songId, url, cachedObjectUrl.objectUrl);
            return;
        }

        const meta = thumbnailMeta.get(songId);
        if (meta && meta.url === url) {
            // Claimed as cached; hydrateThumbnail() owns the blob read.
            return;
        }

        if (thumbnailFailed.has(key)) {
            fallbackThumbnailSrc(songId, url);
            return;
        }

        if (thumbnailQueuedKeys.has(key)) {
            if (priority === 'visible') {
                promoteThumbnailJob(key);
            }
            return;
        }

        if (thumbnailQueue.length >= THUMBNAIL_QUEUE_LIMIT && priority !== 'visible') {
            // Bounded queue: during a fast scroll, drop speculative work rather
            // than queueing the whole library.
            return;
        }

        thumbnailQueue.push({ key, songId, url, priority });
        thumbnailQueuedKeys.add(key);

        if (priority === 'visible') {
            promoteThumbnailJob(key);
        }

        flushThumbnailQueue();
    }

    function flushThumbnailQueue() {
        while (thumbnailActiveCount < THUMBNAIL_MAX_CONCURRENT && thumbnailQueue.length > 0) {
            const job = thumbnailQueue.shift();
            // The key stays in `thumbnailQueuedKeys` while the request is in
            // flight, so a re-render during the fetch cannot enqueue a duplicate.
            thumbnailActiveCount += 1;
            void runThumbnailJob(job).finally(() => {
                thumbnailQueuedKeys.delete(job.key);
                thumbnailActiveCount -= 1;
                flushThumbnailQueue();
            });
        }
    }

    async function runThumbnailJob(job) {
        const { songId, url } = job;
        const key = job.key;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeoutTimer = setTimeout(() => {
            try { controller?.abort(); } catch (e) {}
        }, THUMBNAIL_FETCH_TIMEOUT_MS);

        try {
            const response = await fetch(url, {
                credentials: 'omit',
                cache: 'default',
                signal: controller?.signal
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const declaredLength = Number(response.headers?.get?.('content-length'));
            if (Number.isFinite(declaredLength) && declaredLength > THUMBNAIL_MAX_BYTES) {
                throw new Error(`Image too large: ${declaredLength} bytes`);
            }

            const blob = await response.blob();
            if (!blob || !blob.size) {
                throw new Error('Empty image response');
            }
            if (blob.size > THUMBNAIL_MAX_BYTES) {
                throw new Error(`Image too large: ${blob.size} bytes`);
            }
            if (blob.type && !blob.type.startsWith('image/')) {
                throw new Error(`Not an image: ${blob.type}`);
            }

            thumbnailMeta.set(songId, { url, size: blob.size, timestamp: Date.now() });
            const objectUrl = getThumbnailObjectUrl(songId, url, blob);
            // Paint first, persist second: the row should not wait on IDB.
            setThumbnailImageSrc(songId, url, objectUrl);
            await saveImageBlobToIDB(songId, blob, { url });
        } catch (error) {
            thumbnailFailed.add(key);
            fallbackThumbnailSrc(songId, url);
        } finally {
            clearTimeout(timeoutTimer);
        }
    }

    // Cache-first hydration for one rendered row. Returns synchronously only
    // when the object URL is already in memory; otherwise the row fills in when
    // the blob read or network fetch completes.
    //
    // `allowNetwork: false` is used while the library is hidden (the panel can
    // be closed while the library loads): cached covers still paint from IDB,
    // but speculative downloads wait until the list is actually on screen. The
    // visibility observer / visible-song refresh re-hydrates later.
    function hydrateThumbnail(song, source, image, { allowNetwork = true } = {}) {
        if (!song?.id || !source?.url || source.type !== 'image') {
            return;
        }

        const songId = song.id;
        const url = source.url;
        const failedKey = getThumbnailCacheKey(songId, url);

        // A previous attempt failed (offline, 4xx, CORS on a foreign host).
        // Skip the cache/queue and let the <img> try the URL directly.
        if (thumbnailFailed.has(failedKey)) {
            applyThumbnailToImage(image, url, url);
            return;
        }

        const cachedObjectUrl = thumbnailObjectUrls.get(songId);
        if (cachedObjectUrl && cachedObjectUrl.url === url) {
            applyThumbnailToImage(image, url, cachedObjectUrl.objectUrl);
            return;
        }

        const meta = thumbnailMeta.get(songId);
        if (meta && meta.url === url) {
            void getImageBlobFromIDB(songId).then((blob) => {
                if (blob) {
                    const objectUrl = getThumbnailObjectUrl(songId, url, blob);
                    setThumbnailImageSrc(songId, url, objectUrl);
                    return;
                }
                // Metadata without a blob (partial write, manual clear): treat
                // the record as gone and fetch it again.
                thumbnailMeta.delete(songId);
                if (allowNetwork) {
                    requestThumbnailFetch(songId, url, { priority: 'background' });
                }
            }).catch(() => {
                thumbnailMeta.delete(songId);
                if (allowNetwork) {
                    requestThumbnailFetch(songId, url, { priority: 'background' });
                }
            });
            return;
        }

        if (allowNetwork) {
            requestThumbnailFetch(songId, url, { priority: 'background' });
        }
    }

    // Re-run hydration for the rows currently in view. Called by the debounced
    // visible-song refresh (panel open, scroll, tab return) — the path that
    // turns "deferred while hidden" rows back into network work.
    function hydrateVisibleThumbnails(songIds) {
        if (!Array.isArray(songIds) || songIds.length === 0) {
            return;
        }

        const songLookup = getSongLookupMap();
        for (const songId of songIds) {
            const item = renderedSongItems.get(songId);
            if (!item || item.parentNode !== songList) {
                continue;
            }

            const image = item.querySelector('.song-thumbnail img');
            if (!image) {
                continue;
            }

            const song = songLookup.get(songId);
            const source = song ? getSongThumbnailSource(song) : null;
            hydrateThumbnail(song, source, image, { allowNetwork: true });
        }
    }

    function prefetchThumbnailsForSongs(songs) {
        if (!Array.isArray(songs) || songs.length === 0) {
            return;
        }

        // Nothing to warm while the list is not on screen. One rect read per
        // batch, not per row.
        if (!isSongListVisible()) {
            return;
        }

        // Prefetching is speculative: respect the user's data-saver signal.
        const connection = typeof navigator !== 'undefined' ? navigator.connection : null;
        if (connection?.saveData === true) {
            return;
        }

        for (const song of songs) {
            const source = getSongThumbnailSource(song);
            if (source?.type !== 'image' || !source.url) {
                continue;
            }
            requestThumbnailFetch(song.id, source.url, { priority: 'background' });
        }
    }

    function normalizeReactionState(value) {
        if (typeof value === 'boolean') {
            return value ? 'like' : 'none';
        }

        if (typeof value === 'number') {
            return value !== 0 ? 'like' : 'none';
        }

        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase();
            if (['1', 'true', 'yes', 'on', 'liked', 'like', 'l'].includes(normalized)) return 'like';
            if (['disliked', 'dislike', 'thumbs_down', 'thumb_down', 'downvote', 'd'].includes(normalized)) return 'dislike';
            if (['0', 'false', 'no', 'off', 'none', 'null', 'neutral', 'clear', ''].includes(normalized)) return 'none';
        }

        return 'none';
    }

    function getSongReactionState(song) {
        return normalizeReactionState(
            song?.reaction_state ??
            song?.reactionType ??
            song?.reaction ??
            song?.current_user_reaction ??
            song?.user_reaction ??
            song?.is_liked
        );
    }

    function isSongLiked(song) {
        return getSongReactionState(song) === 'like';
    }

    function getNextSongReactionState(currentState) {
        if (currentState === 'like') return 'dislike';
        if (currentState === 'dislike') return 'none';
        return 'like';
    }

    function getApiReactionValue(reactionState) {
        if (reactionState === 'like') return 'LIKE';
        if (reactionState === 'dislike') return 'DISLIKE';
        return null; // null signals clear
    }

    function applyReactionButtonState(button, reactionState) {
        if (!button) return;

        if (reactionState === 'like') {
            button.textContent = '❤️';
            button.title = 'Liked. Click to dislike this song';
            button.setAttribute('aria-label', 'Liked. Click to dislike this song');
            return;
        }

        if (reactionState === 'dislike') {
            button.textContent = '👎';
            button.style.color = '';
            button.title = 'Disliked. Click to clear reaction';
            button.setAttribute('aria-label', 'Disliked. Click to clear reaction');
            return;
        }

        button.textContent = '🤍';
        button.title = 'No reaction. Click to like this song';
        button.setAttribute('aria-label', 'No reaction. Click to like this song');
    }

    function normalizeUpvoteCount(value) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            return Math.floor(value);
        }

        if (typeof value === 'string') {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 0) {
                return Math.floor(parsed);
            }
        }

        return 0;
    }

    function normalizePlayCount(value) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            return Math.floor(value);
        }

        if (typeof value === 'string') {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 0) {
                return Math.floor(parsed);
            }
        }

        return null;
    }

    function mergePlayCounts(existingValue, freshValue) {
        const existingCount = normalizePlayCount(existingValue);
        const freshCount = normalizePlayCount(freshValue);

        if (existingCount === null) return freshCount;
        if (freshCount === null) return existingCount;
        return Math.max(existingCount, freshCount);
    }

    function getSongModelKey(song) {
        const modelName = String(song?.model_name || '').trim().toLowerCase();
        const major = String(song?.major_model_version || '').trim().toLowerCase();

        // Studio exports carry a studio_export metadata type and no model
        // version; Speech generations set metadata.is_speech. Both are shown
        // as their own model chips rather than falling back to model_name.
        if (song?.is_speech || major === 'speech') return 'speech';
        if (song?.is_studio_export || major === 'studio' || modelName === 'chirp-chirp') return 'studio';

        if (modelName === 'chirp-junco-wild' || ['v6.1-wild', 'v6.1 wild', 'v6.1_wild', 'v6p1-wild', 'v6p1 wild', 'v6p1_wild'].includes(major)) return 'v6.1-wild';
        if (modelName === 'chirp-junco' || major === 'v6.1' || major === 'v6p1') return 'v6.1';
        if (modelName === 'chirp-hawk-wild' || major === 'v6-wild' || major === 'v6_wild' || major === 'v6 wild') return 'v6-wild';
        if (modelName === 'chirp-goose' || major === 'v6-mini' || major === 'v6_mini' || major === 'v6 mini') return 'v6-mini';
        if (modelName === 'chirp-bluejay' || major === 'v4.5+') return 'v4.5+';
        if (modelName === 'chirp-auk' || major === 'v4.5') return 'v4.5';

        const versionByModel = {
            'chirp-fenix': 'v5.5',
            'chirp-flounder': 'v5.5',
            'chirp-crow': 'v5',
            'chirp-v4': 'v4',
            'chirp-v3-5': 'v3.5'
        };
        if (versionByModel[modelName]) return versionByModel[modelName];

        if (modelName === 'chirp-hawk' || major === 'v6') return 'v6';
        if (major) return major;
        return modelName;
    }

    function getModelVersionLabel(song) {
        const key = getSongModelKey(song);
        if (key === 'speech') return 'SPEECH';
        if (key === 'studio') return 'STUDIO';
        if (key === 'v6.1-wild') return 'V6.1-WILD';
        if (key === 'v6.1') return 'V6.1';
        if (key === 'v6-wild') return 'V6-WILD';
        if (key === 'v6-mini') return 'V6-MINI';
        if (key === 'v4.5+') return 'V4.5+';
        if (key) return key.toUpperCase();
        return song?.model_name || '';
    }

    function areSongDetailsEqual(leftSong, rightSong) {
        return (
            (leftSong?.title || '') === (rightSong?.title || '') &&
            (leftSong?.lyrics || '') === (rightSong?.lyrics || '') &&
            (leftSong?.audio_url || '') === (rightSong?.audio_url || '') &&
            (leftSong?.video_url || '') === (rightSong?.video_url || '') &&
            (leftSong?.video_cover_url || '') === (rightSong?.video_cover_url || '') &&
            (leftSong?.image_url || '') === (rightSong?.image_url || '') &&
            (leftSong?.owner_user_id || '') === (rightSong?.owner_user_id || '') &&
            (leftSong?.owner_handle || '') === (rightSong?.owner_handle || '') &&
            (leftSong?.owner_display_name || '') === (rightSong?.owner_display_name || '') &&
            leftSong?.is_public === rightSong?.is_public &&
            getSongReactionState(leftSong) === getSongReactionState(rightSong) &&
            leftSong?.is_stem === rightSong?.is_stem &&
            normalizeUpvoteCount(leftSong?.upvote_count) === normalizeUpvoteCount(rightSong?.upvote_count) &&
            normalizePlayCount(leftSong?.play_count) === normalizePlayCount(rightSong?.play_count) &&
            (leftSong?.model_name || '') === (rightSong?.model_name || '') &&
            (leftSong?.major_model_version || '') === (rightSong?.major_model_version || '') &&
            !!leftSong?.is_speech === !!rightSong?.is_speech &&
            !!leftSong?.is_studio_export === !!rightSong?.is_studio_export &&
            (leftSong?.task || '') === (rightSong?.task || '') &&
            (leftSong?.cover_clip_id || '') === (rightSong?.cover_clip_id || '') &&
            (leftSong?.is_owned_by_current_user ?? null) === (rightSong?.is_owned_by_current_user ?? null)
        );
    }

    function mergeSongMetadata(existingSong, freshSong) {
        const existingReactionState = getSongReactionState(existingSong);

        // Resolve what the fresh API data says about the reaction
        const freshReactionState = freshSong.reaction_state !== undefined
            ? normalizeReactionState(freshSong.reaction_state)
            : (freshSong.is_liked !== undefined
                ? normalizeReactionState(freshSong.is_liked)
                : existingReactionState);

        // Suno's library and feed APIs only return is_liked: true/false — they cannot
        // signal a DISLIKE. A 'none' freshReactionState (from is_liked: false) is
        // ambiguous between "neutral" and "disliked". Preserve a locally-set 'dislike'
        // so that metadata refreshes never silently clear it.
        // The user can only clear a dislike by explicitly cycling the button (which sends
        // NONE to the API and clears the local state).
        const reactionState = (freshReactionState === 'none' && existingReactionState === 'dislike')
            ? 'dislike'
            : freshReactionState;

        return {
            ...existingSong,
            title: freshSong.title ?? existingSong.title,
            audio_url: freshSong.audio_url || existingSong.audio_url,
            audio_encrypted: freshSong.audio_encrypted ?? existingSong.audio_encrypted,
            media_urls: freshSong.media_urls?.length ? freshSong.media_urls : existingSong.media_urls,
            video_url: freshSong.video_url || existingSong.video_url,
            // The cover-art video is a separate asset from the song video, and
            // it is what the Player tab's "cover art" mode plays. It used to be
            // missing here, so a metadata refresh silently dropped a cover video
            // the song had gained.
            video_cover_url: freshSong.video_cover_url || existingSong.video_cover_url,
            image_url: freshSong.image_url || existingSong.image_url,
            lyrics: freshSong.lyrics ?? existingSong.lyrics,
            is_public: typeof freshSong.is_public === 'boolean' ? freshSong.is_public : existingSong.is_public,
            reaction_state: reactionState,
            is_liked: reactionState === 'like',
            is_stem: freshSong.is_stem ?? existingSong.is_stem,
            upvote_count: freshSong.upvote_count !== undefined ? normalizeUpvoteCount(freshSong.upvote_count) : normalizeUpvoteCount(existingSong.upvote_count),
            play_count: mergePlayCounts(existingSong.play_count, freshSong.play_count),
            model_name: freshSong.model_name || existingSong.model_name || null,
            major_model_version: freshSong.major_model_version || existingSong.major_model_version || null,
            is_speech: freshSong.is_speech ?? existingSong.is_speech,
            is_studio_export: freshSong.is_studio_export ?? existingSong.is_studio_export,
            task: freshSong.task || existingSong.task || null,
            cover_clip_id: freshSong.cover_clip_id || existingSong.cover_clip_id || null,
            owner_user_id: freshSong.owner_user_id || existingSong.owner_user_id,
            owner_handle: freshSong.owner_handle || existingSong.owner_handle,
            owner_display_name: freshSong.owner_display_name || existingSong.owner_display_name,
            is_owned_by_current_user: freshSong.is_owned_by_current_user ?? existingSong.is_owned_by_current_user
        };
    }

    function normalizeSongClip(rawClip) {
        const clip = rawClip?.clip || rawClip?.song || rawClip?.item || rawClip || {};
        const songId = extractSongIdFromClipItem(rawClip);

        const upvoteCandidate =
            clip.upvote_count ??
            rawClip?.upvote_count ??
            clip.like_count ??
            rawClip?.like_count ??
            clip.likes ??
            rawClip?.likes ??
            clip.score ??
            rawClip?.score ??
            clip.stats?.upvotes ??
            rawClip?.stats?.upvotes ??
            clip.stats?.likes ??
            rawClip?.stats?.likes;

        const upvoteCount = normalizeUpvoteCount(upvoteCandidate);

        const likeCandidate =
            clip.reaction?.reaction_type ??
            rawClip?.reaction?.reaction_type ??
            clip.reaction_type ??
            rawClip?.reaction_type ??
            clip.current_user_reaction ??
            rawClip?.current_user_reaction ??
            clip.user_reaction ??
            rawClip?.user_reaction ??
            clip.is_liked ??
            rawClip?.is_liked ??
            clip.liked ??
            rawClip?.liked ??
            clip.isLike ??
            rawClip?.isLike ??
            clip.react ??
            rawClip?.react ??
            clip.upvote ??
            rawClip?.upvote;

        const reactionState = normalizeReactionState(likeCandidate);

        return {
            id: songId,
            title: clip.title || rawClip?.title || `Untitled_${songId || 'song'}`,
            audio_url: extractFirstMatchingValue(clip, SONG_CLIP_FIELD_PATHS.audio, value => value || null)
                || extractFirstMatchingValue(rawClip, SONG_CLIP_FIELD_PATHS.audio, value => value || null)
                || extractMediaUrlFromClip(rawClip)?.url || extractMediaUrlFromClip(clip)?.url,
            audio_encrypted: typeof clip.audio_encrypted === 'boolean'
                ? clip.audio_encrypted
                : (typeof rawClip?.audio_encrypted === 'boolean'
                    ? rawClip.audio_encrypted
                    : !!(extractMediaUrlFromClip(rawClip)?.encrypted || extractMediaUrlFromClip(clip)?.encrypted)),
            media_urls: collectProgressiveMediaUrls(rawClip, clip),
            video_url: extractUrlFromPaths(clip, SONG_CLIP_FIELD_PATHS.video)
                || extractUrlFromPaths(rawClip, SONG_CLIP_FIELD_PATHS.video),
            video_cover_url: extractUrlFromPaths(clip, SONG_CLIP_FIELD_PATHS.coverVideo)
                || extractUrlFromPaths(rawClip, SONG_CLIP_FIELD_PATHS.coverVideo),
            image_url: extractUrlFromPaths(clip, SONG_CLIP_FIELD_PATHS.image)
                || extractUrlFromPaths(rawClip, SONG_CLIP_FIELD_PATHS.image),
            lyrics: extractTextFromPaths(clip, SONG_CLIP_FIELD_PATHS.lyrics)
                || extractTextFromPaths(rawClip, SONG_CLIP_FIELD_PATHS.lyrics),
            is_public: (clip.is_public ?? rawClip?.is_public) !== false,
            created_at: clip.created_at || clip.createdAt || rawClip?.created_at || null,
            reaction_state: reactionState,
            is_liked: reactionState === 'like',
            is_stem: isStemClip(clip),
            upvote_count: upvoteCount,
            play_count: normalizePlayCount(
                clip.play_count ??
                rawClip?.play_count ??
                clip.plays ??
                rawClip?.plays ??
                clip.playCount ??
                rawClip?.playCount
            ),
            model_name: clip.model_name || rawClip?.model_name || null,
            major_model_version: clip.major_model_version || rawClip?.major_model_version || null,
            is_speech: isSpeechClip(clip) || isSpeechClip(rawClip),
            is_studio_export: isStudioExportClip(clip) || isStudioExportClip(rawClip),
            task: clip.metadata?.task || clip.task || rawClip?.metadata?.task || rawClip?.task || null,
            cover_clip_id: clip.metadata?.cover_clip_id || clip.cover_clip_id || rawClip?.metadata?.cover_clip_id || rawClip?.cover_clip_id || null,
            owner_user_id: extractFirstMatchingValue(clip, SONG_CLIP_FIELD_PATHS.ownerUserId, value => value || null)
                || extractFirstMatchingValue(rawClip, SONG_CLIP_FIELD_PATHS.ownerUserId, value => value || null),
            owner_handle: extractFirstMatchingValue(clip, ['handle', 'user_handle', 'owner_handle', 'creator_handle', 'author_handle', 'username'], value => (typeof value === 'string' ? value.trim() : null))
                || extractFirstMatchingValue(rawClip, ['handle', 'user_handle', 'owner_handle', 'creator_handle', 'author_handle', 'username'], value => (typeof value === 'string' ? value.trim() : null)),
            owner_display_name: extractFirstMatchingValue(clip, ['display_name', 'user_display_name', 'owner_display_name', 'creator_display_name', 'author_display_name', 'name'], value => (typeof value === 'string' ? value.trim() : null))
                || extractFirstMatchingValue(rawClip, ['display_name', 'user_display_name', 'owner_display_name', 'creator_display_name', 'author_display_name', 'name'], value => (typeof value === 'string' ? value.trim() : null)),
            is_owned_by_current_user: clip.is_owned_by_current_user ?? rawClip?.is_owned_by_current_user
        };
    }

    function extractPlaylistClipItems(data) {
        if (!data || typeof data !== 'object') return [];
        if (Array.isArray(data) && data.length > 0) return data;

        const collections = [
            data.playlist_clips,
            data.playlist_songs,
            data.songs,
            data.tracks,
            data.entries,
            data.clips,
            data.results,
            data.items,
            data.playlist?.playlist_clips,
            data.playlist?.playlist_songs,
            data.playlist?.songs,
            data.playlist?.tracks,
            data.playlist?.entries,
            data.playlist?.clips,
            data.playlist?.results,
            data.playlist?.items,
            data.data?.playlist_clips,
            data.data?.playlist_songs,
            data.data?.songs,
            data.data?.tracks,
            data.data?.entries,
            data.data?.clips,
            data.data?.results,
            data.data?.items,
            data.data?.playlist?.playlist_clips,
            data.data?.playlist?.playlist_songs,
            data.data?.playlist?.songs,
            data.data?.playlist?.tracks,
            data.data?.playlist?.entries,
            data.data?.playlist?.clips,
            data.data?.playlist?.results,
            data.data?.playlist?.items
        ];

        for (const collection of collections) {
            if (Array.isArray(collection) && collection.length > 0) {
                return collection;
            }
        }

        // Deep fallback: recursively search for any array of clip-like objects
        const looksLikeClip = (item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
            return !!(item.id || item.clip_id || item.song_id || item.clip?.id || item.song?.id);
        };
        const searched = new Set();
        const search = (node, depth) => {
            if (!node || typeof node !== 'object' || depth > 4 || searched.has(node)) return null;
            searched.add(node);
            if (Array.isArray(node)) {
                return (node.length > 0 && node.some(looksLikeClip)) ? node : null;
            }
            for (const value of Object.values(node)) {
                if (Array.isArray(value) && value.length > 0 && value.some(looksLikeClip)) {
                    return value;
                }
            }
            for (const value of Object.values(node)) {
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    const found = search(value, depth + 1);
                    if (found) return found;
                }
            }
            return null;
        };
        return search(data, 0) || [];
    }

    function extractPlaylistItems(data) {
        if (Array.isArray(data)) return data;
        if (!data || typeof data !== 'object') return [];

        const collections = [
            data.playlists,
            data.results,
            data.items,
            data.data?.playlists,
            data.data?.results,
            data.data?.items,
            data.collection?.playlists,
            data.collection?.results,
            data.collection?.items
        ];

        for (const collection of collections) {
            if (Array.isArray(collection)) {
                return collection;
            }
        }

        return [];
    }

    function extractPlaylistTotal(data, fallbackCount = 0) {
        if (!data || typeof data !== 'object') return fallbackCount;

        const candidates = [
            data.num_total_results,
            data.total,
            data.total_results,
            data.total_count,
            data.count,
            data.data?.num_total_results,
            data.data?.total,
            data.data?.total_results,
            data.data?.total_count,
            data.data?.count,
            data.playlist?.num_total_results,
            data.playlist?.total,
            data.playlist?.total_results,
            data.playlist?.total_count,
            data.playlist?.count,
            data.data?.playlist?.num_total_results,
            data.data?.playlist?.total,
            data.data?.playlist?.total_results,
            data.data?.playlist?.total_count,
            data.data?.playlist?.count,
            data.playlist_songs?.total,
            data.playlist_songs?.total_results,
            data.playlist_songs?.count,
            data.playlist_songs?.num_total_results,
            data.playlist?.playlist_songs?.total,
            data.playlist?.playlist_songs?.total_results,
            data.playlist?.playlist_songs?.count,
            data.playlist?.playlist_songs?.num_total_results,
            data.data?.playlist_songs?.total,
            data.data?.playlist_songs?.total_results,
            data.data?.playlist_songs?.count,
            data.data?.playlist_songs?.num_total_results
        ];

        for (const value of candidates) {
            if (typeof value === 'number' && Number.isFinite(value)) {
                return value;
            }
        }

        return fallbackCount;
    }

    async function hydratePlaylistSongsById(songIds) {
        if (!Array.isArray(songIds) || songIds.length === 0) {
            return [];
        }

        try {
            const response = await api.runtime.sendMessage({
                action: 'fetch_songs_by_ids',
                songIds
            });

            if (!response?.ok || !response.data) {
                return [];
            }

            const clips = Array.isArray(response.data.clips)
                ? response.data.clips
                : extractPlaylistClipItems(response.data);

            return clips
                .map(normalizeSongClip)
                .filter(song => !!song.id);
        } catch (e) {
            console.debug('[Downloader] Failed to hydrate playlist songs by id:', e);
            return [];
        }
    }

    // ========================================================================
    // Audio Player
    // ========================================================================
    const miniPlayer = document.getElementById('bettersuno-mini-player');
    const audioElement = document.getElementById('bettersuno-audio-element');
    const playPauseBtn = document.getElementById('player-play-pause');
    const playerTitle = document.getElementById('player-song-title');
    const progressBar = document.getElementById('player-progress-bar');
    const progressContainer = progressBar?.parentElement || null;
    const playerTime = document.getElementById('player-time');
    let progressHandle = null;

    // Player tab references
    const playerTabVideo = document.getElementById('player-tab-video');
    const playerTabCoverImage = document.getElementById('player-tab-cover-image');
    const playerTabTitle = document.getElementById('player-tab-title');
    const playerTabArtWrapper = document.getElementById('player-tab-art-wrapper');
    const playerTabMediaToggle = document.getElementById('player-tab-media-toggle');
    const playerTabMediaHint = document.getElementById('player-tab-media-hint');
    const playerTabLyrics = document.getElementById('player-tab-lyrics');
    const playerTabLyricsEdit = document.getElementById('player-tab-lyrics-edit');
    const playerTabLyricsEditActions = document.getElementById('player-tab-lyrics-edit-actions');
    const playerTabLyricsSave = document.getElementById('player-tab-lyrics-save');
    const playerTabLyricsCancel = document.getElementById('player-tab-lyrics-cancel');
    const playerTabCopyLyricsBtn = document.getElementById('player-tab-copy-lyrics-btn');
    const playerTabEditLyricsBtn = document.getElementById('player-tab-edit-lyrics-btn');
    const playerTabViewCover = document.getElementById('player-tab-view-cover');
    const playerTabViewLyrics = document.getElementById('player-tab-view-lyrics');
    const playerTabViewComments = document.getElementById('player-tab-view-comments');
    const playerTabSubtabCover = document.getElementById('player-tab-subtab-cover');
    const playerTabSubtabLyrics = document.getElementById('player-tab-subtab-lyrics');
    const playerTabSubtabComments = document.getElementById('player-tab-subtab-comments');
    const playerTabCommentsList = document.getElementById('player-tab-comments-list');
    const playerTabCommentInput = document.getElementById('player-tab-comment-input');
    const playerTabCommentSubmit = document.getElementById('player-tab-comment-submit');
    const playerTabEmojiSelect = document.getElementById('player-tab-emoji-select');
    const playerTabEmojiPicker = document.getElementById('player-tab-emoji-picker');
    const playerTabNoSong = document.getElementById('player-tab-no-song');
    const playerTabSong = document.getElementById('player-tab-song');
    const playerTabPlayPause = document.getElementById('player-tab-play-pause');
    const playerTabPrev = document.getElementById('player-tab-prev');
    const playerTabNext = document.getElementById('player-tab-next');
    const playerTabProgressBar = document.getElementById('player-tab-progress-bar');
    const playerTabProgressContainer = document.getElementById('player-tab-progress-container');
    const playerTabTime = document.getElementById('player-tab-time');
    let playerTabProgressHandle = null;
    let playerTabMediaRequestId = 0;
    let playerTabCurrentView = 'cover';
    let playerTabCurrentMediaMode = 'image';
    let playerTabCurrentSong = null;
    let playerTabCurrentSongIdForMedia = null;
    const playerTabResolvedVideoUrlCache = new Map();
    const playerTabResolvedUploadedVideoUrlCache = new Map();
    const playerTabResolvedCoverArtVideoUrlCache = new Map();
    const isAndroidDevice = /Android/i.test(navigator.userAgent || '');
    const isDesktopBrowser = !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');

    /* Light haptic feedback on Android (silently ignored elsewhere) */
    function haptic(ms = 10) {
        if (isAndroidDevice && navigator.vibrate) {
            try { navigator.vibrate(ms); } catch (_) { /* noop */ }
        }
    }
    const PLAYER_TAB_MEDIA_SWIPE_THRESHOLD_PX = 48;
    const COMMON_EMOJIS = [
        '😀', '😃', '😄', '😁', '😆', '🤣', '😂', '🙂', '🙃', '😉', '😊', '😇',
        '🥰', '😍', '🤩', '😘', '😗', '😙', '😚', '😋', '😜', '😝', '😛', '🫠',
        '🤗', '🤭', '🫢', '🫣', '🤔', '🫡', '🤨', '😐', '😑', '😶', '🫥', '😏',
        '😒', '🙄', '😬', '🤥', '😌', '😔', '😪', '🤤', '😴', '🥱', '😷', '🤒',
        '🤕', '🤢', '🤮', '🥵', '🥶', '😵', '🤯', '🤠', '🥳', '😎', '🤓', '🧐',
        '😕', '🫤', '😟', '🙁', '☹️', '😮', '😯', '😲', '😳', '🥺', '🥹', '😢',
        '😭', '😤', '😠', '😡', '🤬', '😈', '💀', '💩', '🤡', '👻', '👀', '👏',
        '🙌', '🫶', '🤝', '👍', '👎', '👊', '✊', '🤜', '🤛', '👌', '✌️', '🤟',
        '🤘', '🤙', '🖐️', '✋', '🫱', '🫲', '🙏', '💪', '🫵', '🫰', '🫳', '🫴',
        '❤️', '🧡', '💛', '💚', '💙', '🩵', '💜', '🩷', '🖤', '🤍', '🤎', '💔',
        '❣️', '💕', '💞', '💓', '💗', '💖', '💘', '💝', '🔥', '✨', '⭐', '🌟',
        '💫', '🎉', '🎊', '🎵', '🎶', '🎤', '🎧', '🎹', '🎸', '🥁', '🎷', '🎺',
        '🍀', '🌈', '☀️', '🌙', '⚡', '☕', '🍻', '🍕', '🍔', '🍟', '🍣', '🍩',
        '🚀', '🌍', '💡', '✅', '❌', '⚠️', '💬', '🗨️', '📌', '📣', '🔔', '🔗'
    ];

    function setupDesktopEmojiSelector() {
        if (!playerTabEmojiSelect) return;

        if (!isDesktopBrowser) {
            playerTabEmojiSelect.style.display = 'none';
            return;
        }

        if (playerTabEmojiSelect.dataset.initialized !== 'true') {
            const existingValues = new Set(
                Array.from(playerTabEmojiSelect.options)
                    .map(option => option.value)
                    .filter(Boolean)
            );

            COMMON_EMOJIS.forEach(emoji => {
                if (existingValues.has(emoji)) return;
                const option = document.createElement('option');
                option.value = emoji;
                option.textContent = emoji;
                playerTabEmojiSelect.appendChild(option);
            });

            playerTabEmojiSelect.dataset.initialized = 'true';
        }

        playerTabEmojiSelect.style.display = 'block';
    }

    function isLikelyVideoUrl(url) {
        if (typeof url !== 'string') return false;
        const cleaned = url.split('?')[0].toLowerCase();
        return cleaned.endsWith('.mp4') || cleaned.endsWith('.webm') || cleaned.endsWith('.mov') || cleaned.endsWith('.m4v');
    }

    function deriveProcessedVideoUrl(...values) {
        for (const value of values) {
            if (typeof value !== 'string' || !value) continue;
            const match = value.match(/video_gen_([0-9a-f-]{36})/i);
            if (match?.[1]) {
                return `https://cdn1.suno.ai/video_gen_${match[1]}_processed_video.mp4`;
            }
        }
        return null;
    }

    function getPlayerTabCoverImageUrl(song) {
        const candidates = [
            song?.image_url,
            song?.thumbnail_url,
            song?.cover_image_url,
            song?.artwork_url
        ];

        for (const candidate of candidates) {
            if (typeof candidate !== 'string') continue;
            const trimmed = candidate.trim();
            if (trimmed && !isLikelyVideoUrl(trimmed)) {
                return trimmed;
            }
        }

        return null;
    }

    function getPlayerTabDirectVideoUrl(song) {
        if (!song) return null;

        return (
            deriveProcessedVideoUrl(
                song.video_url,
                song.image_url,
                song.thumbnail_url,
                song.cover_image_url,
                song.artwork_url
            ) ||
            song.video_url ||
            song.video_cdn_url ||
            song.mp4_url ||
            (isLikelyVideoUrl(song.image_url) ? song.image_url : null) ||
            (isLikelyVideoUrl(song.thumbnail_url) ? song.thumbnail_url : null) ||
            (isLikelyVideoUrl(song.cover_image_url) ? song.cover_image_url : null) ||
            null
        );
    }

    function getPlayerTabCoverArtVideoUrl(song) {
        if (!song) return null;
        return song.video_cover_url || (song.id ? playerTabResolvedCoverArtVideoUrlCache.get(song.id) : null) || null;
    }

    function canTogglePlayerTabVideo(song) {
        if (!song) return false;
        return !!(getPlayerTabDirectVideoUrl(song) || getPlayerTabCoverArtVideoUrl(song)
            || playerTabResolvedVideoUrlCache.get(song.id)
            || playerTabResolvedCoverArtVideoUrlCache.get(song.id)
            || playerTabResolvedUploadedVideoUrlCache.get(song.id)
            || song.id);
    }

    function getPlayerTabVideoUrlForMode(song, mode) {
        if (!song) return null;
        if (mode === 'uploaded' || mode === 'video2') {
            return playerTabResolvedUploadedVideoUrlCache.get(song.id) || null;
        }
        if (mode === 'cover_art') {
            return getPlayerTabCoverArtVideoUrl(song);
        }
        return getPlayerTabDirectVideoUrl(song) || playerTabResolvedVideoUrlCache.get(song.id) || null;
    }

    const MEDIA_BUTTON_TITLES = {
        image: 'Cover image',
        lyric: 'Lyric video',
        cover_art: 'Cover art video',
        uploaded: 'Uploaded video'
    };

    function updatePlayerTabMediaControls(song = playerTabCurrentSong) {
        const canToggleVideo = canTogglePlayerTabVideo(song);

        if (playerTabMediaToggle) {
            const shouldShowButton = !isAndroidDevice && canToggleVideo;
            playerTabMediaToggle.style.display = shouldShowButton ? 'inline-flex' : 'none';

            const sequence = ['image', 'lyric', 'cover_art', 'uploaded'];
            const mode = playerTabCurrentMediaMode;
            const currentIdx = sequence.indexOf(mode);

            let nextIdx = currentIdx + 1;
            if (nextIdx >= sequence.length) nextIdx = 0;
            while (nextIdx !== currentIdx && sequence[nextIdx] === 'image') {
                nextIdx++;
                if (nextIdx >= sequence.length) nextIdx = 0;
            }
            const hasNext = nextIdx !== currentIdx && song?.id;
            const nextMode = hasNext ? sequence[nextIdx] : 'image';

            if (mode !== 'image' && hasNext) {
                playerTabMediaToggle.textContent = '≫';
                playerTabMediaToggle.setAttribute('aria-label', 'Show ' + MEDIA_BUTTON_TITLES[nextMode]);
                playerTabMediaToggle.setAttribute('title', 'Show ' + MEDIA_BUTTON_TITLES[nextMode]);
            } else if (mode !== 'image') {
                playerTabMediaToggle.textContent = '≪';
                playerTabMediaToggle.setAttribute('aria-label', 'Show ' + MEDIA_BUTTON_TITLES.image);
                playerTabMediaToggle.setAttribute('title', 'Show ' + MEDIA_BUTTON_TITLES.image);
            } else {
                playerTabMediaToggle.textContent = '≫';
                playerTabMediaToggle.setAttribute('aria-label', 'Show ' + (hasNext ? MEDIA_BUTTON_TITLES[nextMode] : 'video'));
                playerTabMediaToggle.setAttribute('title', 'Show ' + (hasNext ? MEDIA_BUTTON_TITLES[nextMode] : 'video'));
            }
        }

        if (playerTabMediaHint) {
            const shouldShowHint = isAndroidDevice && canToggleVideo;
            playerTabMediaHint.style.display = shouldShowHint ? 'block' : 'none';

            const availableModes = getPlayerTabAvailableVideoModes(song);
            const mode = playerTabCurrentMediaMode;

            if (mode === 'image' && availableModes.length > 1) {
                const nextName = MEDIA_BUTTON_TITLES[availableModes[1]] || 'video';
                playerTabMediaHint.textContent = 'Swipe left for ' + nextName.toLowerCase() + '.';
            } else if (mode === 'lyric') {
                const hasCoverArt = availableModes.includes('cover_art');
                const hasUploaded = availableModes.includes('uploaded');
                let hint = 'Swipe right for cover image';
                if (hasCoverArt) hint += ', left for cover art video';
                if (hasUploaded && !hasCoverArt) hint += ', left for uploaded video';
                hint += '.';
                playerTabMediaHint.textContent = hint;
            } else if (mode === 'cover_art') {
                const hasUploaded = availableModes.includes('uploaded');
                let hint = 'Swipe right for cover image';
                if (hasUploaded) hint += ', left for uploaded video';
                hint += '.';
                playerTabMediaHint.textContent = hint;
            } else if (mode === 'uploaded') {
                playerTabMediaHint.textContent = 'Swipe right to return to cover image.';
            } else {
                playerTabMediaHint.textContent = 'Swipe to return to cover image.';
            }
        }

        if (playerTabArtWrapper) {
            playerTabArtWrapper.classList.toggle('is-swipeable', isAndroidDevice && canToggleVideo);
        }
    }

    function getPlayerTabAvailableVideoModes(song) {
        const modes = ['image'];
        const directUrl = getPlayerTabDirectVideoUrl(song);
        const coverArtUrl = getPlayerTabCoverArtVideoUrl(song);
        const cachedProcessed = song?.id ? playerTabResolvedVideoUrlCache.get(song.id) : null;
        const cachedCoverArt = song?.id ? playerTabResolvedCoverArtVideoUrlCache.get(song.id) : null;
        const cachedUploaded = song?.id ? playerTabResolvedUploadedVideoUrlCache.get(song.id) : null;

        if (directUrl || cachedProcessed) {
            modes.push('lyric');
        }
        if (coverArtUrl || cachedCoverArt) {
            modes.push('cover_art');
        }
        if (cachedUploaded) {
            modes.push('uploaded');
        }
        return modes;
    }

    function setPlayerTabMediaMode(mode) {
        const validModes = ['image', 'lyric', 'cover_art', 'uploaded'];
        const nextMode = validModes.includes(mode) ? mode : 'image';
        if (playerTabCurrentMediaMode === nextMode) {
            updatePlayerTabMediaControls();
            return;
        }

        playerTabCurrentMediaMode = nextMode;
        updatePlayerTabMediaControls();

        if (playerTabCurrentSong) {
            updatePlayerTabUi(playerTabCurrentSong);
        }
    }

    function cyclePlayerTabMediaModeForward() {
        const song = playerTabCurrentSong;
        const sequence = ['image', 'lyric', 'cover_art', 'uploaded'];
        const currentIdx = sequence.indexOf(playerTabCurrentMediaMode);
        const availableModes = getPlayerTabAvailableVideoModes(song);

        let nextIdx = currentIdx + 1;
        if (nextIdx >= sequence.length) nextIdx = 0;

        while (nextIdx !== currentIdx) {
            const candidate = sequence[nextIdx];
            if (availableModes.includes(candidate) || (candidate !== 'image' && song?.id)) {
                setPlayerTabMediaMode(candidate);
                return;
            }
            nextIdx++;
            if (nextIdx >= sequence.length) nextIdx = 0;
        }
    }

    function cyclePlayerTabMediaModeBackward() {
        const song = playerTabCurrentSong;
        const sequence = ['image', 'lyric', 'cover_art', 'uploaded'];
        const currentIdx = sequence.indexOf(playerTabCurrentMediaMode);
        const availableModes = getPlayerTabAvailableVideoModes(song);

        let prevIdx = currentIdx - 1;
        if (prevIdx < 0) prevIdx = sequence.length - 1;

        while (prevIdx !== currentIdx) {
            const candidate = sequence[prevIdx];
            if (availableModes.includes(candidate) || (candidate !== 'image' && song?.id)) {
                setPlayerTabMediaMode(candidate);
                return;
            }
            prevIdx--;
            if (prevIdx < 0) prevIdx = sequence.length - 1;
        }
    }

    function setPlayerTabView(view) {
        const nextView = (view === 'lyrics' || view === 'comments') ? view : 'cover';
        playerTabCurrentView = nextView;

        if (playerTabViewCover) {
            playerTabViewCover.style.display = nextView === 'cover' ? 'flex' : 'none';
        }
        if (playerTabViewLyrics) {
            playerTabViewLyrics.style.display = nextView === 'lyrics' ? 'flex' : 'none';
        }
        if (playerTabViewComments) {
            playerTabViewComments.style.display = nextView === 'comments' ? 'flex' : 'none';
        }

        if (playerTabSubtabCover) {
            playerTabSubtabCover.classList.toggle('active', nextView === 'cover');
        }
        if (playerTabSubtabLyrics) {
            playerTabSubtabLyrics.classList.toggle('active', nextView === 'lyrics');
        }
        if (playerTabSubtabComments) {
            playerTabSubtabComments.classList.toggle('active', nextView === 'comments');
        }

        if (currentPlayingSongId) {
            loadSongComments(currentPlayingSongId);
        }
    }

    if (playerTabSubtabCover) {
        playerTabSubtabCover.addEventListener('click', () => setPlayerTabView('cover'));
    }
    if (playerTabSubtabLyrics) {
        playerTabSubtabLyrics.addEventListener('click', () => setPlayerTabView('lyrics'));
    }
    if (playerTabSubtabComments) {
        playerTabSubtabComments.addEventListener('click', () => setPlayerTabView('comments'));
    }

    // ---- Edit Lyrics ----
    let isEditingLyrics = false;

    function enterLyricsEditMode() {
        if (!playerTabLyrics || !playerTabLyricsEdit || !playerTabLyricsEditActions || !playerTabEditLyricsBtn) return;
        isEditingLyrics = true;
        const song = playerTabCurrentSong;
        playerTabLyricsEdit.value = song?.lyrics || '';
        playerTabLyrics.style.display = 'none';
        playerTabLyricsEdit.style.display = 'block';
        playerTabLyricsEditActions.classList.add('visible');
        playerTabEditLyricsBtn.style.display = 'none';
        playerTabLyricsEdit.focus();
    }

    function exitLyricsEditMode() {
        if (!playerTabLyrics || !playerTabLyricsEdit || !playerTabLyricsEditActions || !playerTabEditLyricsBtn) return;
        isEditingLyrics = false;
        playerTabLyrics.style.display = '';
        playerTabLyricsEdit.style.display = 'none';
        playerTabLyricsEditActions.classList.remove('visible');
        const song = playerTabCurrentSong;
        if (song && !isSongFromOtherArtist(song)) {
            playerTabEditLyricsBtn.style.display = 'block';
        }
    }

    if (playerTabCopyLyricsBtn) {
        playerTabCopyLyricsBtn.addEventListener('click', () => {
            const song = playerTabCurrentSong;
            if (!song || !song.lyrics) return;
            navigator.clipboard.writeText(song.lyrics).then(() => {
                const originalText = playerTabCopyLyricsBtn.textContent;
                playerTabCopyLyricsBtn.textContent = 'Copied!';
                setTimeout(() => {
                    playerTabCopyLyricsBtn.textContent = originalText;
                }, 2000);
            }).catch(() => {
                alert('Failed to copy lyrics.');
            });
        });
    }

    if (playerTabEditLyricsBtn) {
        playerTabEditLyricsBtn.addEventListener('click', () => {
            enterLyricsEditMode();
        });
    }

    if (playerTabLyricsCancel) {
        playerTabLyricsCancel.addEventListener('click', () => {
            exitLyricsEditMode();
        });
    }

    if (playerTabLyricsSave) {
        playerTabLyricsSave.addEventListener('click', async () => {
            const song = playerTabCurrentSong;
            if (!song || !song.id) return;
            const newLyrics = playerTabLyricsEdit ? playerTabLyricsEdit.value : '';
            playerTabLyricsSave.disabled = true;
            playerTabLyricsSave.textContent = 'Saving...';
            try {
                const response = await api.runtime.sendMessage({
                    action: 'set_song_metadata',
                    songId: song.id,
                    lyrics: newLyrics
                });
                if (!response || !response.ok) {
                    playerTabLyricsSave.textContent = 'Save';
                    playerTabLyricsSave.disabled = false;
                    alert('Failed to update lyrics: ' + (response?.error || 'unknown error'));
                    return;
                }
                // Update local song data
                song.lyrics = newLyrics;
                const updateLyrics = (collection) => {
                    if (!Array.isArray(collection)) return;
                    const item = collection.find(s => s.id === song.id);
                    if (item) item.lyrics = newLyrics;
                };
                updateLyrics(allSongs);
                updateLyrics(playlistSongs);
                if (playerTabLyrics) {
                    playerTabLyrics.textContent = newLyrics || 'No lyrics available.';
                }
                void saveToStorage();
                exitLyricsEditMode();
            } catch (err) {
                console.debug('[Downloader] set_song_metadata (lyrics) failed', err);
                alert('Failed to update lyrics.');
            } finally {
                playerTabLyricsSave.textContent = 'Save';
                playerTabLyricsSave.disabled = false;
            }
        });
    }

    if (playerTabMediaToggle) {
        playerTabMediaToggle.addEventListener('click', () => {
            if (!canTogglePlayerTabVideo(playerTabCurrentSong)) return;
            cyclePlayerTabMediaModeForward();
        });
    }
    if (playerTabViewCover && isAndroidDevice) {
        let touchStartX = null;
        let touchStartY = null;

        playerTabViewCover.addEventListener('touchstart', (event) => {
            if (!canTogglePlayerTabVideo(playerTabCurrentSong) || event.touches.length !== 1) {
                touchStartX = null;
                touchStartY = null;
                return;
            }

            touchStartX = event.touches[0].clientX;
            touchStartY = event.touches[0].clientY;
        }, { passive: true });

        playerTabViewCover.addEventListener('touchend', (event) => {
            if (touchStartX == null || !canTogglePlayerTabVideo(playerTabCurrentSong) || event.changedTouches.length !== 1) {
                touchStartX = null;
                touchStartY = null;
                return;
            }

            const deltaX = event.changedTouches[0].clientX - touchStartX;
            const deltaY = event.changedTouches[0].clientY - touchStartY;
            touchStartX = null;
            touchStartY = null;

            if (Math.abs(deltaX) < PLAYER_TAB_MEDIA_SWIPE_THRESHOLD_PX || Math.abs(deltaX) <= Math.abs(deltaY)) {
                return;
            }

            if (deltaX < 0) {
                cyclePlayerTabMediaModeForward();
            } else {
                cyclePlayerTabMediaModeBackward();
            }
        }, { passive: true });
    }
    updatePlayerTabMediaControls();
    setPlayerTabView(playerTabCurrentView);

    async function loadSongComments(songId) {
        if (!playerTabCommentsList) return;
        playerTabCommentsList.innerHTML = '<div class="player-tab-comments-loading">Loading comments...</div>';
        
        try {
            console.log('[BetterSuno] Loading comments for:', songId);
            const response = await sendMessageWithRetry({
                action: 'fetch_song_comments',
                songId: songId
            });

            console.log('[BetterSuno] Comments response:', response);

            if (response?.ok && response.data) {
                renderComments(response.data);
            } else {
                playerTabCommentsList.textContent = '';
                const emptyMsg = document.createElement('div');
                emptyMsg.className = 'player-tab-comments-empty';
                emptyMsg.textContent = `Failed to load comments (${response?.status || 'Error'})`;
                playerTabCommentsList.appendChild(emptyMsg);
            }
        } catch (err) {
            console.error('[BetterSuno] loadSongComments error:', err);
            playerTabCommentsList.innerHTML = '<div class="player-tab-comments-empty">Error loading comments</div>';
        }
    }

    function renderComments(commentsData) {
        if (!playerTabCommentsList) return;
        
        // Suno API returns { results: [], total_count: X, ... }
        const rawComments = Array.isArray(commentsData.results) ? commentsData.results : [];

        const flattenComments = (comments, parentId = null, result = [], byId = new Map()) => {
            comments.forEach(comment => {
                if (!comment || typeof comment !== 'object') return;

                const commentId = typeof comment.id === 'string' ? comment.id : '';
                if (!commentId) return;

                const nestedReplies = Array.isArray(comment.replies) ? comment.replies : [];
                const nextParentId = comment.parent_id || parentId || null;
                const flattenedComment = {
                    ...comment,
                    parent_id: nextParentId,
                    replies: []
                };

                const existing = byId.get(commentId);
                if (existing) {
                    Object.assign(existing, flattenedComment);
                    if (!existing.parent_id && nextParentId) {
                        existing.parent_id = nextParentId;
                    }
                } else {
                    byId.set(commentId, flattenedComment);
                    result.push(flattenedComment);
                }

                if (nestedReplies.length > 0) {
                    flattenComments(nestedReplies, commentId, result, byId);
                }
            });

            return result;
        };

        const allComments = flattenComments(rawComments);
        
        if (allComments.length === 0) {
            playerTabCommentsList.innerHTML = '<div class="player-tab-comments-empty">No comments yet</div>';
            return;
        }

        // Build tree: comments with parent_id are replies
        const commentMap = new Map();
        const rootComments = [];

        // First pass: put all comments in a map
        allComments.forEach(c => {
            commentMap.set(c.id, { ...c, replies: [] });
        });

        // Second pass: link replies to parents
        allComments.forEach(c => {
            const commentWithReplies = commentMap.get(c.id);
            if (c.parent_id && commentMap.has(c.parent_id)) {
                const parent = commentMap.get(c.parent_id);
                if (parent) {
                    parent.replies.push(commentWithReplies);
                } else {
                    // Parent not found in current results, treat as root for now
                    rootComments.push(commentWithReplies);
                }
            } else {
                rootComments.push(commentWithReplies);
            }
        });

        // Recursively render comments
        function renderCommentTree(comment, depth = 0) {
            const author = comment.user_handle || comment.user_display_name || 'Anonymous';
            const text = comment.content || '';
            const date = comment.created_at ? new Date(comment.created_at).toLocaleString() : '';
            const id = comment.id;

            let html = `
                <div class="player-tab-comment-item" style="margin-left: ${depth * 20}px">
                    <div class="player-tab-comment-header">
                        <span class="player-tab-comment-author">@${escapeHtml(author)}</span>
                        <span class="player-tab-comment-date">${escapeHtml(date)}</span>
                    </div>
                    <div class="player-tab-comment-body">${escapeHtml(text)}</div>
                    <div class="player-tab-comment-actions">
                        <span class="player-tab-comment-likes">❤️ ${comment.num_likes || 0}</span>
                        <button class="player-tab-comment-like-btn" data-id="${id}">Like</button>
                        <button class="player-tab-comment-reply-btn" data-id="${id}" data-author="${escapeHtml(author)}">Reply</button>
                    </div>
                </div>
            `;

            if (comment.replies && comment.replies.length > 0) {
                // Sort replies by date (oldest first or newest first?) 
                // Suno usually shows replies oldest first in a thread
                const sortedReplies = comment.replies.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
                html += sortedReplies.map(r => renderCommentTree(r, depth + 1)).join('');
            }

            return html;
        }

        playerTabCommentsList.innerHTML = rootComments.map(c => renderCommentTree(c)).join('');

        // Attach reply button listeners
        const replyButtons = playerTabCommentsList.querySelectorAll('.player-tab-comment-reply-btn');
        replyButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const commentId = btn.getAttribute('data-id');
                const author = btn.getAttribute('data-author');
                setupReplyMode(commentId, author);
            });
        });

        // Attach like button listeners
        const likeButtons = playerTabCommentsList.querySelectorAll('.player-tab-comment-like-btn');
        likeButtons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const commentId = btn.getAttribute('data-id');
                btn.disabled = true;
                try {
                    const response = await sendMessageWithRetry({
                        action: 'update_comment_reaction',
                        commentId: commentId
                    });
                    if (response?.ok) {
                        loadSongComments(currentPlayingSongId);
                    } else {
                        btn.disabled = false;
                    }
                } catch (e) {
                    btn.disabled = false;
                }
            });
        });
    }

    let activeReplyToId = null;

    function setupReplyMode(commentId, author) {
        if (!playerTabCommentInput) return;
        activeReplyToId = commentId;
        playerTabCommentInput.focus();
        
        // Add a visual indicator for reply mode next to the submit button
        let replyIndicator = document.getElementById('player-tab-reply-indicator');
        if (!replyIndicator) {
            replyIndicator = document.createElement('div');
            replyIndicator.id = 'player-tab-reply-indicator';
            replyIndicator.className = 'player-tab-reply-indicator';
            playerTabCommentSubmit.parentNode.insertBefore(replyIndicator, playerTabCommentSubmit);
        }
        replyIndicator.innerHTML = `Replying to @${escapeHtml(author)} <span id="player-tab-cancel-reply">✕</span>`;
        
        const cancelBtn = document.getElementById('player-tab-cancel-reply');
        if (cancelBtn) {
            cancelBtn.addEventListener('click', () => {
                cancelReplyMode();
            });
        }
    }

    function cancelReplyMode() {
        activeReplyToId = null;
        const replyIndicator = document.getElementById('player-tab-reply-indicator');
        if (replyIndicator) {
            replyIndicator.remove();
        }
        // Don't clear input, user might have typed something
    }

    if (playerTabCommentInput && playerTabCommentSubmit) {
        const insertEmojiIntoComment = (emoji) => {
            if (!emoji) return;
            const selectionStart = playerTabCommentInput.selectionStart ?? playerTabCommentInput.value.length;
            const selectionEnd = playerTabCommentInput.selectionEnd ?? playerTabCommentInput.value.length;
            const cursorNext = selectionStart + emoji.length;

            playerTabCommentInput.value =
                playerTabCommentInput.value.substring(0, selectionStart) +
                emoji +
                playerTabCommentInput.value.substring(selectionEnd);

            playerTabCommentInput.selectionStart = playerTabCommentInput.selectionEnd = cursorNext;
            playerTabCommentInput.focus();
            playerTabCommentSubmit.disabled = playerTabCommentInput.value.trim().length === 0;
        };

        setupDesktopEmojiSelector();

        if (playerTabEmojiSelect && isDesktopBrowser) {
            playerTabEmojiSelect.addEventListener('change', () => {
                const emoji = playerTabEmojiSelect.value;
                if (!emoji) return;
                insertEmojiIntoComment(emoji);
                playerTabEmojiSelect.value = '';
            });
        }

        if (playerTabEmojiPicker) {
            playerTabEmojiPicker.addEventListener('click', (e) => {
                if (e.target.classList.contains('emoji-item')) {
                    const emoji = e.target.textContent;
                    insertEmojiIntoComment(emoji);
                }
            });
        }

        playerTabCommentInput.addEventListener('input', () => {
            playerTabCommentSubmit.disabled = playerTabCommentInput.value.trim().length === 0;
            // If user cleared the input and was in reply mode, maybe cancel it? 
            // Or just leave it. Usually mentions are part of the content anyway.
        });

        playerTabCommentSubmit.addEventListener('click', async () => {
            if (!currentPlayingSongId) return;
            const text = playerTabCommentInput.value.trim();
            if (!text) return;

            playerTabCommentSubmit.disabled = true;
            playerTabCommentInput.disabled = true;

            try {
                const response = await sendMessageWithRetry({
                    action: 'post_song_comment',
                    songId: currentPlayingSongId,
                    content: text,
                    parentId: activeReplyToId
                });

                if (response?.ok) {
                    playerTabCommentInput.value = '';
                    cancelReplyMode();
                    loadSongComments(currentPlayingSongId);
                } else {
                    alert('Failed to post comment');
                }
            } catch (err) {
                alert('Error posting comment');
            } finally {
                playerTabCommentSubmit.disabled = false;
                playerTabCommentInput.disabled = false;
            }
        });
    }

    function escapeHtml(unsafe) {
        return (unsafe || '').toString()
             .replace(/&/g, "&amp;")
             .replace(/</g, "&lt;")
             .replace(/>/g, "&gt;")
             .replace(/"/g, "&quot;")
             .replace(/'/g, "&#039;");
    }

    if (progressContainer) {
        progressHandle = progressContainer.querySelector('#player-progress-handle');
        if (!progressHandle) {
            progressHandle = document.createElement('div');
            progressHandle.id = 'player-progress-handle';
            progressContainer.appendChild(progressHandle);
        }
    }

    if (playerTabProgressContainer) {
        playerTabProgressHandle = playerTabProgressContainer.querySelector('#player-tab-progress-handle');
        if (!playerTabProgressHandle) {
            playerTabProgressHandle = document.createElement('div');
            playerTabProgressHandle.id = 'player-tab-progress-handle';
            playerTabProgressHandle.className = 'player-tab-progress-handle';
            playerTabProgressContainer.appendChild(playerTabProgressHandle);
        }
    }

    function formatPlayerTime(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0) {
            return '0:00';
        }

        const total = Math.floor(seconds);
        const mins = Math.floor(total / 60);
        const secs = String(total % 60).padStart(2, '0');
        return `${mins}:${secs}`;
    }

    function updatePlayerProgressUi() {
        if (!audioElement) {
            return;
        }

        const duration = Number.isFinite(audioElement.duration) && audioElement.duration > 0
            ? audioElement.duration
            : 0;
        const current = Number.isFinite(audioElement.currentTime) && audioElement.currentTime >= 0
            ? audioElement.currentTime
            : 0;

        const percent = duration > 0
            ? Math.max(0, Math.min(100, (current / duration) * 100))
            : 0;

        if (progressBar) {
            progressBar.style.width = `${percent}%`;
        }
        if (progressHandle) {
            progressHandle.style.left = `${percent}%`;
        }
        if (playerTime) {
            playerTime.textContent = `${formatPlayerTime(current)} / ${formatPlayerTime(duration)}`;
        }

        // Sync player tab progress
        if (playerTabProgressBar) {
            playerTabProgressBar.style.width = `${percent}%`;
        }
        if (playerTabProgressHandle) {
            playerTabProgressHandle.style.left = `${percent}%`;
        }
        if (playerTabTime) {
            playerTabTime.textContent = `${formatPlayerTime(current)} / ${formatPlayerTime(duration)}`;
        }
    }

    let playerProgressRafId = null;
    function schedulePlayerProgressUiUpdate() {
        if (playerProgressRafId != null) {
            return;
        }

        playerProgressRafId = requestAnimationFrame(() => {
            playerProgressRafId = null;
            updatePlayerProgressUi();
        });
    }

    function seekAudioFromProgressContainer(container, bar, handle, event) {
        if (!audioElement || !container) {
            return;
        }

        if (!Number.isFinite(audioElement.duration) || audioElement.duration <= 0) {
            return;
        }

        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) {
            return;
        }

        const rawOffset = event.clientX - rect.left;
        const clampedOffset = Math.max(0, Math.min(rect.width, rawOffset));
        const seekRatio = clampedOffset / rect.width;
        const seekPercent = seekRatio * 100;

        if (bar) {
            bar.style.width = `${seekPercent}%`;
        }
        if (handle) {
            handle.style.left = `${seekPercent}%`;
        }

        audioElement.currentTime = seekRatio * audioElement.duration;
        updatePlayerProgressUi();
    }

    function isSunoDecoyUrl(url) {
        return !!url && /forbidden/i.test(String(url));
    }

    // One in-flight resolve per song. A play and the auto-cache writer both ask
    // for the same clip; without this map they race two full downloads + two
    // decrypts of the same 2.5 MB file and halve each other's bandwidth.
    const encryptedAudioResolves = new Map(); // songId → { promise, autoCached }

    function resolveEncryptedAudioBlob(song, { autoCached = false } = {}) {
        const songId = song?.id;
        const existing = songId ? encryptedAudioResolves.get(songId) : null;
        if (existing) {
            // The blob is written to IDB once; if any caller wanted it to survive
            // the 7-day sweep, the shared record must carry the tag.
            existing.autoCached = existing.autoCached || autoCached === true;
            return existing.promise;
        }

        const entry = { autoCached: autoCached === true, promise: null };
        if (songId) encryptedAudioResolves.set(songId, entry);

        entry.promise = (async () => {
            try {
                const response = await sendMessageWithRetry({
                    action: 'resolve_suno_audio',
                    clipId: song.id,
                    encryptedUrl: song.audio_url
                });
                if (!response?.ok || !response.data) {
                    throw new Error(response?.error || 'Failed to resolve encrypted audio');
                }
                // Background transports binary as base64 (Chrome messaging is JSON).
                const bytes = typeof response.data === 'string' ? base64ToBytes(response.data) : response.data;
                const blob = new Blob([bytes], { type: 'audio/mp4' });
                // Fire-and-forget: the 2.5 MB IDB write is not on the path to
                // first sound. `entry.autoCached` has absorbed every caller that
                // joined while the download was in flight.
                void saveAudioBlobToIDB(song.id, blob, { autoCached: entry.autoCached });
                return blob;
            } finally {
                if (songId) encryptedAudioResolves.delete(songId);
            }
        })();

        return entry.promise;
    }

    function markSongPlayed(songId) {
        if (!songId) return false;

        const bumpPlayCount = (song) => {
            if (!song) return;
            song.play_count = (normalizePlayCount(song.play_count) || 0) + 1;
        };

        let updated = false;
        let inPlaylist = false;

        const librarySong = allSongs.find(song => song.id === songId);
        if (librarySong) {
            bumpPlayCount(librarySong);
            updated = true;
            void saveSongsToIDB([librarySong]);
        }

        if (Array.isArray(playlistSongs)) {
            const playlistSong = playlistSongs.find(song => song.id === songId);
            if (playlistSong) {
                inPlaylist = true;
                if (playlistSong !== librarySong) {
                    bumpPlayCount(playlistSong);
                }
                updated = true;
            }
        }

        if (!updated) return false;

        if (inPlaylist) {
            const playlistId = getSelectedPlaylistMetadata()?.id;
            if (playlistId) {
                void savePreferenceToIDB(getPlaylistSongsCacheKey(playlistId), playlistSongs);
            }
        }

        // Both "Unplayed" and "Played" views lose the row when its play count
        // changes, so a re-render is needed whenever the filter is active.
        if (getFilterState(filterUnplayed) !== 'off') {
            applyFilter({
                preserveScroll: true,
                minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE)
            });
        } else {
            refreshVisibleSongItems([songId]);
        }

        return true;
    }

    // Opt-in "auto-cache what I listen to": cache a song to the local DB the moment it
    // starts playing, if it isn't cached yet. togglePlay is the single funnel for
    // song rows, the mini player, the Player tab, auto-next and MCP play_song, so this
    // one call site covers every playback path (including other artists' public
    // playlists) with no new wiring.
    //
    // The audio element streams from Suno's CDN, so its bytes can't be captured - this
    // re-fetches the track. That is why the option is off by default and why we skip
    // anything already in the cache.
    async function autoCachePlayedSong(song) {
        if (!autoCacheListenedEnabled) return;
        if (!song || !song.id || !song.audio_url) return;
        if (cachedSongIds.has(song.id)) return;
        if (autoCacheInFlight.has(song.id)) return;

        autoCacheInFlight.add(song.id);
        try {
            // Don't fight the size evictor: at/over the cap the next save would trip
            // evictBySize's oldest-20% trim, so skip until eviction has made room.
            const usageBytes = await estimateDbUsageBytes();
            const maxBytes = (typeof MAX_DB_SIZE_BYTES === 'number') ? MAX_DB_SIZE_BYTES : 0;
            if (maxBytes > 0 && usageBytes >= maxBytes) {
                console.log(`[Downloader] Auto-cache skipped for "${song.title || 'Untitled'}" — local DB is at ${usageBytes}/${maxBytes} bytes`);
                return;
            }

            await cacheSongInDb(song, { autoCached: true });
            // cacheSongInDb already refreshes the item cache; repaint the visible row so
            // the 💾 chip and the Offline filter agree with the DB immediately.
            refreshVisibleSongItems([song.id]);
            console.log(`[Downloader] Auto-cached "${song.title || 'Untitled'}" after playback`);
        } catch (e) {
            // Never surface this in statusDiv — that line reports sync/bulk progress.
            console.error(`[Downloader] Auto-cache failed for "${song.title || song.id}":`, e);
        } finally {
            autoCacheInFlight.delete(song.id);
        }
    }

    function setPlaybackState(state) {
        document.dispatchEvent(new CustomEvent('bettersuno:playback-state', {
            detail: { state }
        }));
    }

    function isCurrentPlaybackRequest(generation, songId) {
        return playbackRequestGeneration === generation
            && currentPlayingSongId === songId;
    }

    function revokeBlobUrl(url) {
        if (!url) {
            return;
        }
        try {
            URL.revokeObjectURL(url);
        } catch (e) {
            console.debug('[Downloader] Failed to revoke blob URL:', e);
        }
    }

    function clearActiveAudioErrorHandler() {
        if (activeAudioErrorHandler && audioElement) {
            audioElement.removeEventListener('error', activeAudioErrorHandler);
        }
        activeAudioErrorHandler = null;
    }

    function clearPendingMcpSeek() {
        if (activeMcpSeekHandler && audioElement) {
            audioElement.removeEventListener('playing', activeMcpSeekHandler);
        }
        activeMcpSeekHandler = null;
    }

    function detachAudioSource() {
        if (!audioElement) {
            return;
        }
        audioElement.pause();
        audioElement.removeAttribute('src');
        audioElement.load();
    }

    function dropCurrentBlobUrl() {
        const url = currentBlobUrl;
        currentBlobUrl = null;
        revokeBlobUrl(url);
    }

    // Invalidate all in-flight playback work. Any cache read, decrypt, fallback
    // or play() result that started before this call fails its generation check
    // and therefore cannot touch the audio element any more.
    function invalidatePlaybackWork({ detach = true, revoke = true } = {}) {
        playbackRequestGeneration += 1;
        playbackIsLoading = false;
        clearPendingMcpSeek();
        clearActiveAudioErrorHandler();
        if (detach) {
            detachAudioSource();
            audioSourceAttached = false;
        }
        if (revoke) {
            dropCurrentBlobUrl();
        }
    }

    function stopPlayback() {
        invalidatePlaybackWork({ detach: true, revoke: true });
        currentPlayingSongId = null;
        setPlaybackState('paused');
        if (playerTitle) {
            playerTitle.textContent = 'No song playing';
        }
        updatePlayerProgressUi();
        updatePlayerTabUi(null);
        refreshVisibleSongPlaybackState();
    }

    function pausePlayback() {
        if (!audioElement) {
            return;
        }
        // Pausing while a source is still being read/decrypted cancels that work
        // and detaches the element. Pausing a mounted source just pauses it so
        // resuming stays instant.
        if (playbackIsLoading) {
            invalidatePlaybackWork({ detach: true, revoke: true });
            setPlaybackState('paused');
            refreshVisibleSongPlaybackState();
            return;
        }
        audioElement.pause();
        setPlaybackState('paused');
        refreshVisibleSongPlaybackState();
    }

    function armPendingMcpSeek(generation, songId, startTime) {
        clearPendingMcpSeek();
        const numericStart = Number(startTime);
        if (!Number.isFinite(numericStart) || numericStart <= 0 || !audioElement) {
            return;
        }
        const onPlaying = () => {
            if (activeMcpSeekHandler === onPlaying) {
                activeMcpSeekHandler = null;
            }
            audioElement.removeEventListener('playing', onPlaying);
            if (!isCurrentPlaybackRequest(generation, songId)) {
                return;
            }
            try {
                audioElement.currentTime = numericStart;
            } catch (e) {
                console.debug('[Downloader] MCP start_time seek failed:', e);
            }
        };
        activeMcpSeekHandler = onPlaying;
        audioElement.addEventListener('playing', onPlaying, { once: true });
    }

    function resumeAttachedAudio(startTime = 0) {
        if (!audioElement || !currentPlayingSongId || !audioSourceAttached) {
            return;
        }
        const generation = playbackRequestGeneration;
        const songId = currentPlayingSongId;
        playbackIsLoading = true;
        setPlaybackState('loading');
        armPendingMcpSeek(generation, songId, startTime);
        let playPromise;
        try {
            playPromise = audioElement.play();
        } catch (e) {
            playPromise = Promise.reject(e);
        }
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch((e) => {
                if (!isCurrentPlaybackRequest(generation, songId)) {
                    return;
                }
                playbackIsLoading = false;
                setPlaybackState('paused');
                refreshVisibleSongPlaybackState();
                console.debug('[Downloader] Play promise rejected:', e);
            });
        }
    }

    function toggleCurrentAudioPlayback() {
        if (!audioElement || !currentPlayingSongId) {
            return;
        }
        if (!audioElement.paused) {
            pausePlayback();
            return;
        }
        if (!audioSourceAttached || playbackIsLoading) {
            const song = getSongLookupMap().get(currentPlayingSongId);
            if (song) {
                void togglePlay(song);
                return;
            }
        }
        resumeAttachedAudio();
    }

    async function togglePlay(song, { startTime = 0 } = {}) {
        if (!song || !song.audio_url) {
            stopPlayback();
            return;
        }

        const isSameSong = currentPlayingSongId === song.id;
        if (isSameSong && audioElement && !audioElement.paused) {
            pausePlayback();
            return;
        }

        if (isSameSong && audioElement && audioSourceAttached && !playbackIsLoading) {
            haptic();
            resumeAttachedAudio(startTime);
            return;
        }

        const generation = ++playbackRequestGeneration;
        const ownsRequest = () => isCurrentPlaybackRequest(generation, song.id);
        playbackIsLoading = true;
        clearPendingMcpSeek();
        clearActiveAudioErrorHandler();

        // Detach the previous source before any await: the selected track is
        // immediately silent and a stale pause event cannot clobber loading UI.
        audioSourceAttached = false;
        detachAudioSource();
        dropCurrentBlobUrl();
        updatePlayerProgressUi();

        const previousSongId = currentPlayingSongId;
        currentPlayingSongId = song.id;
        if (previousSongId !== song.id) {
            markSongPlayed(song.id);
            // Fire-and-forget: caching must never delay or block playback.
            void autoCachePlayedSong(song);
        }

        setPlaybackState('loading');
        miniPlayer.style.display = 'block';
        playerTitle.textContent = song.title || 'Untitled';
        updatePlayerTabUi(song);
        refreshVisibleSongPlaybackState();

        // Use cached audio if available, otherwise stream online (respect requested format if
        // available). A cache read must never be fatal: by this point the song is already
        // marked as playing and audioElement.src has been cleared, so rejecting here would
        // leave the UI showing a playing song with no audio and no mini-player, and most
        // togglePlay callers do not catch. Treat a failed read as "nothing cached".
        let cachedBlob = null;
        try {
            cachedBlob = await getAudioBlobFromIDB(song.id);
        } catch (e) {
            if (!ownsRequest()) {
                return;
            }
            console.warn('[Downloader] Cached audio read failed, falling back to stream:', e?.message || e);
        }
        if (!ownsRequest()) {
            return;
        }

        // Which source the element is on, so the error handler knows what to
        // try next: 'progressive' → decrypt, 'blob' → raw URL.
        let playbackSourceKind = 'plain';
        if (cachedBlob) {
            playbackSourceKind = 'blob';
            const blobUrl = URL.createObjectURL(cachedBlob);
            if (!ownsRequest()) {
                revokeBlobUrl(blobUrl);
                return;
            }
            currentBlobUrl = blobUrl;
            audioElement.src = currentBlobUrl;
        } else if (song.audio_encrypted || isSunoDecoyUrl(song.audio_url) || !song.audio_url) {
            // Prefer an unencoded progressive asset when the record has one: a
            // plain <audio> element streams it natively. Suno does not publish
            // one today (see getProgressivePlaybackUrl), so this normally falls
            // through to the licensed path.
            const desiredFormat = getSelectedFormat();
            const progressiveUrl = getProgressivePlaybackUrl(song, desiredFormat);

            if (progressiveUrl) {
                playbackSourceKind = 'progressive';
                audioElement.src = progressiveUrl;
            } else {
                // Suno encrypts clip audio (m4a-opus). Fetch the license, decrypt
                // in the background, cache the result, then play the blob. Also
                // handles older cached songs whose audio_url is still the
                // /api/forbidden decoy (re-fetched in the background).
                try {
                    const blob = await resolveEncryptedAudioBlob(song);
                    if (!ownsRequest()) {
                        return;
                    }
                    playbackSourceKind = 'blob';
                    const blobUrl = URL.createObjectURL(blob);
                    if (!ownsRequest()) {
                        revokeBlobUrl(blobUrl);
                        return;
                    }
                    currentBlobUrl = blobUrl;
                    audioElement.src = currentBlobUrl;
                } catch (e) {
                    if (!ownsRequest()) {
                        return;
                    }
                    console.error('[Downloader] Encrypted audio resolve failed:', e?.message || String(e));
                    playbackSourceKind = 'raw';
                    audioElement.src = getPlayableAudioUrl(song, desiredFormat) || song.audio_url;
                }
            }
        } else {
            const desiredFormat = getSelectedFormat();
            audioElement.src = getPlayableAudioUrl(song, desiredFormat) || song.audio_url;
        }

        if (!ownsRequest()) {
            return;
        }
        audioSourceAttached = true;
        audioElement.currentTime = 0;
        updatePlayerProgressUi();

        // {once:true} only self-removes when an error actually fires, so each
        // source swap re-arms the handler for the next stage of the fallback.
        const rearmAudioErrorHandler = () => {
            clearActiveAudioErrorHandler();
            if (!ownsRequest()) {
                return;
            }
            activeAudioErrorHandler = onErrorHandler;
            audioElement.addEventListener('error', onErrorHandler, { once: true });
        };
        const onErrorHandler = () => {
            if (!ownsRequest()) {
                return;
            }

            // A progressive stream can fail on an expired URL or a CDN
            // rejection. There is nothing to refresh (the feed advertises
            // only the encrypted asset), so go straight to the licensed
            // decrypt path — never to the /api/forbidden decoy.
            if (playbackSourceKind === 'progressive') {
                playbackSourceKind = 'retrying';
                playbackIsLoading = true;
                (async () => {
                    if (!ownsRequest()) {
                        return;
                    }
                    try {
                        console.log('[Downloader] Progressive stream failed, falling back to licensed resolve');
                        const blob = await resolveEncryptedAudioBlob(song);
                        if (!ownsRequest()) {
                            return;
                        }
                        const blobUrl = URL.createObjectURL(blob);
                        if (!ownsRequest()) {
                            revokeBlobUrl(blobUrl);
                            return;
                        }
                        const prevBlob = currentBlobUrl;
                        playbackSourceKind = 'blob';
                        currentBlobUrl = blobUrl;
                        audioElement.src = currentBlobUrl;
                        if (prevBlob && prevBlob !== currentBlobUrl) {
                            revokeBlobUrl(prevBlob);
                        }
                        audioSourceAttached = true;
                        rearmAudioErrorHandler();
                        audioElement.load();
                        await audioElement.play();
                    } catch (e) {
                        if (ownsRequest()) {
                            playbackIsLoading = false;
                            setPlaybackState('paused');
                            refreshVisibleSongPlaybackState();
                            console.error('[Downloader] Licensed resolve fallback failed:', e?.message || String(e));
                        }
                    }
                })();
                return;
            }

            // Suno's CDN rejects synthesized format rewrites, so fall back to
            // the raw audio URL the API actually served (never re-rewrite).
            // A /api/forbidden decoy is not a source — playing it can only fail.
            const rawUrl = song.audio_url;
            if (rawUrl && rawUrl !== audioElement.src && !isSunoDecoyUrl(rawUrl)) {
                console.log('[Downloader] Playback failed, falling back to raw Suno URL:', rawUrl);
                playbackSourceKind = 'raw';
                playbackIsLoading = true;
                const prevBlob = currentBlobUrl;
                currentBlobUrl = null;
                audioElement.src = rawUrl;
                if (prevBlob) {
                    revokeBlobUrl(prevBlob);
                }
                audioSourceAttached = true;
                audioElement.load();
                const playPromise = audioElement.play();
                if (playPromise && typeof playPromise.catch === 'function') {
                    playPromise.catch(e => {
                        if (ownsRequest()) {
                            playbackIsLoading = false;
                            setPlaybackState('paused');
                            refreshVisibleSongPlaybackState();
                        }
                        console.error('[Downloader] Raw URL fallback also failed:', e);
                    });
                }
            } else if (ownsRequest()) {
                playbackIsLoading = false;
                setPlaybackState('paused');
                refreshVisibleSongPlaybackState();
            }
        };
        rearmAudioErrorHandler();
        armPendingMcpSeek(generation, song.id, startTime);

        audioElement.load();
        let playPromise;
        try {
            playPromise = audioElement.play();
        } catch (e) {
            playPromise = Promise.reject(e);
        }
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(e => {
                if (!ownsRequest()) {
                    return;
                }
                playbackIsLoading = false;
                setPlaybackState('paused');
                refreshVisibleSongPlaybackState();
                console.debug('[Downloader] Play promise rejected:', e);
            });
        }
        if (ownsRequest()) {
            playPauseBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
            refreshVisibleSongPlaybackState();
        }
    }

    function getPreviousSong() {
        if (!Array.isArray(sortedFilteredSongs) || sortedFilteredSongs.length === 0) {
            return null;
        }

        const currentIndex = sortedFilteredSongs.findIndex(song => song.id === currentPlayingSongId);
        if (currentIndex <= 0) {
            return null;
        }

        return sortedFilteredSongs[currentIndex - 1] || null;
    }

    function getNextSongForPlayback() {
        if (!Array.isArray(sortedFilteredSongs) || sortedFilteredSongs.length === 0) {
            return null;
        }

        const currentIndex = sortedFilteredSongs.findIndex(song => song.id === currentPlayingSongId);
        if (currentIndex < 0) {
            return sortedFilteredSongs[0] || null;
        }

        return sortedFilteredSongs[currentIndex + 1] || null;
    }

    function updatePlayerTabUi(song) {
        if (!playerTabSong || !playerTabNoSong) return;

        // Reset lyrics edit mode when switching songs
        if (isEditingLyrics && playerTabCurrentSong && song && playerTabCurrentSong.id !== song.id) {
            exitLyricsEditMode();
        }

        playerTabCurrentSong = song || null;

        const hideVideo = () => {
            if (!playerTabVideo) return;
            playerTabVideo.pause();
            playerTabVideo.removeAttribute('src');
            playerTabVideo.load();
            playerTabVideo.style.display = 'none';
            playerTabVideo.onerror = null;
            playerTabVideo.onloadeddata = null;
        };

        const hideCoverImage = () => {
            if (!playerTabCoverImage) return;
            playerTabCoverImage.style.display = 'none';
            playerTabCoverImage.removeAttribute('src');
        };

        const showCoverImage = (src) => {
            if (!playerTabCoverImage) return;
            if (src) {
                playerTabCoverImage.src = src;
                playerTabCoverImage.style.display = 'block';
            } else {
                hideCoverImage();
            }
        };

        const showNoMedia = () => {
            hideVideo();
            showCoverImage(thumbnailUrl);
        };

        const showVideo = (src, posterUrl = null) => {
            hideCoverImage();
            playerTabVideo.muted = true;
            playerTabVideo.loop = true;
            playerTabVideo.playsInline = true;
            playerTabVideo.poster = posterUrl || '';
            playerTabVideo.onerror = () => {
                showNoMedia();
            };
            playerTabVideo.onloadeddata = () => {
                const playPromise = playerTabVideo.play();
                if (playPromise && typeof playPromise.catch === 'function') {
                    playPromise.catch(() => {
                        // Keep video visible even if autoplay is blocked.
                    });
                }
            };
            playerTabVideo.src = src;
            playerTabVideo.style.display = 'block';
            playerTabVideo.load();
        };

        if (!song) {
            playerTabMediaRequestId += 1;
            playerTabCurrentSongIdForMedia = null;
            playerTabCurrentMediaMode = 'image';
            playerTabNoSong.style.display = 'flex';
            playerTabSong.style.display = 'none';
            hideVideo();
            if (playerTabCoverImage) playerTabCoverImage.style.display = 'none';
            updatePlayerTabMediaControls(null);
            if (playerTabEditLyricsBtn) playerTabEditLyricsBtn.style.display = 'none';
            if (playerTabCopyLyricsBtn) playerTabCopyLyricsBtn.style.display = 'none';
            if (isEditingLyrics) exitLyricsEditMode();
            return;
        }

        if (playerTabCurrentSongIdForMedia !== song.id) {
            playerTabCurrentSongIdForMedia = song.id;
            playerTabCurrentMediaMode = 'image';
        }

        const requestId = ++playerTabMediaRequestId;
        const isStillCurrentSong = () => requestId === playerTabMediaRequestId && currentPlayingSongId === song.id;

        playerTabNoSong.style.display = 'none';
        playerTabSong.style.display = 'flex';
        setPlayerTabView(playerTabCurrentView);

        if (playerTabTitle) {
            playerTabTitle.textContent = song.title || 'Untitled';
        }

        if (playerTabLyrics) {
            const lyrics = song.lyrics || '';
            playerTabLyrics.textContent = lyrics || 'No lyrics available.';
        }

        // Show/hide Edit Lyrics button for owned songs
        if (playerTabEditLyricsBtn) {
            if (!isSongFromOtherArtist(song) && !isEditingLyrics) {
                playerTabEditLyricsBtn.style.display = 'block';
            } else {
                playerTabEditLyricsBtn.style.display = 'none';
            }
        }
        if (playerTabCopyLyricsBtn) {
            playerTabCopyLyricsBtn.style.display = song?.lyrics ? 'block' : 'none';
        }
        if (playerTabLyricsEditActions && !isEditingLyrics) {
            playerTabLyricsEditActions.classList.remove('visible');
        }

        const thumbnailUrl = getPlayerTabCoverImageUrl(song);
        const directVideoUrl = getPlayerTabDirectVideoUrl(song);
        const cachedResolvedVideoUrl = song.id ? playerTabResolvedVideoUrlCache.get(song.id) || null : null;
        const cachedCoverArtVideoUrl = song.id ? playerTabResolvedCoverArtVideoUrlCache.get(song.id) || null : null;
        const cachedUploadedVideoUrl = song.id ? playerTabResolvedUploadedVideoUrlCache.get(song.id) || null : null;
        const videoUrl = getPlayerTabVideoUrlForMode(song, playerTabCurrentMediaMode);
        const isVideoMode = playerTabCurrentMediaMode === 'lyric' || playerTabCurrentMediaMode === 'cover_art' || playerTabCurrentMediaMode === 'uploaded';
        updatePlayerTabMediaControls(song);

        if (playerTabVideo) {
            if (isVideoMode && videoUrl) {
                showVideo(videoUrl, thumbnailUrl);
            } else {
                showNoMedia();
            }

            const needsResolution =
                (playerTabCurrentMediaMode === 'lyric' && !directVideoUrl && !cachedResolvedVideoUrl)
                || (playerTabCurrentMediaMode === 'cover_art' && !song.video_cover_url && !cachedCoverArtVideoUrl)
                || (playerTabCurrentMediaMode === 'uploaded' && !videoUrl && !cachedUploadedVideoUrl);

            if (needsResolution && song.id) {
                void (async () => {
                    try {
                        const response = await sendMessageWithRetry({
                            action: 'resolve_song_cover_video',
                            songId: song.id
                        });

                        if (!isStillCurrentSong()) {
                            return;
                        }

                        if (response?.ok) {
                            if (response.lyricVideoUrl) {
                                playerTabResolvedVideoUrlCache.set(song.id, response.lyricVideoUrl);
                            }
                            if (response.coverArtVideoUrl) {
                                playerTabResolvedCoverArtVideoUrlCache.set(song.id, response.coverArtVideoUrl);
                            }
                            if (response.uploadedVideoUrl) {
                                playerTabResolvedUploadedVideoUrlCache.set(song.id, response.uploadedVideoUrl);
                            }
                            if (response.processedVideoUrl && !response.lyricVideoUrl) {
                                playerTabResolvedVideoUrlCache.set(song.id, response.processedVideoUrl);
                            }
                        }

                        if (response?.ok && !response.lyricVideoUrl && !response.coverArtVideoUrl && !response.uploadedVideoUrl && typeof response.videoUrl === 'string') {
                            playerTabResolvedVideoUrlCache.set(song.id, response.videoUrl);
                        }

                        const resolvedUrl = getPlayerTabVideoUrlForMode(song, playerTabCurrentMediaMode);

                        if (resolvedUrl) {
                            updatePlayerTabMediaControls(song);
                            if (!playerTabVideo || resolvedUrl !== playerTabVideo.getAttribute('src')) {
                                showVideo(resolvedUrl, thumbnailUrl);
                            }
                        } else if (playerTabCurrentMediaMode === 'uploaded' || playerTabCurrentMediaMode === 'cover_art') {
                            setPlayerTabMediaMode('image');
                        }
                    } catch (e) {
                    }
                })();
            }
        }
    }

    async function playNextSongAutomatically() {
        const nextSong = getNextSongForPlayback();
        if (!nextSong) {
            stopPlayback();
            if (playerTitle) {
                playerTitle.textContent = 'Queue finished';
            }
            return;
        }

        try {
            await togglePlay(nextSong);
        } catch (e) {
            setPlaybackState('paused');
            console.debug('[Downloader] Auto-advance failed:', e);
        }
    }

    if (playPauseBtn) {
        playPauseBtn.addEventListener('click', () => {
            haptic();
            toggleCurrentAudioPlayback();
        });
    }

    if (playerTabPlayPause) {
        playerTabPlayPause.addEventListener('click', () => {
            toggleCurrentAudioPlayback();
        });
    }

    if (playerTabPrev) {
        playerTabPrev.addEventListener('click', () => {
            const prevSong = getPreviousSong();
            if (prevSong) {
                void togglePlay(prevSong);
            }
        });
    }

    if (playerTabNext) {
        playerTabNext.addEventListener('click', () => {
            const nextSong = getNextSongForPlayback();
            if (nextSong) {
                void togglePlay(nextSong);
            }
        });
    }

    if (audioElement) {
        audioElement.addEventListener('timeupdate', () => {
            schedulePlayerProgressUiUpdate();
        });

        audioElement.addEventListener('loadedmetadata', () => {
            updatePlayerProgressUi();
        });

        audioElement.addEventListener('durationchange', () => {
            updatePlayerProgressUi();
        });

        audioElement.addEventListener('canplay', () => {
            updatePlayerProgressUi();
        });

        audioElement.addEventListener('seeked', () => {
            updatePlayerProgressUi();
        });

        audioElement.addEventListener('play', () => {
            if (!currentPlayingSongId || !audioSourceAttached) {
                return;
            }
            playbackIsLoading = false;
            setPlaybackState('playing');
            refreshVisibleSongPlaybackState();
        });

        audioElement.addEventListener('playing', () => {
            if (!currentPlayingSongId || !audioSourceAttached) {
                return;
            }
            playbackIsLoading = false;
            setPlaybackState('playing');
            refreshVisibleSongPlaybackState();
        });

        audioElement.addEventListener('pause', () => {
            // Detaching the old source during a track switch queues a pause
            // event. While a new request is loading it must not overwrite the
            // loading state or playback UI.
            if (playbackIsLoading) {
                return;
            }
            setPlaybackState('paused');
            refreshVisibleSongPlaybackState();
        });

        audioElement.addEventListener('ended', () => {
            setPlaybackState(getNextSongForPlayback() ? 'loading' : 'paused');
            void playNextSongAutomatically();
        });
    }

    if (audioElement && progressContainer) {
        progressContainer.addEventListener('click', (event) => {
            seekAudioFromProgressContainer(progressContainer, progressBar, progressHandle, event);
        });
    }

    if (audioElement && playerTabProgressContainer) {
        playerTabProgressContainer.addEventListener('click', (event) => {
            seekAudioFromProgressContainer(playerTabProgressContainer, playerTabProgressBar, playerTabProgressHandle, event);
        });
    }

    // ========================================================================
    // IndexedDB Helpers
    // ========================================================================

    const idbApi = window.BetterSunoIDB;

    if (!idbApi) {
        console.error('[Downloader] BetterSunoIDB is unavailable');
        return;
    }

    const {
        deleteAudioBlobFromIDB,
        deleteImageBlobFromIDB,
        deletePreferenceFromIDB,
        estimateDbUsageBytes,
        evictStaleBlobs,
        getAllCachedSongIdsFromIDB,
        getAllImageCacheMeta,
        getAllRecordsFromStore,
        getAudioBlobFromIDB,
        getImageBlobFromIDB,
        loadPreferenceFromIDB,
        loadSongsFromIDB,
        MAX_DB_SIZE_BYTES,
        saveAudioBlobToIDB,
        saveImageBlobToIDB,
        savePreferenceToIDB,
        saveSongsToIDB
    } = idbApi;

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) {
            return '0 B';
        }

        const units = ['B', 'KB', 'MB', 'GB'];
        let value = bytes;
        let unitIndex = 0;

        while (value >= 1024 && unitIndex < units.length - 1) {
            value /= 1024;
            unitIndex += 1;
        }

        const rounded = value >= 100 || unitIndex === 0 ? Math.round(value) : value.toFixed(1);
        return `${rounded} ${units[unitIndex]}`;
    }

    // ========================================================================
    // DOM Elements
    // ========================================================================

    const statusDiv = document.getElementById("status");
    const folderInput = document.getElementById("folder");
    function getSelectedFormat() {
        const el = document.querySelector('input[name="format"]:checked');
        return el ? el.value : 'm4a';
    }

    // Playback/caching must use a URL Suno actually serves. This never
    // synthesizes a URL by swapping the extension (.mp3 -> .m4a) or appending a
    // format= query — Suno's CDN rejects those rewrites (403), which broke inline
    // playback. It only returns URLs Suno advertises for the song, falling back
    // to the raw audio_url.
    function getPlayableAudioUrl(song, format) {
        if (!song || !song.audio_url) return null;
        const requested = String(format || '').trim().toLowerCase();
        if (!requested) return song.audio_url;

        const urlCandidates = [
            song.audio_url,
            song.stream_audio_url,
            song.song_path,
            song.metadata?.audio_url,
            song.metadata?.stream_audio_url,
            song.metadata?.song_path,
            song.meta?.audio_url,
            song.meta?.stream_audio_url,
            song.meta?.song_path
        ].filter(Boolean);

        for (const candidate of urlCandidates) {
            const normalized = String(candidate || '').toLowerCase();
            if (requested === 'm4a' && normalized.includes('.m4a')) return candidate;
            if (requested === 'wav' && normalized.includes('.wav')) return candidate;
        }

        return song.audio_url;
    }

    const formatRadios = document.querySelectorAll('input[name="format"]');
    
    // Default settings (no longer in UI)
    const maxPages = 0; // 0 = unlimited
    const isPublicOnly = false; // fetch all songs
    const downloadBtn = document.getElementById("downloadBtn");
    const stopDownloadBtn = document.getElementById("stopDownloadBtn");
    const downloadDialog = document.getElementById("bettersuno-download-dialog");
    const downloadDialogCloseBtn = document.getElementById("downloadDialogCloseBtn");
    const downloadDialogCancelBtn = document.getElementById("downloadDialogCancelBtn");
    const downloadDialogConfirmBtn = document.getElementById("downloadDialogConfirmBtn");
    const stopFetchBtn = document.getElementById("bettersuno-stop-fetch-btn");
    const cacheAllBtn = document.getElementById("cacheAllBtn");
    const stopCacheBtn = document.getElementById("stopCacheBtn");
    const deleteCachedBtn = document.getElementById("deleteCachedBtn");
    const dbUsageValue = document.getElementById("bettersuno-db-usage");
    const filterInput = document.getElementById("filterInput");
    const filterLiked = document.getElementById("filterLiked");
    const filterStems = document.getElementById("filterStems");
    const filterPublic = document.getElementById("filterPublic");
    const filterOffline = document.getElementById("filterOffline");
    const filterUnplayed = document.getElementById("filterUnplayed");
    const filterModel = document.getElementById("filterModel");
    const sortSelect = document.getElementById("sortSelect");
    const playlistFilter = document.getElementById("playlistFilter");
    const deletePlaylistBtn = document.getElementById("deletePlaylistBtn");
    const selectAllButton = document.getElementById("selectAll");
    const addToPlaylistBtn = document.getElementById("addToPlaylistBtn");
    const removeFromPlaylistBtn = document.getElementById("removeFromPlaylistBtn");
    const syncNewBtn = document.getElementById("syncNewBtn");
    const downloadMusicCheckbox = document.getElementById("downloadMusic");
    const downloadLyricsCheckbox = document.getElementById("downloadLyrics");
    const downloadImageCheckbox = document.getElementById("downloadImage");
    const songList = document.getElementById("songList");
    const songCount = document.getElementById("songCount");
    const songListContainer = document.getElementById("songListContainer");

    function isSongListVisible() {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            return false;
        }

        if (!songList) {
            return false;
        }

        const containerRect = songList.getBoundingClientRect();
        return containerRect.width > 0 && containerRect.height > 0;
    }

    function getVisibleSongIds() {
        if (!isSongListVisible()) {
            return [];
        }

        if (visibleSongItems.size > 0) {
            return Array.from(visibleSongItems.keys());
        }

        // The observer has not reported anything. That is normal for the very
        // first frame after a render, but it would also be true if the observer
        // silently stopped working — so fall back to the old rect scan until the
        // observer has proved itself at least once since the last render.
        if (!visibleObserverHasReported) {
            return scanVisibleSongIdsByRect();
        }

        return [];
    }

    // The pre-IntersectionObserver implementation, kept as a fallback. It costs
    // one layout read per rendered item, so it must not run on the scroll path.
    function scanVisibleSongIdsByRect() {
        if (!songList) {
            return [];
        }

        const containerRect = songList.getBoundingClientRect();
        const bufferedTop = containerRect.top - 80;
        const bufferedBottom = containerRect.bottom + 80;

        return Array.from(songList.querySelectorAll('.song-item[data-song-id]'))
            .filter(item => {
                const r = item.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) {
                    return false;
                }
                return r.bottom >= bufferedTop && r.top <= bufferedBottom;
            })
            .map(item => item.dataset.songId)
            .filter(Boolean);
    }

    function refreshVisibleSongItems(songIds) {
        if (!songList || !Array.isArray(songIds) || songIds.length === 0) {
            return;
        }

        const songLookup = getSongLookupMap();

        songIds.forEach(songId => {
            // renderedSongItems is the authority on "which element is this song
            // rendered as" — the old querySelectorAll over the list was
            // O(rendered items) on every scroll tick.
            const oldItem = renderedSongItems.get(songId);
            if (!oldItem || oldItem.parentNode !== songList) {
                return;
            }

            const song = songLookup.get(songId);
            if (!song) {
                return;
            }

            if ((oldItem.dataset.renderSignature || '') === getSongItemRenderSignature(song)) {
                return;
            }

            const newItem = getOrCreateSongListItem(song);
            if (newItem === oldItem) {
                return;
            }

            if (songListVisibleObserver) {
                songListVisibleObserver.unobserve(oldItem);
            }
            oldItem.dataset.visibleObserved = '0';
            songList.replaceChild(newItem, oldItem);
            renderedSongItems.set(songId, newItem);
        });
    }

    function refreshCurrentVisibleSongMetadata(options = {}) {
        const { forceRefresh = false } = options;
        const visibleIds = getVisibleSongIds();
        if (visibleIds.length === 0) {
            return;
        }

        // Panel open / scroll / tab return: rows whose covers were deferred
        // while the list was hidden get their network work now.
        hydrateVisibleThumbnails(visibleIds);
        refreshVisibleSongItems(visibleIds);
        void refreshVisibleSongsMetadata(visibleIds, { forceRefresh });
    }

    function scheduleVisibleSongRefresh() {
        if (songListVisibleRefreshTimer) {
            clearTimeout(songListVisibleRefreshTimer);
        }
        if (songListVisibleRefreshFollowupTimer) {
            clearTimeout(songListVisibleRefreshFollowupTimer);
        }
        if (songListVisibleRefreshIntervalTimer) {
            clearInterval(songListVisibleRefreshIntervalTimer);
        }
        songListVisibleRefreshTimer = setTimeout(() => {
            refreshCurrentVisibleSongMetadata();
            songListVisibleRefreshFollowupTimer = setTimeout(() => {
                refreshCurrentVisibleSongMetadata();
            }, VISIBLE_SONG_REFRESH_REPEAT_MS);
            songListVisibleRefreshIntervalTimer = setInterval(() => {
                refreshCurrentVisibleSongMetadata();
            }, VISIBLE_SONG_REFRESH_INTERVAL_MS);
        }, VISIBLE_SONG_REFRESH_DEBOUNCE_MS);
    }

    if (songList) {
        // rAF-throttled: a scroll gesture emits far more events than the frame
        // rate, and each one reset the debounce timer. One call per frame keeps
        // the debounce semantics and drops the timer churn.
        songList.addEventListener('scroll', () => {
            if (songListScrollRafPending) {
                return;
            }
            songListScrollRafPending = true;
            const run = () => {
                songListScrollRafPending = false;
                scheduleVisibleSongRefresh();
            };
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(run);
            } else {
                setTimeout(run, 0);
            }
        }, { passive: true });
        window.addEventListener('resize', scheduleVisibleSongRefresh);
    }
    const versionFooter = document.getElementById("versionFooter");

    // hide stop-fetch button initially
    if (stopFetchBtn) {
        stopFetchBtn.style.display = 'none';
    }

    function setFetchUiState(active) {
        if (syncNewBtn) {
            syncNewBtn.disabled = false;
            syncNewBtn.textContent = active ? 'Stop' : 'Refresh';
            syncNewBtn.classList.toggle('btn-stop', active);
        }
        if (stopFetchBtn) {
            stopFetchBtn.style.display = 'none';
        }
    }

    function stopCurrentFetch() {
        if (currentFetchMode === 'idle') {
            return;
        }

        statusDiv.innerText = 'Stopping refresh...';
        currentFetchMode = 'idle';
        currentMetadataRefreshRequested = false;
        setFetchUiState(false);

        try {
            api.runtime.sendMessage({ action: 'stop_fetch' });
        } catch (e) {
            console.debug('[Downloader] Could not send stop fetch request:', e?.message || String(e));
        }
    }

    function formatRelativeTime(value) {
        if (!value) {
            return 'never';
        }

        const ts = typeof value === 'number' ? value : Date.parse(value);
        if (!Number.isFinite(ts)) {
            return 'unknown';
        }

        const diffMs = Date.now() - ts;
        const diffMinutes = Math.round(diffMs / 60000);
        if (diffMinutes <= 1) return 'just now';
        if (diffMinutes < 60) return `${diffMinutes}m ago`;

        const diffHours = Math.round(diffMinutes / 60);
        if (diffHours < 24) return `${diffHours}h ago`;

        const diffDays = Math.round(diffHours / 24);
        if (diffDays < 7) return `${diffDays}d ago`;

        try {
            return new Date(ts).toLocaleDateString();
        } catch {
            return 'unknown';
        }
    }

    // Measuring usage means reading the whole songs store *and* deserialising
    // every cached audio blob (estimateDbUsageBytes). It used to run at startup
    // and on every saveSyncMeta() — several times per session, on the same main
    // thread the panel opens on — to fill a label that only the Settings tab
    // can display. Compute it lazily, when it is actually on screen.
    let dbUsageLastComputedAt = 0;
    const DB_USAGE_RECOMPUTE_MS = 30 * 1000;

    async function refreshDbUsageDisplay(options = {}) {
        const { force = false } = options;
        if (!dbUsageValue) {
            return;
        }

        const isVisible = typeof dbUsageValue.getClientRects === 'function'
            && dbUsageValue.getClientRects().length > 0;
        if (!isVisible && !force) {
            return;
        }

        if (!force && dbUsageLastComputedAt && (Date.now() - dbUsageLastComputedAt) < DB_USAGE_RECOMPUTE_MS) {
            return;
        }

        dbUsageValue.textContent = 'Calculating...';
        try {
            const bytes = await estimateDbUsageBytes();
            dbUsageLastComputedAt = Date.now();
            dbUsageValue.textContent = `${formatBytes(bytes)} used locally`;
            dbUsageValue.title = `Approximate IndexedDB usage for BetterSuno: ${bytes.toLocaleString()} bytes`;
        } catch (e) {
            dbUsageValue.textContent = 'Unavailable';
            dbUsageValue.title = e?.message || 'Failed to measure IndexedDB usage';
        }
    }

    async function saveSyncMeta(patch = {}) {
        syncMeta = {
            ...syncMeta,
            ...patch
        };
        try {
            await savePreferenceToIDB(SYNC_META_KEY, syncMeta);
            void refreshDbUsageDisplay();
        } catch (e) {
            console.error('[Downloader] Failed to save sync metadata:', e);
        }
    }

    function setCachingUiState(active) {
        if (cacheAllBtn) {
            cacheAllBtn.disabled = active;
            cacheAllBtn.textContent = active ? 'Saving to DB...' : 'Save to DB';
        }
        if (stopCacheBtn) {
            stopCacheBtn.disabled = false;
            stopCacheBtn.classList.toggle('hidden', !active);
        }
    }



    try {
        const version = api.runtime.getManifest()?.version;
        if (versionFooter && version) {
            versionFooter.textContent = `v${version}`;
        }
    } catch (e) {
        if (versionFooter) {
            versionFooter.textContent = "v?";
        }
    }

    // Load from storage on startup. Show that something is happening: an empty
    // list for the first moments looked like a failed panel, not a load.
    if (statusDiv) {
        statusDiv.innerText = "Loading library...";
    }
    void loadFromStorage();

    // Settings > "Auto-cache songs I listen to" can be toggled while this page stays
    // open, and must also work with the panel closed, so re-read the pref on demand
    // instead of only at startup.
    document.addEventListener('bettersuno:settings-changed', (event) => {
        if (event?.detail && typeof event.detail.autoCacheListened === 'boolean') {
            autoCacheListenedEnabled = event.detail.autoCacheListened;
            return;
        }
        void (async () => {
            autoCacheListenedEnabled = (await loadPreferenceFromIDB(AUTO_CACHE_PREF_KEY)) === true;
        })();
    });

    // Save format preference when changed
    formatRadios.forEach(r => r.addEventListener("change", async () => {
        await savePreferenceToIDB('sunoFormat', getSelectedFormat());
    }));

    // Save folder preference when changed
    folderInput.addEventListener("change", () => {
        saveToStorage();
    });

    // Check if fetching is in progress
    checkFetchState();

    // Check if downloading is in progress (important when popup is reopened)
    checkDownloadState();

    function setDownloadUiState(isRunning) {
        if (isRunning) {
            downloadBtn.disabled = true;
            downloadBtn.textContent = "Downloading...";
            stopDownloadBtn.classList.remove("hidden");
        } else {
            downloadBtn.disabled = false;
            downloadBtn.textContent = "Download";
            stopDownloadBtn.classList.add("hidden");
        }
    }

    function base64ToBytes(base64) {
        const binary = atob(String(base64 || ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    function saveFileInPage(bytes, mimeType, filename) {
        let payload = null;

        if (bytes instanceof ArrayBuffer) {
            payload = bytes;
        } else if (ArrayBuffer.isView(bytes)) {
            payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        } else if (Array.isArray(bytes)) {
            payload = new Uint8Array(bytes).buffer;
        }

        if (!(payload instanceof ArrayBuffer)) {
            throw new Error('Invalid download payload');
        }

        // Always application/octet-stream: the filename (anchor.download)
        // already carries the correct extension, and Firefox for Android
        // appends the extension it maps from the blob's MIME type
        // (audio/mp4 -> .mp4), producing double extensions like
        // "song.m4a.mp4". An opaque blob type keeps the filename
        // authoritative. (The mimeType parameter is kept for the message
        // shape but must not influence the saved filename.)
        const blob = new Blob([payload], { type: 'application/octet-stream' });
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = typeof filename === 'string' ? filename : '';
        anchor.rel = 'noopener';
        anchor.style.display = 'none';

        (document.body || document.documentElement).appendChild(anchor);
        anchor.click();
        anchor.remove();

        setTimeout(() => {
            URL.revokeObjectURL(objectUrl);
        }, 60000);
    }

    function writeAsciiToView(view, offset, text) {
        for (let i = 0; i < text.length; i++) {
            view.setUint8(offset + i, text.charCodeAt(i));
        }
    }

    // Encodes decoded audio to 16-bit PCM WAV (RIFF).
    function encodePcmWav(audioBuffer) {
        const numChannels = audioBuffer.numberOfChannels;
        const sampleRate = audioBuffer.sampleRate;
        const length = audioBuffer.length;
        const blockAlign = numChannels * 2;
        const dataSize = length * blockAlign;
        const buffer = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buffer);

        writeAsciiToView(view, 0, 'RIFF');
        view.setUint32(4, 36 + dataSize, true);
        writeAsciiToView(view, 8, 'WAVE');
        writeAsciiToView(view, 12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, numChannels, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * blockAlign, true);
        view.setUint16(32, blockAlign, true);
        view.setUint16(34, 16, true);
        writeAsciiToView(view, 36, 'data');
        view.setUint32(40, dataSize, true);

        const channels = [];
        for (let c = 0; c < numChannels; c++) {
            channels.push(audioBuffer.getChannelData(c));
        }

        let offset = 44;
        for (let i = 0; i < length; i++) {
            for (let c = 0; c < numChannels; c++) {
                const sample = Math.max(-1, Math.min(1, channels[c][i]));
                view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
                offset += 2;
            }
        }

        return buffer;
    }

    // Decodes the (already decrypted) stream in the page and returns WAV bytes.
    async function transcodeAudioBytesToWav(encodedBytes) {
        let payload = null;
        if (encodedBytes instanceof ArrayBuffer) {
            payload = encodedBytes;
        } else if (ArrayBuffer.isView(encodedBytes)) {
            payload = encodedBytes.buffer.slice(encodedBytes.byteOffset, encodedBytes.byteOffset + encodedBytes.byteLength);
        } else if (Array.isArray(encodedBytes)) {
            payload = new Uint8Array(encodedBytes).buffer;
        }

        if (!(payload instanceof ArrayBuffer)) {
            throw new Error('Invalid WAV render payload');
        }

        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) {
            throw new Error('Web Audio API unavailable for WAV rendering');
        }

        const ctx = new AudioContextCtor();
        try {
            const audioBuffer = await ctx.decodeAudioData(payload.slice(0));
            return encodePcmWav(audioBuffer);
        } finally {
            try { await ctx.close(); } catch (e) {}
        }
    }

    async function checkFetchState() {
        try {
            // Two attempts, not ten: this is a startup probe, and a background
            // that is unreachable must not spend ~8s of retry churn before the
            // panel can settle. The library crawl keeps the full retry budget.
            const response = await sendMessageWithRetry({ action: "get_fetch_state" }, { retries: 2 });
            if (response && response.isFetching) {
                currentFetchMode = syncMeta.lastSyncMode || 'incremental';
                statusDiv.innerText = "Fetching in progress...";
                setFetchUiState(true);
            }
        } catch (e) {
            // Ignore errors (e.g., no response)
        }
    }

    function startAutoFetch() {
        startFullRefresh({ confirmUser: true });
    }

    async function startFullRefresh(options = {}) {
        const { confirmUser = true } = options;
        if (currentFetchMode !== 'idle') {
            return;
        }

        currentMetadataRefreshRequested = false;

        if (confirmUser) {
            const proceed = confirm("BetterSuno will reload your full Suno library. This may take a while. Continue?");
            if (!proceed) {
                statusDiv.innerText = "Refresh cancelled.";
                return;
            }
        }

        currentFetchMode = 'full';
        runAddedCount = 0;
        runMetadataUpdateCount = 0;
        runStartSongCount = allSongs.length;
        setFetchUiState(true);
        void saveSyncMeta({
            syncStatus: 'running',
            lastSyncMode: 'full',
            lastError: null
        });

        statusDiv.innerText = "Refreshing full library...";
        console.log('[Downloader] Starting full refresh...');
        try {
            const response = await sendMessageWithRetry({
                action: "fetch_songs",
                isPublicOnly: isPublicOnly,
                maxPages: maxPages
            });
            if (response?.error) {
                console.error('[Downloader] Fetch songs error:', response.error);
                statusDiv.innerText = response.error;
            } else {
                console.log('[Downloader] Fetch request sent successfully');
            }
        } catch (e) {
            console.debug('[Downloader] Could not send fetch request:', e);
            statusDiv.innerText = "Fetching songs in background...";
            currentFetchMode = 'idle';
            setFetchUiState(false);
        }
    }

    async function startIncrementalSync(options = {}) {
        const { automatic = false, refreshMetadata = false } = options;

        if (currentFetchMode !== 'idle') {
            return;
        }

        if (!allSongs.length) {
            startFullRefresh({ confirmUser: !automatic });
            return;
        }

        const metadataRefreshIds = refreshMetadata
            ? allSongs.map(song => song.id).filter(id => typeof id === 'string' && id)
            : [];
        currentMetadataRefreshRequested = metadataRefreshIds.length > 0;

        currentFetchMode = 'incremental';
        runAddedCount = 0;
        runMetadataUpdateCount = 0;
        runStartSongCount = allSongs.length;
        setFetchUiState(true);
        void saveSyncMeta({
            syncStatus: 'running',
            lastSyncMode: 'incremental',
            lastError: null
        });

        statusDiv.innerText = automatic ? "Checking for new songs..." : "Refreshing songs and metadata...";

        try {
            const response = await sendMessageWithRetry({
                action: "fetch_songs",
                isPublicOnly: false,
                maxPages: 0,
                checkNewOnly: true,
                knownIds: allSongs.map(song => song.id),
                metadataRefreshIds
            });
            if (response?.error) {
                console.log('[Downloader] Incremental refresh error:', response.error);
            } else {
                console.log('[Downloader] Incremental refresh request sent');
            }
        } catch (e) {
            console.debug('[Downloader] Could not refresh:', e);
            currentFetchMode = 'idle';
            currentMetadataRefreshRequested = false;
            setFetchUiState(false);
            statusDiv.innerText = "Refresh failed: " + (e?.message || String(e));
            void saveSyncMeta({
                syncStatus: 'error',
                lastError: e?.message || String(e)
            });
        }
    }

    async function checkDownloadState() {
        try {
            const response = await sendMessageWithRetry({ action: "get_download_state" }, { retries: 2 });
            if (response && response.isDownloading) {
                setDownloadUiState(true);
                statusDiv.innerText = "Download in progress...";
            }
        } catch (e) {
            // Ignore errors
        }
    }

    let libraryLoadFailed = false;

    async function loadFromStorage() {
        let savedSelectedPlaylist = '';
        try {
            console.log('[Downloader] Loading songs from IndexedDB...');
            // Load songs and cached audio IDs from IndexedDB in parallel
            const [loadedSongs, savedFormat, savedSongsMeta, cachedIds, savedSyncMeta, persistedSelectedPlaylist, savedAutoCache, imageCacheMetaRecords] = await Promise.all([
                loadSongsFromIDB(),
                loadPreferenceFromIDB('sunoFormat'),
                loadPreferenceFromIDB('sunoSongsList'),
                getAllCachedSongIdsFromIDB(),
                loadPreferenceFromIDB(SYNC_META_KEY),
                loadPreferenceFromIDB(SELECTED_PLAYLIST_KEY),
                loadPreferenceFromIDB(AUTO_CACHE_PREF_KEY),
                getAllImageCacheMeta()
            ]);
            // null means the read failed (blocked upgrade, timed-out open), []
            // means the library is genuinely empty. The two need different UI.
            const savedSongs = Array.isArray(loadedSongs) ? loadedSongs : null;
            libraryLoadFailed = savedSongs === null;
            savedSelectedPlaylist = persistedSelectedPlaylist || '';
            autoCacheListenedEnabled = savedAutoCache === true;

            cachedSongIds = new Set(cachedIds);
            syncMeta = {
                ...createDefaultSyncMeta(),
                ...(savedSyncMeta || {})
            };

            // Hydrate the thumbnail hit/miss index before the first render so a
            // cached cover is painted without touching the network.
            thumbnailMeta.clear();
            (Array.isArray(imageCacheMetaRecords) ? imageCacheMetaRecords : []).forEach((record) => {
                if (!record?.songId || !record.url) {
                    return;
                }
                thumbnailMeta.set(record.songId, {
                    url: record.url,
                    size: Number(record.size) || 0,
                    timestamp: Number(record.timestamp) || 0
                });
            });

            console.log('[Downloader] Loaded', savedSongs?.length || 0, 'songs,', cachedSongIds.size, 'cached audio blobs,', thumbnailMeta.size, 'cached thumbnails from IndexedDB');

            // Eviction and the usage estimate both deserialise every cached
            // audio blob. Run them once the panel has painted instead of in
            // front of the first library render.
            whenIdle(() => {
                if (typeof evictStaleBlobs === 'function') {
                    evictStaleBlobs().catch(() => {});
                }
                void refreshDbUsageDisplay();
            });

            // Load saved format preference first
            if (savedFormat) {
                const radio = document.querySelector(`input[name="format"][value="${savedFormat}"]`);
                if (radio) radio.checked = true;
            }
            
            if (savedSongs && savedSongs.length > 0) {
                allSongs = savedSongs;
                initSunoUserId();
                filteredSongs = [...allSongs];

                // Restore settings from metadata
                if (savedSongsMeta) {
                    if (savedSongsMeta.folder) folderInput.value = savedSongsMeta.folder;
                    if (savedSongsMeta.format) {
                        const radio = document.querySelector(`input[name="format"][value="${savedSongsMeta.format}"]`);
                        if (radio) radio.checked = true;
                    }
                }

                // Go directly to song list
                songListContainer.style.display = "block";
                filterInput.value = "";
                await loadFilterPreferences();
                await loadSortPreference();
                applyFilter();

                scheduleVisibleSongRefresh();

                statusDiv.innerText = `${allSongs.length} cached songs. Checking for new...`;

                // Load playlists in background (non-blocking)
                void loadPlaylists();
                if (savedSelectedPlaylist) {
                    void selectPlaylist(savedSelectedPlaylist);
                }

                console.log('[Downloader] Showing cached songs, checking for new songs...');
                // The automatic check is not urgent: letting the panel paint and
                // the user's first click land before a crawl starts keeps the
                // open path free of token acquisition and per-page re-renders.
                whenIdle(() => checkForNewSongs(), 1500);
                return;
            }
        } catch (e) {
            libraryLoadFailed = true;
            console.error('[Downloader] Error loading from storage:', e);
            statusDiv.innerText = "Could not read the local library. Reload the page to try again.";
        }

        songListContainer.style.display = "block";
        void loadPlaylists();
        if (savedSelectedPlaylist) {
            void selectPlaylist(savedSelectedPlaylist);
        }

        // A failed read is not an empty library. Falling through to the
        // full-refresh prompt put a blocking confirm() in front of a page whose
        // database never opened, and started a crawl nobody asked for.
        if (libraryLoadFailed) {
            console.log('[Downloader] Local library could not be read; not auto-fetching.');
            return;
        }

        console.log('[Downloader] No cached songs found, will prompt before auto-fetch...');
        // No cached songs — ask user before starting a full fetch
        startAutoFetch();
    }

    // A star/toolbar open asks "anything new?", but a crawl is expensive and a
    // dead context or an in-flight refresh cannot be helped by starting another.
    // The cooldown only advances when a scan actually starts, so a tap during a
    // crawl is retried on the next open instead of being swallowed for a minute.
    const NEW_SONG_SCAN_MIN_INTERVAL_MS = 60 * 1000;
    let lastNewSongScanAt = 0;

    function checkForNewSongs(now = Date.now()) {
        if (!isExtensionContextValid()) return false;
        if (libraryLoadFailed) return false;
        if (!allSongs.length) return false;
        if (currentFetchMode !== 'idle') return false;
        if (lastNewSongScanAt && now - lastNewSongScanAt < NEW_SONG_SCAN_MIN_INTERVAL_MS) return false;

        lastNewSongScanAt = now;
        void startIncrementalSync({ automatic: true });
        return true;
    }

    async function saveToStorage() {
        try {
            // Save songs to IndexedDB
            await saveSongsToIDB(allSongs);
            
            // Save metadata
            const metadata = {
                folder: folderInput.value,
                format: getSelectedFormat(),
                timestamp: Date.now()
            };
            await savePreferenceToIDB('sunoSongsList', metadata);
            await savePreferenceToIDB('sunoFormat', getSelectedFormat());
            void refreshDbUsageDisplay();
        } catch (e) {
            console.error('Failed to save to storage:', e);
        }
    }

    // A streaming crawl merges once per `songs_page_update`, and every merge used
    // to persist the whole library — every song, lyrics included — to IndexedDB,
    // plus three more writes and a usage recount. That is five full-library
    // writes for a 500-song refresh, serializing megabytes while the fetch loop
    // is still running. Coalesce them into one write, flushed when the run ends
    // (songs_fetched / fetch_stopped / fetch_error every set currentFetchMode
    // back to 'idle', so all three paths flush).
    let pendingLibrarySave = false;

    function scheduleLibrarySave() {
        pendingLibrarySave = true;
    }

    function flushLibrarySave() {
        if (!pendingLibrarySave) {
            return;
        }
        pendingLibrarySave = false;
        void saveToStorage();
    }

    // The five boolean filters are tri-state: off (filter inactive), include
    // (only matching songs), exclude (matching songs removed). The explicit
    // state lives on `data-filter-state`; the native checkbox only mirrors it
    // (`checked` for include, `indeterminate` for exclude). Never read
    // `.checked` directly — a click flips it before `change` fires.
    function normalizeFilterState(value, fallback = 'off') {
        if (value === true) return 'include';
        if (value === false) return 'off';
        if (value === 'include' || value === 'exclude' || value === 'off') return value;
        return fallback;
    }

    function getFilterState(input, fallback = 'off') {
        if (!input) return fallback;
        const raw = input.dataset ? input.dataset.filterState : undefined;
        return normalizeFilterState(raw, fallback);
    }

    function setFilterState(input, state, fallback = 'off') {
        if (!input) return fallback;
        const next = normalizeFilterState(state, fallback);
        if (input.dataset) {
            input.dataset.filterState = next;
        }
        input.checked = next === 'include';
        input.indeterminate = next === 'exclude';

        const label = typeof input.closest === 'function' ? input.closest('.filter-tri-state') : null;
        if (label?.classList) {
            label.classList.toggle('filter-excluded', next === 'exclude');
        }
        if (typeof input.setAttribute === 'function') {
            const text = (label?.textContent || input.getAttribute('aria-label') || input.id || 'Filter')
                .replace(/^[^A-Za-z]+/, '')
                .trim();
            input.setAttribute('aria-label', `${text || 'Filter'}: ${next}`);
        }
        return next;
    }

    function cycleFilterState(input, fallback = 'off') {
        const current = getFilterState(input, fallback);
        const next = current === 'include' ? 'exclude' : current === 'exclude' ? 'off' : 'include';
        return setFilterState(input, next, fallback);
    }

    function matchesTriState(state, matched) {
        if (state === 'include') return !!matched;
        if (state === 'exclude') return !matched;
        return true;
    }

    async function saveFilterPreferences() {
        try {
            await savePreferenceToIDB('sunoFilterLiked', getFilterState(filterLiked));
            await savePreferenceToIDB('sunoFilterStems', getFilterState(filterStems));
            await savePreferenceToIDB('sunoFilterPublic', getFilterState(filterPublic, 'include'));
            await savePreferenceToIDB('sunoFilterOffline', getFilterState(filterOffline));
            await savePreferenceToIDB('sunoFilterModel', filterModel ? filterModel.value : '');
        } catch (e) {
            console.error('Failed to save filter preferences:', e);
        }
    }

    async function saveSortPreference() {
        try {
            await savePreferenceToIDB('sunoSortMode', sortSelect ? sortSelect.value : 'date-desc');
        } catch (e) {
            console.error('Failed to save sort preference:', e);
        }
    }

    async function loadFilterPreferences() {
        try {
            const liked = await loadPreferenceFromIDB('sunoFilterLiked');
            const stems = await loadPreferenceFromIDB('sunoFilterStems');
            const pub = await loadPreferenceFromIDB('sunoFilterPublic');
            const offline = await loadPreferenceFromIDB('sunoFilterOffline');
            const model = await loadPreferenceFromIDB('sunoFilterModel');
            
            setFilterState(filterLiked, liked !== null ? liked : 'off');
            setFilterState(filterStems, stems !== null ? stems : 'off');
            setFilterState(filterPublic, pub !== null ? pub : 'include', 'include');
            setFilterState(filterOffline, offline !== null ? offline : 'off');
            if (filterModel && typeof model === 'string') {
                filterModel.value = model;
            }
        } catch (e) {
            console.error('Failed to load filter preferences:', e);
            setFilterState(filterPublic, 'include', 'include');
            setFilterState(filterOffline, 'off');
            if (filterModel) {
                filterModel.value = '';
            }
        }
    }

    async function loadSortPreference() {
        try {
            const sortMode = await loadPreferenceFromIDB('sunoSortMode');
            if (sortMode && sortSelect) {
                sortSelect.value = sortMode;
            }
        } catch (e) {
            console.error('Failed to load sort preference:', e);
        }
    }

    function mergeSongs(newSongs) {
        const existingIds = new Set(allSongs.map(s => s.id));
        const addedSongs = newSongs.filter(s => !existingIds.has(s.id));
        const staleImageSongIds = [];
        let metadataUpdateCount = 0;

        // Refresh mutable fields from fresh API data: title, lyrics, cover, liked/public state, counts, etc.
        if (newSongs.length > 0) {
            const newSongsById = new Map(newSongs.map(s => [s.id, s]));
            allSongs = allSongs.map(s => {
                const fresh = newSongsById.get(s.id);
                if (!fresh) {
                    return s;
                }

                const mergedSong = mergeSongMetadata(s, fresh);

                if (!areSongDetailsEqual(s, mergedSong)) {
                    metadataUpdateCount += 1;
                    songItemCache.delete(s.id);

                    const previousThumbnailSource = getSongThumbnailSource(s);
                    const nextThumbnailSource = getSongThumbnailSource(mergedSong);
                    if ((previousThumbnailSource?.url || '') !== (nextThumbnailSource?.url || '') || (previousThumbnailSource?.type || '') !== (nextThumbnailSource?.type || '')) {
                        mergedSong.image_cache_bust = Date.now();
                        staleImageSongIds.push(s.id);
                    }

                    if (currentPlayingSongId === s.id) {
                        updatePlayerTabUi(mergedSong);
                        if (playerTitle) {
                            playerTitle.textContent = mergedSong.title || 'Untitled';
                        }
                    }
                }

                return mergedSong;
            });
        }

        if (addedSongs.length > 0) {
            // Add new songs at the beginning
            allSongs = [...addedSongs, ...allSongs];
        }

        if (metadataUpdateCount > 0 || addedSongs.length > 0) {
            if (!Array.isArray(playlistSongs)) {
                filteredSongs = [...allSongs];
            }
            applyFilter({
                preserveScroll: true,
                minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE),
                defer: true
            });
            // One coalesced write for the whole run instead of one per page;
            // flushed when the run ends.
            scheduleLibrarySave();
        }

        if (staleImageSongIds.length > 0) {
            void Promise.all(staleImageSongIds.map(songId => {
                forgetThumbnail(songId);
                return deleteImageBlobFromIDB(songId);
            }));
        }

        return {
            addedCount: addedSongs.length,
            metadataUpdateCount
        };
    }

    // Update-only merge for metadata refreshes: never adds unknown clips (feed/v3
    // lookups can return other artists' playlist clips) and keeps the playlist
    // collection in sync with the library collection.
    function applySongMetadataUpdates(updatedSongs) {
        if (!Array.isArray(updatedSongs) || updatedSongs.length === 0) {
            return { metadataUpdateCount: 0 };
        }

        const updatesById = new Map(updatedSongs.map(song => [song.id, song]));
        const changedIds = new Set();
        const staleImageSongIds = new Set();

        const applyToCollection = (collection) => {
            if (!Array.isArray(collection) || collection.length === 0) {
                return collection;
            }

            return collection.map(song => {
                const fresh = updatesById.get(song.id);
                if (!fresh) {
                    return song;
                }

                const mergedSong = mergeSongMetadata(song, fresh);

                if (!areSongDetailsEqual(song, mergedSong)) {
                    changedIds.add(song.id);
                    songItemCache.delete(song.id);

                    const previousThumbnailSource = getSongThumbnailSource(song);
                    const nextThumbnailSource = getSongThumbnailSource(mergedSong);
                    if ((previousThumbnailSource?.url || '') !== (nextThumbnailSource?.url || '') || (previousThumbnailSource?.type || '') !== (nextThumbnailSource?.type || '')) {
                        mergedSong.image_cache_bust = Date.now();
                        staleImageSongIds.add(song.id);
                    }

                    if (currentPlayingSongId === song.id) {
                        updatePlayerTabUi(mergedSong);
                        if (playerTitle) {
                            playerTitle.textContent = mergedSong.title || 'Untitled';
                        }
                    }
                }

                return mergedSong;
            });
        };

        allSongs = applyToCollection(allSongs);
        if (Array.isArray(playlistSongs)) {
            playlistSongs = applyToCollection(playlistSongs);
        }

        if (changedIds.size > 0) {
            if (!Array.isArray(playlistSongs)) {
                filteredSongs = [...allSongs];
            }
            applyFilter({
                preserveScroll: true,
                minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE),
                defer: true
            });
            scheduleLibrarySave();
        }

        if (staleImageSongIds.size > 0) {
            void Promise.all(Array.from(staleImageSongIds).map(songId => {
                forgetThumbnail(songId);
                return deleteImageBlobFromIDB(songId);
            }));
        }

        return { metadataUpdateCount: changedIds.size };
    }

    function shouldRefreshMetadataForSong(song) {
        if (!song || !song.id) return false;

        const lastRefreshed = metadataRefreshTimestamps.get(song.id);
        if (!lastRefreshed) return true;
        if (Date.now() - lastRefreshed > METADATA_REFRESH_INTERVAL_MS) return true;

        // If any primary fields are missing, refresh immediately.
        if (!song.title || !song.audio_url || song.upvote_count === undefined || song.is_public === undefined) {
            return true;
        }

        // V6-era metadata may be missing on records cached before it existed.
        if (!song.model_name || !song.major_model_version || song.play_count === undefined || song.play_count === null) {
            return true;
        }

        // Model-chip flags added with the V6.1/Studio/Speech filters.
        if (song.is_speech === undefined || song.is_studio_export === undefined) {
            return true;
        }

        return false;
    }

    async function refreshVisibleSongsMetadata(songIds, options = {}) {
        const { forceRefresh = false } = options;
        if (!Array.isArray(songIds) || songIds.length === 0) return;
        if (Date.now() < metadataRefreshBlockedUntil) return;

        const normalizedIds = songIds
            .filter(id => typeof id === 'string' && id.trim())
            .map(id => id.trim());

        normalizedIds.forEach(id => pendingMetadataRefreshIds.add(id));

        if (metadataRefreshInFlight) {
            return;
        }

        while (pendingMetadataRefreshIds.size > 0) {
            const idsToCheck = Array.from(pendingMetadataRefreshIds);
            pendingMetadataRefreshIds.clear();

            const songLookup = getSongLookupMap();
            const idsToRefresh = idsToCheck
                .map(id => songLookup.get(id))
                .filter(Boolean)
                .filter(song => forceRefresh || shouldRefreshMetadataForSong(song))
                .map(song => song.id);

            if (idsToRefresh.length === 0) {
                continue;
            }

            metadataRefreshInFlight = true;
            try {
                const response = await sendMessageWithRetry({ action: 'fetch_songs_by_ids', songIds: idsToRefresh, skipLibraryFallback: true });
                if (!response?.ok) {
                    if (response?.status === 429) {
                        metadataRefreshBlockedUntil = Date.now() + METADATA_REFRESH_ERROR_BACKOFF_MS;
                    }
                    continue;
                }

                if (!response?.data?.clips || !Array.isArray(response.data.clips)) {
                    continue;
                }

                const refreshedAt = Date.now();
                idsToRefresh.forEach(id => metadataRefreshTimestamps.set(id, refreshedAt));

                const updatedSongs = response.data.clips
                    .map(normalizeSongClip)
                    .filter(song => song.id);

                if (updatedSongs.length > 0) {
                    applySongMetadataUpdates(updatedSongs);
                }
            } catch (e) {
                console.debug('[Downloader] metadata refresh by visible items failed:', e);
            } finally {
                metadataRefreshInFlight = false;
            }
        }

        // Visible-row metadata refreshes persist through the shared coalesced
        // writer. During a crawl the run-end flush owns the write instead.
        if (currentFetchMode === 'idle') {
            flushLibrarySave();
        }
    }

    async function clearStorage() {
        try {
            await deletePreferenceFromIDB('sunoSongsList');
            await clearPlaylistCache();
        } catch (e) {}
    }

    // Single place that writes audio (+ thumbnail) into the local DB. Shared by the
    // manual "Save to DB" bulk loop and by autoCachePlayedSong so the two paths can
    // never drift apart.
    //
    // `autoCached` marks the record so evictStaleBlobs leaves it alone (a track the
    // user listened to is the one thing the cache exists to keep); it never changes
    // the bytes, only the record's lifecycle.
    async function cacheSongInDb(song, { autoCached = false } = {}) {
        const desiredFormat = getSelectedFormat();
        let blob;
        if (song.audio_encrypted || isSunoDecoyUrl(song.audio_url)) {
            // The resolver persists the blob itself, so the flag has to travel with it.
            blob = await resolveEncryptedAudioBlob(song, { autoCached });
        } else {
            const audioUrl = getPlayableAudioUrl(song, desiredFormat) || song.audio_url;
            const response = await fetch(audioUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            blob = await response.blob();
            await saveAudioBlobToIDB(song.id, blob, { autoCached });
        }

        // Cache the same thumbnail the row loader uses. One URL helper for both
        // paths, so "Save to DB" and scroll-time caching can never store two
        // different resolutions of the same cover.
        const thumbSource = getSongThumbnailSource(song);
        if (thumbSource?.type === 'image' && thumbSource.url) {
            try {
                const imgResponse = await fetch(thumbSource.url, { credentials: 'omit' });
                if (imgResponse.ok) {
                    const imgBlob = await imgResponse.blob();
                    if (imgBlob?.size) {
                        await saveImageBlobToIDB(song.id, imgBlob, { url: thumbSource.url });
                        thumbnailMeta.set(song.id, {
                            url: thumbSource.url,
                            size: imgBlob.size,
                            timestamp: Date.now()
                        });
                        const objectUrl = getThumbnailObjectUrl(song.id, thumbSource.url, imgBlob);
                        setThumbnailImageSrc(song.id, thumbSource.url, objectUrl);
                        delete song.image_cache_bust;
                    }
                }
            } catch (imgErr) {
                // thumbnail failure is non-fatal
            }
        }

        cachedSongIds.add(song.id);
        songItemCache.delete(song.id); // force re-creation so cached thumbnail is shown
        void refreshDbUsageDisplay();
    }

    async function cacheAllSongs() {
        const activeSongs = getActiveSongs();
        if (activeSongs.length === 0) {
            statusDiv.innerText = "No songs to cache. Fetch your song list first.";
            return;
        }

        const selectedIds = getSelectedSongIds();
        if (selectedIds.length === 0) {
            statusDiv.innerText = "No songs selected!";
            return;
        }

        const selectedSongs = activeSongs.filter(s => selectedIds.includes(s.id));
        const songsToCache = selectedSongs.filter(s => s.audio_url && !cachedSongIds.has(s.id));
        if (songsToCache.length === 0) {
            statusDiv.innerText = `All ${selectedSongs.length} selected song(s) are already in the browser database.`;
            return;
        }

        stopCachingRequested = false;
        setCachingUiState(true);

        let cached = 0;
        let failed = 0;
        const total = songsToCache.length;

        for (const song of songsToCache) {
            if (stopCachingRequested) {
                statusDiv.innerText = `⏹️ Save to DB stopped. ${cached} song(s) saved.`;
                break;
            }

            statusDiv.innerText = `💾 Saving to DB ${cached + failed + 1}/${total}: ${song.title || 'Untitled'}...`;

            try {
                await cacheSongInDb(song);
                cached++;
            } catch (e) {
                failed++;
                console.error(`[Downloader] Failed to cache "${song.title}":`, e);
            }
        }

        setCachingUiState(false);

        if (!stopCachingRequested) {
            const totalCached = cachedSongIds.size;
            statusDiv.innerText = `✅ Save to DB complete! ${cached} new, ${totalCached} total in browser database. ${failed > 0 ? `${failed} failed.` : ''}`.trim();
        }

        renderSongList({
            preserveScroll: true,
            minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE)
        });
        void refreshDbUsageDisplay();
    }

    async function deleteSelectedCachedSongs() {
        const selectedIds = getSelectedSongIds();
        if (selectedIds.length === 0) {
            statusDiv.innerText = "No songs selected!";
            return;
        }

        const cachedSelectedIds = selectedIds.filter(id => cachedSongIds.has(id));
        if (cachedSelectedIds.length === 0) {
            statusDiv.innerText = "None of the selected songs are stored in the browser database.";
            return;
        }

        const proceed = confirm(`Delete ${cachedSelectedIds.length} selected song(s) from the browser database?`);
        if (!proceed) {
            statusDiv.innerText = "Database delete cancelled.";
            return;
        }

        if (deleteCachedBtn) {
            deleteCachedBtn.disabled = true;
        }

        let deleted = 0;
        let failed = 0;

        try {
            for (const songId of cachedSelectedIds) {
                try {
                    await deleteAudioBlobFromIDB(songId);
                    await deleteImageBlobFromIDB(songId);
                    forgetThumbnail(songId);
                    cachedSongIds.delete(songId);
                    songItemCache.delete(songId); // force re-creation without cached state
                    deleted++;
                    void refreshDbUsageDisplay();
                } catch (e) {
                    failed++;
                }
            }

            const message = `🗑 Removed ${deleted} song(s) from the browser database.${failed > 0 ? ` ${failed} failed.` : ''}`;
            statusDiv.innerText = message;
            renderSongList({
                preserveScroll: true,
                minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE)
            });
        } finally {
            if (deleteCachedBtn) {
                deleteCachedBtn.disabled = false;
            }
        }
    }

    // Filter input
    filterInput.addEventListener("input", () => {
        if (filterInputDebounceTimer) {
            clearTimeout(filterInputDebounceTimer);
        }
        filterInputDebounceTimer = setTimeout(() => {
            filterInputDebounceTimer = null;
            applyFilter();
        }, 140);
    });

    // Filter checkboxes — cycle off → include → exclude on each click. The
    // native toggle is ignored: the explicit state lives in data-filter-state.
    function setupTriStateFilter(input, { persist = false, fallback = 'off' } = {}) {
        if (!input) return;
        input.addEventListener("change", () => {
            cycleFilterState(input, fallback);
            applyFilter();
            if (persist) {
                void saveFilterPreferences();
            }
        });
    }

    setupTriStateFilter(filterLiked, { persist: true });
    setupTriStateFilter(filterStems, { persist: true });
    setupTriStateFilter(filterPublic, { persist: true, fallback: 'include' });
    setupTriStateFilter(filterOffline, { persist: true });
    // Unplayed is deliberately not persisted: it starts off on every page load.
    setupTriStateFilter(filterUnplayed);

    if (filterModel) {
        filterModel.addEventListener("change", () => {
            applyFilter();
            saveFilterPreferences();
        });
    }

    if (sortSelect) {
        sortSelect.addEventListener("change", () => {
            applyFilter();
            saveSortPreference();
        });
    }

    if (syncNewBtn) {
        syncNewBtn.addEventListener("click", () => {
            if (currentFetchMode !== 'idle') {
                stopCurrentFetch();
            } else {
                startIncrementalSync({ automatic: false, refreshMetadata: true });
            }
        });
    }

    // ========================================================================
    // Playlist loading and selection
    // ========================================================================

    async function loadPlaylists() {
        if (!playlistFilter) return;
        try {
            const currentValue = playlistFilter.value;
            const savedSelection = await loadPreferenceFromIDB(SELECTED_PLAYLIST_KEY);
            const preferredValue = currentValue || savedSelection || '';

            const persistedPlaylists = await loadPreferenceFromIDB(PLAYLISTS_KEY);
            if (Array.isArray(persistedPlaylists) && persistedPlaylists.length > 0) {
                renderPlaylistOptions(persistedPlaylists, preferredValue);
            }

            // Fetch all pages (1-based pagination)
            const allPlaylists = [];
            let page = 1;
            while (true) {
                let response;
                try {
                    response = await sendMessageWithRetry({ action: 'fetch_user_playlists', page });
                } catch (e) {
                    const reason = e?.message || String(e);
                    statusDiv.innerText = Array.isArray(persistedPlaylists) && persistedPlaylists.length > 0
                        ? `Loaded cached playlists. Refresh failed: ${reason}`
                        : `Playlist load failed: ${reason}`;
                    return;
                }
                if (!response?.ok || !response.data) {
                    const reason = response?.error || `HTTP ${response?.status || 'unknown'}`;
                    statusDiv.innerText = Array.isArray(persistedPlaylists) && persistedPlaylists.length > 0
                        ? `Loaded cached playlists. Refresh failed: ${reason}`
                        : `Playlist load failed: ${reason}`;
                    return;
                }
                const data = response.data;
                const batch = extractPlaylistItems(data);
                if (!Array.isArray(batch) || batch.length === 0) break;
                allPlaylists.push(...batch);
                // Stop if we have fetched all
                const total = extractPlaylistTotal(data, allPlaylists.length);
                if (allPlaylists.length >= total) break;
                page++;
            }

            if (allPlaylists.length === 0) {
                statusDiv.innerText = Array.isArray(persistedPlaylists) && persistedPlaylists.length > 0
                    ? `Loaded ${persistedPlaylists.length} cached playlist(s).`
                    : 'No playlists returned by Suno.';
                return;
            }

            // Sort alphabetically by name
            // Playlists from /api/playlist/me are the current user's own playlists.
            // The API may not return is_owned_by_current_user or may return it as false,
            // so default it to true for playlists from this endpoint.
            const normalizedPlaylists = allPlaylists.map(pl => {
                const normalized = normalizePlaylistMetadata(pl);
                if (normalized.is_owned_by_current_user !== false && normalized.is_owned !== false) {
                    normalized.is_owned_by_current_user = true;
                    normalized.is_owned = true;
                }
                return normalized;
            });
            const persistedExternalPlaylists = Array.isArray(persistedPlaylists)
                ? persistedPlaylists.filter(isPlaylistOtherArtist)
                : [];
            const mergedPlaylists = mergePlaylistsById(normalizedPlaylists, persistedExternalPlaylists);
            renderPlaylistOptions(mergedPlaylists, preferredValue);
            await savePreferenceToIDB(PLAYLISTS_KEY, mergedPlaylists);

            const externalCount = mergedPlaylists.filter(isPlaylistOtherArtist).length;
            statusDiv.innerText = externalCount > 0
                ? `Loaded ${normalizedPlaylists.length} own playlist(s) and kept ${externalCount} other artist playlist(s).`
                : `Loaded ${normalizedPlaylists.length} playlist(s).`;
        } catch (e) {
            statusDiv.innerText = `Playlist load failed: ${e?.message || String(e)}`;
            console.debug('[Downloader] Failed to load playlists:', e);
        }
    }

    async function selectPlaylist(playlistId) {
        const selectedPlaylistId = normalizePlaylistId(playlistId);

        // Show/hide delete button for external playlists
        if (deletePlaylistBtn) {
            const currentPl = getCachedPlaylistById(selectedPlaylistId);
            deletePlaylistBtn.style.display = (currentPl && isPlaylistOtherArtist(currentPl)) ? 'block' : 'none';
        }

        const wasPlaylistMode = Array.isArray(playlistSongs);
        playlistSongs = null;
        await savePreferenceToIDB(SELECTED_PLAYLIST_KEY, selectedPlaylistId || '');

        if (selectedPlaylistId) {
            statusDiv.innerText = 'Loading playlist songs...';
            playlistSongs = [];
            const cachedSongs = await loadPreferenceFromIDB(getPlaylistSongsCacheKey(selectedPlaylistId));
            if (Array.isArray(cachedSongs) && cachedSongs.length > 0) {
                playlistSongs = cachedSongs;
                applyFilter();
                statusDiv.innerText = `Loaded ${cachedSongs.length} cached playlist song(s). Refreshing...`;
            } else {
                // No cached songs: render empty playlist immediately while we fetch.
                applyFilter();
            }

            const playlistClipMap = new Map();
            const discoveredSongIds = new Set();
            let page = 1;
            let lastDiagnostics = null;
            while (true) {
                try {
                    let response;
                    try {
                        response = await sendMessageWithRetry({
                            action: 'fetch_playlist_songs',
                            playlistId: selectedPlaylistId,
                            page
                        });
                    } catch (e) {
                        console.debug('[Downloader] Failed to fetch playlist songs page', page, e);
                        const reason = e?.message || String(e);
                        statusDiv.innerText = `Playlist load failed: ${reason}`;
                        break;
                    }
                    console.debug('[Downloader] Playlist API response:', { playlistId: selectedPlaylistId, page, response });
                    if (response?.diagnostics) lastDiagnostics = response.diagnostics;
                    if (!response?.ok || !response.data) {
                        const errorMsg = response?.error || response?.status || 'unknown error';
                        const diagSummary = lastDiagnostics
                            ? lastDiagnostics.map(d => `${d.source}:${d.status}(${d.clipCount})`).join(', ')
                            : '';
                        console.debug('[Downloader] Playlist load failed:', errorMsg, diagSummary);
                        statusDiv.innerText = `Playlist load failed: ${errorMsg}` + (diagSummary ? ` [${diagSummary}]` : '');
                        break;
                    }
                    const data = response.data;
                    let clips = extractPlaylistClipItems(data);
                    clips = clips.map(item => {
                        if (typeof item === 'string' && item.trim()) {
                            return { song_id: item.trim() };
                        }
                        if (typeof item === 'number') {
                            return { song_id: String(item) };
                        }
                        return item;
                    });
                    console.debug('[Downloader] Extracted clips:', { clipsCount: clips.length, sample: clips[0], dataKeys: data ? Object.keys(data) : null });
                    for (const c of clips) {
                        const rawSongId = extractSongIdFromClipItem(c);
                        if (rawSongId) {
                            discoveredSongIds.add(rawSongId);
                        }
                        const song = normalizeSongClip(c);
                        if (song.id) {
                            playlistClipMap.set(song.id, song);
                        }
                    }
                    const total = extractPlaylistTotal(data, playlistClipMap.size);
                    if (!clips.length || playlistClipMap.size >= total) break;
                    page++;
                } catch (e) {
                    console.debug('[Downloader] Failed to fetch playlist songs page', page, e);
                    break;
                }
            }

            const missingSongIds = Array.from(discoveredSongIds).filter(songId => {
                const existingSong = playlistClipMap.get(songId);
                return !existingSong || !existingSong.audio_url;
            });

            if (missingSongIds.length > 0) {
                const hydratedSongs = await hydratePlaylistSongsById(missingSongIds);
                hydratedSongs.forEach(song => {
                    const existingSong = playlistClipMap.get(song.id);
                    playlistClipMap.set(song.id, existingSong ? mergeSongMetadata(existingSong, song) : song);
                });
            }

            const fetchedPlaylistSongs = Array.from(playlistClipMap.values());
            if (fetchedPlaylistSongs.length > 0) {
                playlistSongs = fetchedPlaylistSongs;
                await savePreferenceToIDB(getPlaylistSongsCacheKey(selectedPlaylistId), playlistSongs);
                statusDiv.innerText = `Playlist: loaded ${playlistSongs.length} song(s).`;
            } else if (Array.isArray(cachedSongs) && cachedSongs.length > 0) {
                statusDiv.innerText = `Playlist API returned no songs; showing ${cachedSongs.length} cached song(s).`;
            } else {
                playlistSongs = [];
                const diagSummary = lastDiagnostics
                    ? lastDiagnostics.map(d => `${d.source}:${d.status}(${d.clipCount})`).join(', ')
                    : '';
                statusDiv.innerText = 'Playlist returned no songs.' + (diagSummary ? ` [${diagSummary}]` : '');
            }

            applyFilter();
        } else {
            statusDiv.innerText = 'Showing all songs.';
        }

        const nowPlaylistMode = Array.isArray(playlistSongs);
        if (wasPlaylistMode !== nowPlaylistMode) {
            songItemCache.clear();
        }

        applyFilter();
    }

    if (playlistFilter) {
        playlistFilter.addEventListener('change', () => {
            void selectPlaylist(playlistFilter.value);
        });
    }

    // ========================================================================
    // Playlist search dialog
    // ========================================================================

    const playlistDialog = document.getElementById('bettersuno-playlist-dialog');
    const addPlaylistBtn = document.getElementById('addPlaylistBtn');
    const playlistDialogCloseBtn = document.getElementById('playlistDialogCloseBtn');
    const playlistDialogTitle = playlistDialog?.querySelector('.playlist-dialog-title') || null;
    const playlistSearchControls = document.getElementById('playlistSearchControls');
    const playlistSearchInput = document.getElementById('playlistSearchInput');
    const playlistSearchBtn = document.getElementById('playlistSearchBtn');
    const playlistSearchResults = document.getElementById('playlistSearchResults');
    let playlistDialogMode = 'search';
    let resolvePlaylistPicker = null;

    function resetPlaylistDialogMode() {
        playlistDialogMode = 'search';
        if (playlistDialogTitle) {
            playlistDialogTitle.textContent = 'Add Playlist';
        }
        if (playlistSearchControls) {
            playlistSearchControls.style.display = 'flex';
        }
    }

    function closePlaylistDialogWithSelection(selection) {
        if (typeof resolvePlaylistPicker === 'function') {
            resolvePlaylistPicker(selection || null);
            resolvePlaylistPicker = null;
        }
        if (playlistDialog) {
            playlistDialog.close();
            playlistDialog.removeAttribute('open');
        }
        resetPlaylistDialogMode();
    }

    if (addPlaylistBtn && playlistDialog) {
        addPlaylistBtn.addEventListener('click', () => {
            resetPlaylistDialogMode();
            if (playlistSearchInput) playlistSearchInput.value = '';
            if (playlistSearchResults) playlistSearchResults.innerHTML = '';
            playlistDialog.showModal();
            if (playlistSearchInput) playlistSearchInput.focus();
        });
    }
    if (playlistDialogCloseBtn && playlistDialog) {
        playlistDialogCloseBtn.addEventListener('click', () => {
            if (playlistDialogMode === 'picker') {
                closePlaylistDialogWithSelection(null);
                return;
            }
            playlistDialog.close();
            resetPlaylistDialogMode();
        });
    }
    if (playlistDialog) {
        playlistDialog.addEventListener('click', (e) => {
            // Close when clicking the backdrop (outside the dialog box)
            if (e.target === playlistDialog) {
                if (playlistDialogMode === 'picker') {
                    closePlaylistDialogWithSelection(null);
                    return;
                }
                playlistDialog.close();
                resetPlaylistDialogMode();
            }
        });
        playlistDialog.addEventListener('close', () => {
            if (playlistDialogMode === 'picker' && typeof resolvePlaylistPicker === 'function') {
                resolvePlaylistPicker(null);
                resolvePlaylistPicker = null;
            }
            resetPlaylistDialogMode();
        });
    }

    function renderPlaylistSearchResults(playlists, options = {}) {
        const {
            emptyText = 'No playlists found.',
            onSelect = null
        } = options;
        if (!playlistSearchResults) return;
        playlistSearchResults.innerHTML = '';
        if (!playlists || playlists.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'playlist-search-empty';
            empty.textContent = emptyText;
            playlistSearchResults.appendChild(empty);
            return;
        }
        playlists.forEach(pl => {
            const norm = normalizePlaylistMetadata(pl);
            const item = document.createElement('div');
            item.className = 'playlist-search-item';
            item.title = `Load playlist: ${norm.name}`;

            if (norm.image_url) {
                const img = document.createElement('img');
                img.src = norm.image_url;
                img.className = 'playlist-search-thumb';
                img.alt = '';
                item.appendChild(img);
            }

            const info = document.createElement('div');
            info.className = 'playlist-search-info';

            const nameEl = document.createElement('span');
            nameEl.className = 'playlist-search-name';
            nameEl.textContent = norm.name;
            info.appendChild(nameEl);

            if (norm.song_count != null) {
                const countEl = document.createElement('span');
                countEl.className = 'playlist-search-count';
                countEl.textContent = `${norm.song_count} songs`;
                info.appendChild(countEl);
            }

            if (norm.owner_display_name) {
                const ownerEl = document.createElement('span');
                ownerEl.className = 'playlist-search-owner';
                ownerEl.textContent = `by ${norm.owner_display_name}`;
                info.appendChild(ownerEl);
            }

            item.appendChild(info);
            item.addEventListener('click', async () => {
                if (typeof onSelect === 'function') {
                    onSelect(norm);
                    return;
                }

                console.log('[PlaylistSearch] Item clicked, closing dialog for ID:', norm.id);
                
                // Save the selected playlist to the dropdown/cache only now
                await savePlaylistToDropdown(pl, norm.id);

                if (playlistDialog) {
                    playlistDialog.close();
                    playlistDialog.removeAttribute('open');
                }
                if (playlistSearchInput) playlistSearchInput.value = '';
                if (playlistSearchResults) playlistSearchResults.innerHTML = '';
                void selectPlaylist(norm.id);
            });
            playlistSearchResults.appendChild(item);
        });
    }

    async function pickOwnPlaylistFromDialog(defaultPlaylistId = '') {
        const ownPlaylists = getOwnPlaylistsFromCache();
        if (!ownPlaylists.length) {
            statusDiv.innerText = 'No own playlists available. Refresh playlists first.';
            return null;
        }

        playlistDialogMode = 'picker';
        if (playlistDialogTitle) {
            playlistDialogTitle.textContent = 'Select Own Playlist';
        }
        if (playlistSearchControls) {
            playlistSearchControls.style.display = 'none';
        }

        const orderedPlaylists = [...ownPlaylists].sort((a, b) => {
            if (a.id === defaultPlaylistId) return -1;
            if (b.id === defaultPlaylistId) return 1;
            return (a.name || '').localeCompare(b.name || '');
        });

        renderPlaylistSearchResults(orderedPlaylists, {
            emptyText: 'No own playlists available.',
            onSelect: (playlist) => closePlaylistDialogWithSelection(playlist)
        });

        if (playlistDialog && !playlistDialog.open) {
            playlistDialog.showModal();
        }

        return await new Promise((resolve) => {
            resolvePlaylistPicker = resolve;
        });
    }

    async function runPlaylistSearch() {
        if (!playlistSearchInput) return;
        const input = playlistSearchInput.value.trim();
        if (!input) {
            if (playlistSearchResults) playlistSearchResults.innerHTML = '';
            return;
        }

        // 1. If it's a URL or UUID, perform a direct "Load by ID" fetch
        const playlistId = normalizePlaylistId(input);
        const isUuid = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(playlistId);

        if (playlistSearchBtn) {
            playlistSearchBtn.disabled = true;
            playlistSearchBtn.textContent = '…';
        }

        try {
            if (isUuid) {
                // Direct fetch for ID-based input
                const response = await sendMessageWithRetry({ action: 'fetch_playlist_info', playlistId });
                if (response?.ok && response.playlist) {
                    renderPlaylistSearchResults([response.playlist]);
                } else {
                    renderPlaylistSearchResults([]);
                }
            } else {
                // General text search
                const response = await sendMessageWithRetry({ action: 'search_playlists', query: input });
                if (response?.ok && Array.isArray(response.playlists)) {
                    renderPlaylistSearchResults(response.playlists);
                } else {
                    renderPlaylistSearchResults([]);
                }
            }
        } catch (e) {
            statusDiv.innerText = `Playlist search error: ${e?.message || String(e)}`;
            if (playlistSearchResults) playlistSearchResults.innerHTML = '';
        } finally {
            if (playlistSearchBtn) {
                playlistSearchBtn.disabled = false;
                playlistSearchBtn.textContent = 'Load';
            }
        }
    }

    if (playlistSearchBtn) {
        playlistSearchBtn.addEventListener('click', () => void runPlaylistSearch());
    }
    if (playlistSearchInput) {
        playlistSearchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') void runPlaylistSearch();
            if (e.key === 'Escape') {
                if (playlistDialog) playlistDialog.close();
            }
        });
    }

    if (deletePlaylistBtn) {
        deletePlaylistBtn.addEventListener('click', async () => {
            const playlistId = playlistFilter?.value;
            if (!playlistId) return;

            if (!Array.isArray(cachedPlaylists)) return;

            const pl = cachedPlaylists.find(p => p.id === playlistId);
            if (!pl || !isPlaylistOtherArtist(pl)) {
                alert("Only playlists from other artists can be deleted from the local database.");
                return;
            }

            if (!confirm(`Remove "${pl.name}" from your local BetterSuno database?\n\n(This won't affect Suno.com)`)) {
                return;
            }

            // Remove from main list
            const updated = cachedPlaylists.filter(p => p.id !== playlistId);
            setCachedPlaylists(updated);
            await savePreferenceToIDB(PLAYLISTS_KEY, updated);

            // Remove song cache for this playlist
            await deletePreferenceFromIDB(getPlaylistSongsCacheKey(playlistId));

            // Reset UI
            if (playlistFilter) playlistFilter.value = '';
            deletePlaylistBtn.style.display = 'none';
            void loadPlaylists(); // Refresh dropdown
            void selectPlaylist(''); // Show all songs
            
            statusDiv.innerText = `Removed playlist "${pl.name}" from local storage.`;
        });
    }

    function getSelectedSongsForPlaylistMutation() {
        const selectedIds = getSelectedSongIds();
        if (selectedIds.length === 0) {
            statusDiv.innerText = 'No songs selected!';
            return [];
        }
        return getActiveSongs().filter(song => selectedIds.includes(song.id));
    }

    async function addSelectedSongsToPlaylist() {
        const selectedSongs = getSelectedSongsAcrossLibrary();
        if (!selectedSongs.length) {
            statusDiv.innerText = 'No songs selected!';
            return;
        }

        const songIds = selectedSongs.map(song => song.id).filter(Boolean);
        if (!songIds.length) {
            statusDiv.innerText = 'Selected songs are missing valid IDs.';
            return;
        }

        // If no playlist is selected in the dropdown, open the picker dialog
        let selectedPlaylist = getSelectedPlaylistMetadata();
        if (!selectedPlaylist?.id) {
            selectedPlaylist = await pickOwnPlaylistFromDialog();
            if (!selectedPlaylist?.id) {
                return; // User cancelled the picker
            }
        }

        if (!canModifyPlaylist(selectedPlaylist)) {
            statusDiv.innerText = 'Songs can only be added to your own playlists.';
            return;
        }

        if (addToPlaylistBtn) addToPlaylistBtn.disabled = true;
        try {
            const response = await sendMessageWithRetry({
                action: 'playlist_add_songs',
                playlistId: selectedPlaylist.id,
                songIds
            });

            if (!response?.ok) {
                statusDiv.innerText = response?.error || 'Failed to add songs to playlist.';
                return;
            }

            const added = Number(response.addedCount || 0);
            const skipped = Number(response.skippedCount || 0);
            statusDiv.innerText = `Added ${added} song(s) to "${selectedPlaylist.name}"${skipped > 0 ? ` (${skipped} already there).` : '.'}`;

            // Refresh the target playlist count and cached songs if currently open.
            const targetInCache = getCachedPlaylistById(selectedPlaylist.id);
            if (targetInCache) {
                targetInCache.song_count = Math.max(0, Number(targetInCache.song_count || 0) + added);
                renderPlaylistOptions(cachedPlaylists, playlistFilter?.value || '');
                await savePreferenceToIDB(PLAYLISTS_KEY, cachedPlaylists);
            }

            if (playlistFilter?.value === selectedPlaylist.id) {
                await selectPlaylist(selectedPlaylist.id);
            }
        } catch (e) {
            statusDiv.innerText = `Add to playlist failed: ${e?.message || String(e)}`;
        } finally {
            if (addToPlaylistBtn) addToPlaylistBtn.disabled = false;
            updateSelectedCount();
        }
    }

    async function removeSelectedSongsFromPlaylist() {
        const selectedSongs = getSelectedSongsForPlaylistMutation();
        if (!selectedSongs.length) return;

        const selectedPlaylist = getSelectedPlaylistMetadata();
        if (!selectedPlaylist?.id) {
            statusDiv.innerText = 'Select a playlist first, then remove selected songs.';
            return;
        }
        if (!canModifyPlaylist(selectedPlaylist)) {
            statusDiv.innerText = 'Songs can only be removed from your own playlists.';
            return;
        }

        if (!Array.isArray(playlistSongs)) {
            statusDiv.innerText = 'Playlist not fully loaded yet.';
            return;
        }

        const selectedSongIds = new Set(selectedSongs.map(song => song.id).filter(Boolean));
        if (!selectedSongIds.size) {
            statusDiv.innerText = 'Selected songs are missing valid IDs.';
            return;
        }

        const indices = playlistSongs
            .map((song, index) => selectedSongIds.has(song.id) ? index : -1)
            .filter(index => index >= 0);
        if (!indices.length) {
            statusDiv.innerText = 'Selected songs are not in the current playlist.';
            return;
        }

        const REMOVE_CONFIRM_THRESHOLD = 5;
        if (indices.length >= REMOVE_CONFIRM_THRESHOLD) {
            const confirmed = confirm(
                `Remove ${indices.length} song(s) from "${selectedPlaylist.name}"?\n` +
                `This cannot be undone.`
            );
            if (!confirmed) {
                statusDiv.innerText = 'Removal cancelled.';
                return;
            }
        }

        if (removeFromPlaylistBtn) removeFromPlaylistBtn.disabled = true;
        try {
            const response = await sendMessageWithRetry({
                action: 'playlist_remove_songs',
                playlistId: selectedPlaylist.id,
                indices
            });

            if (!response?.ok) {
                statusDiv.innerText = response?.error || 'Failed to remove songs from playlist.';
                return;
            }

            const removed = Number(response.removedCount || 0);
            const skipped = Number(response.skippedCount || 0);
            statusDiv.innerText = `Removed ${removed} song(s) from "${selectedPlaylist.name}"${skipped > 0 ? ` (${skipped} not in playlist).` : '.'}`;

            if (Array.isArray(playlistSongs)) {
                const removeSet = new Set(selectedSongIds);
                playlistSongs = playlistSongs.filter(song => !removeSet.has(song.id));
                selectedSongIds.forEach(songId => {
                    if (removeSet.has(songId)) {
                        selectedSongIds.delete(songId);
                    }
                });
                await savePreferenceToIDB(getPlaylistSongsCacheKey(selectedPlaylist.id), playlistSongs);
                applyFilter({ preserveScroll: true, minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE) });
            }

            const selectedInCache = getCachedPlaylistById(selectedPlaylist.id);
            if (selectedInCache && Number.isFinite(Number(selectedInCache.song_count))) {
                selectedInCache.song_count = Math.max(0, Number(selectedInCache.song_count || 0) - removed);
                renderPlaylistOptions(cachedPlaylists, selectedPlaylist.id);
                await savePreferenceToIDB(PLAYLISTS_KEY, cachedPlaylists);
            }
        } catch (e) {
            statusDiv.innerText = `Remove from playlist failed: ${e?.message || String(e)}`;
        } finally {
            if (removeFromPlaylistBtn) removeFromPlaylistBtn.disabled = false;
            updateSelectedCount();
        }
    }

    async function reorderSelectedPlaylist(fromIndex, toIndex, movedSongId) {
        const selectedPlaylist = getSelectedPlaylistMetadata();
        if (!canModifyPlaylist(selectedPlaylist)) {
            statusDiv.innerText = 'Only your own selected playlist can be reordered.';
            return false;
        }

        try {
            const response = await sendMessageWithRetry({
                action: 'playlist_reorder_songs',
                playlistId: selectedPlaylist.id,
                fromIndex,
                toIndex
            });

            if (!response?.ok) {
                statusDiv.innerText = response?.error || 'Failed to reorder playlist.';
                return false;
            }

            const song = playlistSongs?.find(item => item.id === movedSongId) || null;
            statusDiv.innerText = `Reordered playlist${song ? `: ${getSongDisplayTitle(song)}` : ''}.`;
            return true;
        } catch (e) {
            statusDiv.innerText = `Playlist reorder failed: ${e?.message || String(e)}`;
            return false;
        }
    }

    async function moveSongWithinPlaylist(songId, direction) {
        if (!Array.isArray(playlistSongs) || playlistSongs.length < 2) {
            return;
        }

        const currentIndex = playlistSongs.findIndex(song => song.id === songId);
        if (currentIndex < 0) {
            return;
        }

        const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex < 0 || targetIndex >= playlistSongs.length) {
            return;
        }

        await reorderSongAtIndex(currentIndex, targetIndex, songId);
    }

    async function reorderSongAtIndex(fromIndex, toIndex, songId) {
        if (!Array.isArray(playlistSongs) || fromIndex === toIndex) {
            return;
        }

        const nextSongs = [...playlistSongs];
        const [movedSong] = nextSongs.splice(fromIndex, 1);
        nextSongs.splice(toIndex, 0, movedSong);

        const previousSongs = playlistSongs;
        playlistSongs = nextSongs;
        songItemCache.clear();
        applyFilter({ preserveScroll: true, minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE) });
        await savePreferenceToIDB(getPlaylistSongsCacheKey(getSelectedPlaylistMetadata().id), playlistSongs);

        const didPersist = await reorderSelectedPlaylist(fromIndex, toIndex, songId);
        if (!didPersist) {
            playlistSongs = previousSongs;
            songItemCache.clear();
            await savePreferenceToIDB(getPlaylistSongsCacheKey(getSelectedPlaylistMetadata().id), playlistSongs);
            applyFilter({ preserveScroll: true, minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE) });
        }
    }

    function showReorderModal(songId, currentIndex) {
        const playlistLength = Array.isArray(playlistSongs) ? playlistSongs.length : 0;
        if (playlistLength < 2) return;

        // Create modal overlay
        const modal = document.createElement('div');
        modal.className = 'reorder-modal';
        modal.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.7);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
            padding: 20px;
        `;

        const content = document.createElement('div');
        content.style.cssText = `
            background: #18181b;
            border: 1px solid #3f3f46;
            border-radius: 8px;
            padding: 20px;
            max-width: 300px;
            box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5);
        `;

        const title = document.createElement('h3');
        title.textContent = 'Move to position:';
        title.style.cssText = 'color: #f4f4f5; margin: 0 0 15px 0; font-size: 16px;';
        content.appendChild(title);

        const positionContainer = document.createElement('div');
        positionContainer.style.cssText = 'display: flex; flex-wrap: wrap; gap: 8px;';

        for (let i = 0; i < playlistLength; i++) {
            const btn = document.createElement('button');
            btn.textContent = String(i + 1);
            btn.style.cssText = `
                padding: 8px 12px;
                background: ${i === currentIndex ? '#8b5cf6' : '#27272a'};
                color: #f4f4f5;
                border: 1px solid #3f3f46;
                border-radius: 4px;
                cursor: pointer;
                font-size: 14px;
                transition: all 0.2s;
            `;
            btn.addEventListener('click', async () => {
                modal.remove();
                if (i !== currentIndex) {
                    await reorderSongAtIndex(currentIndex, i, songId);
                }
            });
            positionContainer.appendChild(btn);
        }

        content.appendChild(positionContainer);

        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `
            width: 100%;
            margin-top: 15px;
            padding: 10px;
            background: #27272a;
            color: #f4f4f5;
            border: 1px solid #3f3f46;
            border-radius: 4px;
            cursor: pointer;
            font-size: 14px;
        `;
        cancelBtn.addEventListener('click', () => modal.remove());
        content.appendChild(cancelBtn);

        modal.appendChild(content);
        document.body.appendChild(modal);
    }

    document.addEventListener('bettersuno:refresh-library', () => {
        startFullRefresh({ confirmUser: true });
    });

    document.addEventListener('bettersuno:panel-opened', () => {
        scheduleVisibleSongRefresh();

        // A blocked or timed-out IndexedDB open used to leave the panel empty
        // for the rest of the page's life. Every panel open is a cheap retry.
        if (libraryLoadFailed && allSongs.length === 0) {
            libraryLoadFailed = false;
            void loadFromStorage();
        }
    });

    // Every star/toolbar open dispatches this, whatever panel tab is active.
    // Deferring keeps the first paint free: the scan starts after the panel is
    // visible, and checkForNewSongs() dedupes repeated taps with its cooldown.
    document.addEventListener('bettersuno:check-new-songs', () => {
        whenIdle(() => checkForNewSongs(), 1500);
    });

    document.addEventListener('bettersuno:settings-opened', () => {
        void refreshDbUsageDisplay({ force: true });
    });

    document.addEventListener('bettersuno:delete-library', async () => {
        try {
            await clearStorage();
            // Also wipe the audio and image caches. clearStore('imageCache')
            // clears the metadata sidecar with it.
            try {
                await idbApi.clearStore('audioCache');
                await idbApi.clearStore('imageCache');
            } catch (e) { /* non-fatal */ }
            clearThumbnailCacheState();
            allSongs = [];
            playlistSongs = null;
            selectedSongIds.clear();
            cachedSongIds.clear();
            songItemCache.clear();
            if (playlistFilter) {
                playlistFilter.value = '';
                // Only keep "All My Songs" option initially
                while (playlistFilter.options.length > 1) {
                    playlistFilter.remove(1);
                }
            }
            setCachedPlaylists([]);
            if (deletePlaylistBtn) {
                deletePlaylistBtn.style.display = 'none';
            }
            // Trigger a fresh load of user playlists from Suno
            void loadPlaylists();

            renderSongList({ preserveScroll: false });
            statusDiv.innerText = "✅ Library deleted successfully.";
            void refreshDbUsageDisplay();
        } catch (e) {
            console.error('[Downloader] Failed to delete library:', e);
            statusDiv.innerText = "❌ Failed to delete library.";
        }
    });

    // Select/Clear all toggle button
    selectAllButton.addEventListener("click", () => {
        const shouldSelectAll = selectAllButton.getAttribute('aria-pressed') !== 'true';
        filteredSongs.forEach(song => {
            if (shouldSelectAll) {
                selectedSongIds.add(song.id);
            } else {
                selectedSongIds.delete(song.id);
            }
        });
        refreshVisibleSongSelectionState();
        updateSelectedCount();
    });

    if (addToPlaylistBtn) {
        addToPlaylistBtn.addEventListener('click', () => {
            void addSelectedSongsToPlaylist();
        });
    }

    if (removeFromPlaylistBtn) {
        removeFromPlaylistBtn.addEventListener('click', () => {
            void removeSelectedSongsFromPlaylist();
        });
    }

    // Download selected songs
    function executeDownload() {
        const activeSongs = getActiveSongs();
        const selectedIds = getSelectedSongIds();
        if (selectedIds.length === 0) {
            statusDiv.innerText = "No songs selected!";
            return;
        }

        const downloadOptions = getDownloadOptions();
        if (!downloadOptions.music && !downloadOptions.lyrics && !downloadOptions.image) {
            statusDiv.innerText = "Please select at least one download type: music, lyrics, or image.";
            return;
        }

        const folder = folderInput.value;
        const format = getSelectedFormat();
        const songsToDownload = activeSongs.filter(s => selectedIds.includes(s.id));
        const { downloadable, blocked } = splitSongsByDownloadEligibility(songsToDownload);

        if (downloadable.length === 0) {
            statusDiv.innerText = "Only your own songs can be downloaded as files. Songs by other artists may only be saved to the local database.";
            return;
        }

        setDownloadUiState(true);

        try {
            api.runtime.sendMessage({
                action: "download_selected",
                folderName: folder,
                format: format,
                songs: downloadable,
                downloadOptions: downloadOptions
            });
        } catch (e) {
            console.debug('[Downloader] Could not send download request:', e.message);
        }

        const selectedTypes = [];
        if (downloadOptions.music) selectedTypes.push(format.toLowerCase() === 'wav_credit' ? 'WAV (1 credit)' : format.toUpperCase());
        if (downloadOptions.lyrics) selectedTypes.push("lyrics");
        if (downloadOptions.image) selectedTypes.push("images");
        statusDiv.innerText = blocked.length > 0
            ? `Downloading ${downloadable.length} own song(s): ${selectedTypes.join(", ")}. Skipped ${blocked.length} song(s) by other artists.`
            : `Downloading ${downloadable.length} song(s): ${selectedTypes.join(", ")}...`;
    }

    downloadBtn.addEventListener("click", () => {
        const selectedIds = getSelectedSongIds();
        if (selectedIds.length === 0) {
            statusDiv.innerText = "No songs selected!";
            return;
        }
        if (downloadDialog) {
            downloadDialog.showModal();
        } else {
            executeDownload();
        }
    });

    if (downloadDialogConfirmBtn) {
        downloadDialogConfirmBtn.addEventListener("click", () => {
            downloadDialog?.close();
            executeDownload();
        });
    }

    if (downloadDialogCloseBtn) {
        downloadDialogCloseBtn.addEventListener("click", () => downloadDialog?.close());
    }

    if (downloadDialogCancelBtn) {
        downloadDialogCancelBtn.addEventListener("click", () => downloadDialog?.close());
    }

    // Stop downloading
    stopDownloadBtn.addEventListener("click", () => {
        try {
            api.runtime.sendMessage({ action: "stop_download" });
        } catch (e) {
            console.debug('[Downloader] Could not send stop download request:', e.message);
        }
        statusDiv.innerText = "Stopping download...\n" + statusDiv.innerText;
        // Keep UI in running state until background confirms stop/complete
    });

    // Cache all songs to browser database
    if (cacheAllBtn) {
        cacheAllBtn.addEventListener("click", () => {
            cacheAllSongs();
        });
    }

    if (deleteCachedBtn) {
        deleteCachedBtn.addEventListener("click", () => {
            deleteSelectedCachedSongs();
        });
    }

    // Stop caching
    if (stopCacheBtn) {
        stopCacheBtn.addEventListener("click", () => {
            stopCachingRequested = true;
            stopCacheBtn.disabled = true;
        });
    }

    // Listen for messages from background
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === "save_file_in_page") {
            try {
                const bytes = message.bytesBase64 ? base64ToBytes(message.bytesBase64) : message.bytes;
                saveFileInPage(bytes, message.mimeType, message.filename);
                sendResponse({ ok: true });
            } catch (error) {
                console.error('[Downloader] Failed to save file in page:', error);
                sendResponse({ ok: false, error: error?.message || String(error) });
            }
            return true;
        }

        if (message.action === "render_wav_in_page") {
            (async () => {
                try {
                    const bytes = message.bytesBase64 ? base64ToBytes(message.bytesBase64) : message.bytes;
                    const wavBytes = await transcodeAudioBytesToWav(bytes);
                    saveFileInPage(wavBytes, 'audio/wav', message.filename);
                    sendResponse({ ok: true });
                } catch (error) {
                    console.error('[Downloader] Failed to render WAV in page:', error);
                    sendResponse({ ok: false, error: error?.message || String(error) });
                }
            })();
            return true;
        }

        if (message.action === "mcp_play_song") {
            if (message.song) {
                const startTime = Number(message.start_time);
                const normalizedStart = Number.isFinite(startTime) && startTime > 0 ? startTime : 0;
                const expectedGeneration = playbackRequestGeneration + 1;
                const songId = message.song.id;
                togglePlay(message.song, { startTime: normalizedStart }).catch((e) => {
                    // A failed request may only pause playback if it still owns
                    // the audio element. An older MCP call must not interrupt a
                    // newer track selection.
                    if (playbackRequestGeneration === expectedGeneration && currentPlayingSongId === songId) {
                        playbackIsLoading = false;
                        setPlaybackState('paused');
                        refreshVisibleSongPlaybackState();
                    }
                    console.error('[Downloader] mcp_play_song failed:', e?.message || e);
                });
            }
            return;
        }

        if (message.action === "mcp_stop_playback") {
            stopPlayback();
            return;
        }

        if (message.action === "mcp_get_db_songs") {
            (async () => {
                try {
                    const songs = await loadSongsFromIDB();
                    const projected = (Array.isArray(songs) ? songs : []).map(song => ({
                        id: song.id,
                        title: song.title || null,
                        model_name: song.model_name || null,
                        major_model_version: song.major_model_version || null,
                        play_count: song.play_count ?? null,
                        upvote_count: song.upvote_count ?? 0,
                        is_public: song.is_public !== false,
                        is_liked: song.is_liked === true,
                        is_stem: !!song.is_stem,
                        created_at: song.created_at || null,
                        task: song.task || null,
                        cover_clip_id: song.cover_clip_id || null,
                        is_owned_by_current_user: song.is_owned_by_current_user ?? null,
                        owner_handle: song.owner_handle || null
                    }));
                    sendResponse({ ok: true, data: { songs: projected, total: projected.length, fetchedAt: Date.now() } });
                } catch (error) {
                    console.error('[Downloader] mcp_get_db_songs failed:', error);
                    sendResponse({ ok: false, error: error?.message || String(error) });
                }
            })();
            return true;
        }

        if (message.action === "relay_generate") {
            (async () => {
                try {
                    const payload = message.payload;
                    const token = message.token;
                    const response = await fetch('https://studio-api.prod.suno.com/api/generate/v2-web/', {
                        method: 'POST',
                        cache: 'no-store',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${token}`,
                        },
                        body: JSON.stringify({ ...payload, token: null, token_provider: null }),
                        credentials: 'include',
                    });
                    const data = await response.json();
                    if (sendResponse) sendResponse({ ok: response.ok, status: response.status, data });
                } catch (e) {
                    if (sendResponse) sendResponse({ ok: false, error: e.message });
                }
            })();
            return true;
        }

        if (message.action === "log") {
            statusDiv.innerText = message.text + "\n" + statusDiv.innerText;
        }

        if (message.action === "fetch_started") {
            // background informs us fetching has started (manual or auto)
            setFetchUiState(true);
            statusDiv.innerText = currentFetchMode === 'incremental' ? "Refreshing songs and metadata..." : "Fetching songs...";
        }
        if (message.action === "songs_page_update") {
            // start or continue fetching, ensure UI shows stop button
            setFetchUiState(true);
            applyCurrentUserIds(message.currentUserIds);

            const newSongs = message.songs || [];
            const wasCheckingNew = message.checkNewOnly && allSongs.length > 0;

            // Always merge fetched data into existing song list, never replace list mid-load
            const { addedCount, metadataUpdateCount } = mergeSongs(newSongs);
            runAddedCount += addedCount;
            runMetadataUpdateCount += metadataUpdateCount;

            if (currentFetchMode === 'incremental' || wasCheckingNew) {
                statusDiv.innerText = currentMetadataRefreshRequested
                    ? `Page ${message.pageNum}: scanned ${message.totalSongs} song(s)...`
                    : `Page ${message.pageNum}: ${addedCount} new song(s) found, ${allSongs.length} total`;
            } else {
                statusDiv.innerText = `Page ${message.pageNum}: ${allSongs.length} songs (added ${addedCount}, updated ${metadataUpdateCount}).`;
            }
        }

        if (message.action === "download_state") {
            setDownloadUiState(!!message.isDownloading);
        }

        if (message.action === "download_stopped") {
            setDownloadUiState(false);
        }

        if (message.action === "songs_fetched") {
            setFetchUiState(false);
            applyCurrentUserIds(message.currentUserIds);
            const newSongs = message.songs || [];
            const wasCheckingNew = message.checkNewOnly && allSongs.length > 0;
            const completedAt = Date.now();

            if (wasCheckingNew) {
                // Merge with existing songs
                const { addedCount, metadataUpdateCount } = mergeSongs(newSongs);
                // Songs already merged by this run's page updates are counted here too,
                // otherwise a successful run always reports zero new songs.
                const totalAdded = addedCount + runAddedCount;
                const totalUpdated = metadataUpdateCount + runMetadataUpdateCount;
                runAddedCount = 0;
                runMetadataUpdateCount = 0;
                void saveSyncMeta({
                    lastSyncAt: completedAt,
                    lastIncrementalSyncAt: completedAt,
                    lastSyncMode: 'incremental',
                    lastAddedCount: totalAdded,
                    totalSongsAtLastSync: allSongs.length,
                    lastError: null,
                    syncStatus: 'complete'
                });
                if (currentMetadataRefreshRequested) {
                    if (totalAdded > 0 || totalUpdated > 0) {
                        statusDiv.innerText = `Updated ${totalUpdated} existing song(s)${totalAdded > 0 ? ` and found ${totalAdded} new song(s)` : ''}. Total: ${allSongs.length}`;
                    } else {
                        statusDiv.innerText = `${allSongs.length} songs already up to date.`;
                    }
                } else if (totalAdded > 0) {
                    statusDiv.innerText = `Found ${totalAdded} new song(s). Total: ${allSongs.length}`;
                } else {
                    statusDiv.innerText = `${allSongs.length} songs (no new songs found).`;
                }
            } else {
                // Fresh fetch complete: merge new data into existing library rather than replacing.
                // Songs merged by this run's page updates are counted here too, and the
                // baseline is the library size from before the run, not from mid-run.
                const { addedCount, metadataUpdateCount } = mergeSongs(newSongs);
                const totalAdded = addedCount + runAddedCount;
                const totalUpdated = metadataUpdateCount + runMetadataUpdateCount;
                const preMergeCount = runStartSongCount;
                runAddedCount = 0;
                runMetadataUpdateCount = 0;

                // The identity may have become resolvable since the first guess
                // was made; an explicitly-owned song replaces it.
                initSunoUserId();

                // Only show song list if not already visible (page updates already showed it)
                if (songListContainer.style.display !== "block") {
                    songListContainer.style.display = "block";
                    filterInput.value = "";
                    loadFilterPreferences().then(() => {
                        applyFilter();
                    });
                } else {
                    // Just update the final list
                    applyFilter({
                        preserveScroll: true,
                        minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE)
                    });
                }
                scheduleLibrarySave();
                void saveSyncMeta({
                    lastSyncAt: completedAt,
                    lastFullSyncAt: completedAt,
                    lastSyncMode: 'full',
                    lastAddedCount: totalAdded,
                    totalSongsAtLastSync: allSongs.length,
                    lastError: null,
                    syncStatus: 'complete'
                });
                const updatedPart = totalUpdated > 0 ? `Updated ${totalUpdated} existing song(s), ` : '';
                statusDiv.innerText = `✅ Complete! ${updatedPart}Added ${totalAdded} new song(s). Total: ${allSongs.length} (was ${preMergeCount}).`;
            }
            currentFetchMode = 'idle';
            currentMetadataRefreshRequested = false;
            flushSongListReconciliation();
            flushLibrarySave();
        }
        if (message.action === "fetch_stopped") {
            setFetchUiState(false);
            void saveSyncMeta({
                syncStatus: 'stopped',
                lastSyncMode: currentFetchMode === 'idle' ? syncMeta.lastSyncMode : currentFetchMode
            });
            statusDiv.innerText = "⏹️ Fetch stopped by user – song list may be incomplete.";
            currentFetchMode = 'idle';
            currentMetadataRefreshRequested = false;
            // A partial crawl's merges are still worth persisting once.
            flushSongListReconciliation();
            flushLibrarySave();
        }
        if (message.action === "fetch_error") {
            setFetchUiState(false);
            void saveSyncMeta({
                syncStatus: 'error',
                lastError: message.error || 'Unknown error',
                lastSyncMode: currentFetchMode === 'idle' ? syncMeta.lastSyncMode : currentFetchMode
            });
            statusDiv.innerText = message.error;
            currentFetchMode = 'idle';
            currentMetadataRefreshRequested = false;
            // Pages that did merge before the failure are still persisted.
            flushSongListReconciliation();
            flushLibrarySave();
        }

        if (message.action === "download_complete") {
            setDownloadUiState(false);
            if (typeof message.text === 'string' && message.text.trim()) {
                statusDiv.innerText = message.text;
            } else if (message.stopped) {
                statusDiv.innerText = "⏹️ Download stopped by user.";
            } else if (message.ok === false) {
                statusDiv.innerText = "❌ Download failed.";
            } else {
                statusDiv.innerText = "✅ Download complete!";
            }
        }
    });

    function ensureSongListObserver() {
        if (songListObserver || !songList) {
            return;
        }

        songListObserver = new IntersectionObserver((entries) => {
            if (entries.some(entry => entry.isIntersecting)) {
                scheduleSongListChunkRender();
            }
        }, {
            root: songList,
            rootMargin: '0px 0px 160px 0px'
        });
    }

    // Append the next batch of songs, coalesced into one animation frame so a
    // burst of observer callbacks cannot turn into a burst of DOM insertions
    // during a scroll.
    function scheduleSongListChunkRender() {
        if (songChunkRenderRafPending) {
            return;
        }
        songChunkRenderRafPending = true;
        const run = () => {
            songChunkRenderRafPending = false;
            renderSongListChunk(SONG_RENDER_BATCH_SIZE, { updateCount: false });
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(run);
        } else {
            setTimeout(run, 0);
        }
    }

    // Merge/refresh pages update the list model frequently. Reconciling the DOM
    // once per frame (or before the next infinite-scroll append) keeps scroll
    // work from interleaving with a full-list render on every crawled page.
    function flushSongListReconciliation() {
        if (!pendingSongListReconciliationOptions) {
            return false;
        }
        const options = pendingSongListReconciliationOptions;
        pendingSongListReconciliationOptions = null;
        songListReconciliationRafPending = false;
        renderSongList(options);
        return true;
    }

    function scheduleSongListReconciliation(options = {}) {
        const {
            preserveScroll = false,
            minimumRenderCount = SONG_RENDER_BATCH_SIZE
        } = options;
        const previous = pendingSongListReconciliationOptions;
        pendingSongListReconciliationOptions = {
            preserveScroll: (previous?.preserveScroll || false) || preserveScroll,
            minimumRenderCount: Math.max(
                previous?.minimumRenderCount || SONG_RENDER_BATCH_SIZE,
                minimumRenderCount
            )
        };
        if (songListReconciliationRafPending) {
            return;
        }
        songListReconciliationRafPending = true;
        const run = () => {
            songListReconciliationRafPending = false;
            flushSongListReconciliation();
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(run);
        } else {
            setTimeout(run, 0);
        }
    }

    // Tracks which rendered song items are inside the list viewport. The browser
    // does the intersection math, so the scroll path no longer reads layout for
    // every rendered item.
    function ensureSongListVisibleObserver() {
        if (songListVisibleObserver || !songList) {
            return;
        }

        songListVisibleObserver = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                const target = entry.target;
                const songId = target?.dataset?.songId;
                if (!songId) {
                    return;
                }

                if (entry.isIntersecting && target.isConnected) {
                    visibleSongItems.set(songId, target);
                    visibleObserverHasReported = true;

                    // A row that is on screen must not wait behind speculative
                    // prefetch work.
                    const song = getSongLookupMap().get(songId);
                    const source = song ? getSongThumbnailSource(song) : null;
                    if (source?.type === 'image' && source.url) {
                        requestThumbnailFetch(songId, source.url, { priority: 'visible' });
                    }
                } else if (visibleSongItems.get(songId) === target) {
                    visibleSongItems.delete(songId);
                }
            });
        }, {
            root: songList,
            // Same 80px buffer the old getBoundingClientRect scan used.
            rootMargin: '80px 0px 80px 0px'
        });
    }

    function observeSongListItem(item) {
        if (!item) {
            return;
        }
        ensureSongListVisibleObserver();
        if (!songListVisibleObserver) {
            return;
        }
        if (item.dataset.visibleObserved === '1') {
            return;
        }
        item.dataset.visibleObserved = '1';
        songListVisibleObserver.observe(item);
    }

    function updateSongListSentinelState() {
        if (!songListSentinel) {
            return;
        }

        const remaining = Math.max(sortedFilteredSongs.length - renderedSongCount, 0);
        songListSentinel.classList.toggle('is-complete', remaining === 0);
        songListSentinel.textContent = remaining > 0
            ? `Scroll to load ${Math.min(remaining, SONG_RENDER_BATCH_SIZE)} more songs`
            : (sortedFilteredSongs.length > 0 ? 'All my songs loaded' : '');
    }

    function updateSongReactionState(songId, nextReactionState) {
        const allSongsArray = [allSongs, playlistSongs || []];
        let changed = false;
        const normalizedNextReactionState = normalizeReactionState(nextReactionState);

        allSongsArray.forEach(songArr => {
            if (!Array.isArray(songArr)) return;
            songArr.forEach(song => {
                if (song.id !== songId) return;

                const previousReactionState = getSongReactionState(song);
                if (previousReactionState === normalizedNextReactionState) return;

                song.reaction_state = normalizedNextReactionState;
                song.is_liked = normalizedNextReactionState === 'like';
                if (!Number.isFinite(song.upvote_count)) {
                    song.upvote_count = 0;
                }

                if (previousReactionState !== 'like' && normalizedNextReactionState === 'like') {
                    song.upvote_count = (song.upvote_count || 0) + 1;
                } else if (previousReactionState === 'like' && normalizedNextReactionState !== 'like') {
                    song.upvote_count = Math.max(0, (song.upvote_count || 1) - 1);
                }

                changed = true;
            });
        });

        if (changed) {
            songItemCache.delete(songId);
            void saveToStorage();
            applyFilter({ preserveScroll: true, minimumRenderCount: Math.max(renderedSongCount, SONG_RENDER_BATCH_SIZE) });
        }
    }

    async function sendSongReactionUpdate(songId, reactionState, previousReactionState) {
        try {
            const response = await api.runtime.sendMessage({
                action: 'update_song_reaction',
                songId,
                reaction: getApiReactionValue(reactionState, previousReactionState)
            });

            if (!response || !response.ok) {
                const errorMessage = response?.error || `status=${response?.status || 'unknown'}`;
                statusDiv.innerText = `Failed to update reaction: ${errorMessage}`;
                return false;
            }

            return true;
        } catch (error) {
            const message = api.runtime?.lastError?.message || error?.message || String(error);
            statusDiv.innerText = `Failed to update reaction: ${message}`;
            return false;
        }
    }

    function ensureSongListSentinel() {
        ensureSongListObserver();

        if (!songListSentinel) {
            songListSentinel = document.createElement('div');
            songListSentinel.className = 'bettersuno-list-sentinel';
        }

        if (!songListSentinel.isConnected) {
            songList.appendChild(songListSentinel);
        }

        if (songListObserver) {
            songListObserver.disconnect();
            songListObserver.observe(songListSentinel);
        }

        updateSongListSentinelState();
    }

    function getSongItemRenderSignature(song) {
        return [
            getSongDisplayTitle(song),
            song?.is_public ? '1' : '0',
            getModelVersionLabel(song) || '',
            song?.play_count ?? '',
            getSongReactionState(song),
            song?.upvote_count ?? '',
            song?.is_stem ? '1' : '0',
            song?.created_at || '',
            shouldShowOtherArtistBadge(song) ? (song?.owner_display_name || song?.owner_handle || '1') : '',
            cachedSongIds.has(song?.id) ? '1' : '0',
            song?.image_cache_bust || '',
            getSongThumbnailSignature(song),
            selectedSongIds.has(song?.id) ? '1' : '0',
            currentPlayingSongId === song?.id ? '1' : '0'
        ].join('|');
    }

    function createSongListItem(song, options = {}) {
        const item = document.createElement("div");
        item.className = "song-item";
        item.dataset.songId = song.id;
        item.dataset.thumbnailSignature = getSongThumbnailSignature(song);
        item.dataset.renderSignature = getSongItemRenderSignature(song);
        if (currentPlayingSongId === song.id) {
            item.classList.add('playing');
        }

        const thumbnailSource = getSongThumbnailSource(song);

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.dataset.id = song.id;
        checkbox.checked = selectedSongIds.has(song.id);
        checkbox.addEventListener("change", () => {
            if (checkbox.checked) {
                selectedSongIds.add(song.id);
            } else {
                selectedSongIds.delete(song.id);
            }
            updateSelectedCount();
        });

        const thumbnail = document.createElement("div");
        thumbnail.className = "song-thumbnail";
        thumbnail.style.cursor = 'pointer';
        thumbnail.addEventListener('click', () => {
            togglePlay(song);
        });

        function clearThumbnailContainer() {
            thumbnail.classList.remove('is-fallback');
            thumbnail.textContent = '';
            thumbnail.innerHTML = '';
        }

        function attachVideoThumbnail(src) {
            clearThumbnailContainer();

            const videoEl = document.createElement('video');
            videoEl.className = 'song-thumbnail-image';
            videoEl.src = src;
            videoEl.autoplay = true;
            videoEl.loop = true;
            videoEl.muted = true;
            videoEl.playsInline = true;
            videoEl.preload = 'metadata';
            videoEl.style.display = 'block';
            videoEl.style.width = '100%';
            videoEl.style.height = '100%';
            videoEl.style.objectFit = 'cover';
            videoEl.addEventListener('error', () => {
                videoEl.remove();
                showThumbnailFallback();
            }, { once: true });
            videoEl.addEventListener('loadedmetadata', () => {
                thumbnail.classList.remove('is-fallback');
            }, { once: true });
            thumbnail.appendChild(videoEl);
        }

        // No src yet: the container gradient is the placeholder and the loader
        // fills it from IndexedDB (or the network on a miss). Setting the remote
        // URL up front is what used to make every row race the scroll.
        function attachImageThumbnail() {
            clearThumbnailContainer();

            const thumbnailImage = document.createElement("img");
            thumbnailImage.className = "song-thumbnail-image";
            thumbnailImage.alt = song.title ? `${song.title} cover art` : 'Song cover art';
            thumbnailImage.loading = 'lazy';
            thumbnailImage.decoding = 'async';
            thumbnailImage.style.display = 'block';
            thumbnailImage.style.width = '100%';
            thumbnailImage.style.height = '100%';
            thumbnailImage.addEventListener('load', () => {
                thumbnail.classList.remove('is-fallback');
            }, { once: true });
            thumbnailImage.addEventListener('error', () => {
                if (thumbnailImage.getAttribute('src')) {
                    showThumbnailFallback();
                }
            }, { once: true });
            thumbnail.appendChild(thumbnailImage);
            return thumbnailImage;
        }

        function showThumbnailFallback() {
            thumbnail.classList.add('is-fallback');
            thumbnail.innerHTML = '';
            thumbnail.textContent = '♪';
        }

        if (!thumbnailSource?.url) {
            showThumbnailFallback();
        } else if (thumbnailSource.type === 'video') {
            attachVideoThumbnail(thumbnailSource.url);
        } else {
            const thumbnailImage = attachImageThumbnail();
            hydrateThumbnail(song, thumbnailSource, thumbnailImage, {
                allowNetwork: options.allowThumbnails !== false
            });
        }

        const songInfo = document.createElement("div");
        songInfo.className = "song-info";
        songInfo.style.cursor = 'pointer';
        songInfo.addEventListener('click', () => {
            togglePlay(song);
        });

        const titleDiv = document.createElement("div");
        titleDiv.className = "song-title";
        titleDiv.title = song.title || 'Untitled';
        titleDiv.textContent = getSongDisplayTitle(song);

        const metaDiv = document.createElement("div");
        metaDiv.className = "song-meta";

        const visibilitySpan = document.createElement("span");
        visibilitySpan.className = song.is_public ? 'public' : 'private';
        visibilitySpan.textContent = song.is_public ? '🌐 Public' : '🔒 Private';
        metaDiv.appendChild(visibilitySpan);

        const modelLabel = getModelVersionLabel(song);
        if (modelLabel) {
            const modelSpan = document.createElement("span");
            modelSpan.className = 'song-badge song-badge-model';
            modelSpan.textContent = modelLabel;
            modelSpan.title = `Suno model: ${song.model_name || modelLabel}${song.major_model_version ? ` (${song.major_model_version})` : ''}`;
            metaDiv.appendChild(modelSpan);
        }

        if (song.play_count !== undefined && song.play_count !== null) {
            const playedSpan = document.createElement("span");
            if (song.play_count > 0) {
                playedSpan.className = 'song-badge song-badge-played';
                playedSpan.textContent = `▶ ${song.play_count.toLocaleString()}`;
                playedSpan.title = `${song.play_count.toLocaleString()} play${song.play_count === 1 ? '' : 's'}`;
            } else {
                playedSpan.className = 'song-badge song-badge-unplayed';
                playedSpan.textContent = 'Unplayed';
                playedSpan.title = 'This song has not been played yet';
            }
            metaDiv.appendChild(playedSpan);
        }

        if (isSongLiked(song)) {
            const likedSpan = document.createElement("span");
            likedSpan.textContent = ' ❤️ Liked';
            metaDiv.appendChild(likedSpan);
        }

        if (song.upvote_count > 0) {
            const likesSpan = document.createElement("span");
            likesSpan.textContent = ` 👍 ${song.upvote_count.toLocaleString()}`;
            likesSpan.title = `${song.upvote_count.toLocaleString()} likes`;
            metaDiv.appendChild(likesSpan);
        }

        if (song.is_stem) {
            const stemSpan = document.createElement("span");
            stemSpan.textContent = ' 🎹 Stem';
            metaDiv.appendChild(stemSpan);
        }

        if (song.created_at) {
            metaDiv.appendChild(document.createTextNode(' ' + formatDate(song.created_at)));
        }

        if (shouldShowOtherArtistBadge(song)) {
            const ownershipSpan = document.createElement('span');
            const artistName = song.owner_display_name || song.owner_handle || 'Other artist';
            ownershipSpan.textContent = ` 👤 ${artistName}`;
            ownershipSpan.title = 'Only your own songs can be downloaded as files';
            ownershipSpan.style.color = '#7ae';
            metaDiv.appendChild(ownershipSpan);
        }

        if (cachedSongIds.has(song.id)) {
            const cachedSpan = document.createElement("span");
            cachedSpan.textContent = ' 💾 Cached';
            cachedSpan.title = 'Audio stored in browser database';
            cachedSpan.style.color = '#4caf50';
            metaDiv.appendChild(cachedSpan);
        }

        songInfo.appendChild(titleDiv);
        songInfo.appendChild(metaDiv);

        const actionsDiv = document.createElement("div");
        actionsDiv.className = "song-actions";

        if (isEditableSelectedPlaylistView() && Array.isArray(playlistSongs)) {
            const songIndex = playlistSongs.findIndex(item => item.id === song.id);

            // Long-tap support for mobile reordering
            let touchStartTime = 0;
            let longPressTimeout;
            const LONG_PRESS_DURATION = 500; // ms

            item.addEventListener('touchstart', (e) => {
                if (e.touches.length !== 1) return; // Single touch only
                touchStartTime = Date.now();
                longPressTimeout = setTimeout(() => {
                    // Show reorder modal on long press
                    showReorderModal(song.id, songIndex);
                }, LONG_PRESS_DURATION);
            }, { passive: true });

            item.addEventListener('touchend', () => {
                clearTimeout(longPressTimeout);
            }, { passive: true });

            item.addEventListener('touchmove', () => {
                // Cancel long press if user moves finger
                clearTimeout(longPressTimeout);
            }, { passive: true });

            const moveUpBtn = document.createElement('button');
            moveUpBtn.className = 'song-action-btn reorder-btn';
            moveUpBtn.textContent = '↑';
            moveUpBtn.title = 'Move song up in playlist';
            moveUpBtn.disabled = songIndex <= 0;
            moveUpBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                void moveSongWithinPlaylist(song.id, 'up');
            });

            const moveDownBtn = document.createElement('button');
            moveDownBtn.className = 'song-action-btn reorder-btn';
            moveDownBtn.textContent = '↓';
            moveDownBtn.title = 'Move song down in playlist';
            moveDownBtn.disabled = songIndex < 0 || songIndex >= playlistSongs.length - 1;
            moveDownBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                void moveSongWithinPlaylist(song.id, 'down');
            });

            actionsDiv.appendChild(moveUpBtn);
            actionsDiv.appendChild(moveDownBtn);
        }

        const reactionBtn = document.createElement("button");
        reactionBtn.className = "song-action-btn like-btn";
        applyReactionButtonState(reactionBtn, getSongReactionState(song));
        reactionBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            haptic(8);
            const previousReactionState = getSongReactionState(song);
            const nextReactionState = getNextSongReactionState(previousReactionState);
            applyReactionButtonState(reactionBtn, nextReactionState);
            updateSongReactionState(song.id, nextReactionState);
            const didPersist = await sendSongReactionUpdate(song.id, nextReactionState, previousReactionState);
            if (!didPersist) {
                applyReactionButtonState(reactionBtn, previousReactionState);
                updateSongReactionState(song.id, previousReactionState);
            }
        });

        const copyLinkBtn = document.createElement("button");
        copyLinkBtn.className = "song-action-btn copy-link-btn";
        copyLinkBtn.textContent = '🔗';
        copyLinkBtn.title = 'Copy song link';
        copyLinkBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songLink = `https://suno.com/song/${song.id}`;
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(songLink);
                } else {
                    const tempInput = document.createElement('textarea');
                    tempInput.value = songLink;
                    tempInput.style.position = 'fixed';
                    tempInput.style.left = '-9999px';
                    document.body.appendChild(tempInput);
                    tempInput.focus();
                    tempInput.select();
                    document.execCommand('copy');
                    document.body.removeChild(tempInput);
                }
                statusDiv.innerText = 'Copied song link to clipboard.';
            } catch (err) {
                console.debug('[Downloader] Copy link failed', err);
                statusDiv.innerText = 'Failed to copy song link.';
            }
        });

        let renameBtn;
        if (!isSongFromOtherArtist(song)) {
            renameBtn = document.createElement("button");
            renameBtn.className = "song-action-btn rename-btn";
            renameBtn.textContent = '✏️';
            renameBtn.title = 'Rename this song';
            renameBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const oldTitle = getSongDisplayTitle(song);
                const userTitle = prompt('Enter a new name for your song:', oldTitle);
                if (userTitle === null) return;
                const newTitle = userTitle.trim();
                if (!newTitle) {
                    statusDiv.innerText = 'Song title cannot be empty.';
                    return;
                }
                if (newTitle === oldTitle) {
                    return;
                }

                statusDiv.innerText = 'Updating title on Suno...';
                try {
                    const response = await api.runtime.sendMessage({
                        action: 'set_song_metadata',
                        songId: song.id,
                        title: newTitle
                    });

                    if (!response || !response.ok) {
                        statusDiv.innerText = `Failed to update title on Suno: ${response?.error || 'unknown'}`;
                        return;
                    }

                    applyCustomSongTitle(song.id, newTitle);
                    statusDiv.innerText = `Renamed song to "${newTitle}".`;
                } catch (err) {
                    console.debug('[Downloader] set_song_metadata failed', err);
                    statusDiv.innerText = `Failed to update title on Suno.`;
                }
            });
        }

        const gotoBtn = document.createElement("button");
        gotoBtn.className = "song-action-btn goto-btn";
        gotoBtn.title = "Open song in new tab";
        gotoBtn.insertAdjacentHTML('beforeend', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 5c-7.633 0-12 7-12 7s4.367 7 12 7 12-7 12-7-4.367-7-12-7zm0 12a5 5 0 1 1 .001-10.001A5 5 0 0 1 12 17zm0-8a3 3 0 1 0 .001 6.001A3 3 0 0 0 12 9z"/></svg>`);
        gotoBtn.onclick = (e) => {
            e.stopPropagation();
            window.open(`https://suno.com/song/${song.id}`, '_blank', 'noopener');
        };

        actionsDiv.appendChild(reactionBtn);
        actionsDiv.appendChild(copyLinkBtn);
        if (renameBtn) {
            actionsDiv.appendChild(renameBtn);
        }
        actionsDiv.appendChild(gotoBtn);

        item.appendChild(checkbox);
        item.appendChild(thumbnail);
        item.appendChild(songInfo);
        item.appendChild(actionsDiv);

        /* ---- Touch gesture recognizer (long-press + swipe, Android) ---- */
        if (isAndroidDevice) {
            let gs = { startX: 0, startY: 0, startTime: 0, longPressTimer: null, moved: false };

            const clearGesture = () => {
                if (gs.longPressTimer) { clearTimeout(gs.longPressTimer); gs.longPressTimer = null; }
                item.classList.remove('song-item-pressed');
                gs.moved = false;
            };

            item.addEventListener('touchstart', (e) => {
                if (e.touches.length !== 1) return;
                const t = e.touches[0];
                gs.startX = t.clientX;
                gs.startY = t.clientY;
                gs.startTime = Date.now();
                gs.moved = false;
                gs.longPressTimer = setTimeout(() => {
                    /* Long-press: check the box and enter selection mode */
                    if (gs.moved) return;
                    item.classList.add('song-item-pressed');
                    if (!checkbox.checked) {
                        checkbox.checked = true;
                        selectedSongIds.add(song.id);
                        updateSelectedCount();
                        /* Scroll the action bar into view if needed */
                        const sc = document.getElementById('selectControls');
                        sc?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    }
                }, 500);
            }, { passive: true });

            item.addEventListener('touchmove', (e) => {
                if (e.touches.length !== 1) return;
                const t = e.touches[0];
                const dx = Math.abs(t.clientX - gs.startX);
                const dy = Math.abs(t.clientY - gs.startY);
                if (dx > 10 || dy > 10) {
                    gs.moved = true;
                    if (gs.longPressTimer) { clearTimeout(gs.longPressTimer); gs.longPressTimer = null; }
                    item.classList.remove('song-item-pressed');
                }
            }, { passive: true });

            item.addEventListener('touchend', (e) => {
                clearGesture();
            }, { passive: true });

            item.addEventListener('touchcancel', () => {
                clearGesture();
            }, { passive: true });
        }

        return item;
    }

    function renderSongListChunk(count = SONG_RENDER_BATCH_SIZE, options = {}) {
        // The infinite-scroll path appends more of the *same* filtered list, so
        // the selected/total counters cannot have changed. Recomputing them is
        // an O(songs) pass and used to run on every batch during a scroll.
        const { updateCount = true } = options;

        // A scheduled reconciliation may have a newer sorted model waiting. Apply
        // it before appending so start/end indices and DOM order cannot diverge.
        flushSongListReconciliation();

        if (!sortedFilteredSongs.length) {
            if (updateCount) {
                updateSelectedCount();
            }
            return;
        }

        ensureSongListSentinel();

        const start = renderedSongCount;
        const end = Math.min(start + count, sortedFilteredSongs.length);
        if (start >= end) {
            updateSongListSentinelState();
            return;
        }

        // One layout read per batch, never per row.
        const allowThumbnails = isSongListVisible();

        const fragment = document.createDocumentFragment();
        for (let index = start; index < end; index++) {
            const song = sortedFilteredSongs[index];
            const item = getOrCreateSongListItem(song, { allowThumbnails });
            renderedSongItems.set(song.id, item);
            fragment.appendChild(item);
        }

        songList.insertBefore(fragment, songListSentinel);
        renderedSongCount = end;

        // Warm the NEXT batch before the sentinel observer asks for it, so a
        // normal scroll arrives at already-loaded covers instead of a row of
        // placeholders. Bounded by the loader queue; speculative priority.
        if (end < sortedFilteredSongs.length) {
            prefetchThumbnailsForSongs(sortedFilteredSongs.slice(end, end + THUMBNAIL_PREFETCH_AHEAD));
        }

        updateSongListSentinelState();
        if (updateCount) {
            updateSelectedCount();
        }
    }

    function refreshVisibleSongSelectionState() {
        songList.querySelectorAll('input[type="checkbox"][data-id]').forEach(checkbox => {
            checkbox.checked = selectedSongIds.has(checkbox.dataset.id);
        });
    }

    function paintSongPlaybackRow(item, isCurrent, isPaused) {
        if (!item) {
            return;
        }
        if (item.classList) {
            item.classList.toggle('playing', isCurrent);
        }
        const playBtn = item.querySelector ? item.querySelector('.play-btn') : null;
        if (!playBtn) {
            return;
        }
        if (isCurrent && !isPaused) {
            playBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
        } else {
            playBtn.textContent = '▶';
        }
    }

    function refreshVisibleSongPlaybackState() {
        const isPaused = !audioElement || audioElement.paused;
        if (songList) {
            // Only the row that was previously marked and the current row can
            // have changed. A full-list querySelectorAll here made every
            // playback event O(rendered rows) during a scroll.
            const affectedIds = new Set();
            if (lastPlaybackUiSongId) {
                affectedIds.add(lastPlaybackUiSongId);
            }
            if (currentPlayingSongId) {
                affectedIds.add(currentPlayingSongId);
            }
            affectedIds.forEach(songId => {
                const item = renderedSongItems.get(songId);
                if (!item || item.parentNode !== songList) {
                    return;
                }
                paintSongPlaybackRow(item, songId === currentPlayingSongId, isPaused);
            });
        }
        lastPlaybackUiSongId = currentPlayingSongId || null;

        // Sync player tab play/pause button
        if (playerTabPlayPause) {
            if (!isPaused && currentPlayingSongId) {
                playerTabPlayPause.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
            } else {
                playerTabPlayPause.textContent = '▶';
            }
        }
        // Sync mini-player play/pause button
        if (playPauseBtn) {
            if (!isPaused && currentPlayingSongId) {
                playPauseBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
            } else {
                playPauseBtn.textContent = '▶';
            }
        }
    }

    function applyFilter(options = {}) {
        const {
            preserveScroll = false,
            minimumRenderCount = SONG_RENDER_BATCH_SIZE,
            defer = false
        } = options;
        filteredSongs = filterSongs(getActiveSongs(), getSongFilterState());
        sortedFilteredSongs = sortSongsForDisplay(filteredSongs);

        if (defer) {
            scheduleSongListReconciliation({ preserveScroll, minimumRenderCount });
            return;
        }
        // An immediate filter/sort/search action supersedes any queued
        // background reconciliation; its options (like scroll reset) win.
        pendingSongListReconciliationOptions = null;
        renderSongList({ preserveScroll, minimumRenderCount });
    }

    function getSongFilterState() {
        return {
            searchText: filterInput.value.toLowerCase(),
            liked: getFilterState(filterLiked),
            stems: getFilterState(filterStems),
            public: getFilterState(filterPublic, 'include'),
            offline: getFilterState(filterOffline),
            unplayed: getFilterState(filterUnplayed),
            currentSongId: currentPlayingSongId,
            modelVersion: filterModel ? filterModel.value : ''
        };
    }

    function matchesModelFilter(song, filterValue) {
        if (!filterValue) return true;

        const major = (song.major_model_version || '').toLowerCase();
        const modelName = (song.model_name || '').toLowerCase();
        const modelKey = getSongModelKey(song);

        if (filterValue === '__unknown__') {
            return !major && !modelName && !song?.is_speech && !song?.is_studio_export;
        }

        // Studio exports and Speech generations are their own categories — a
        // Speech clip keeps its base model in major_model_version, but the
        // Speech filter is the dedicated way to find it.
        if (modelKey === 'speech' || modelKey === 'studio') {
            return modelKey === filterValue;
        }

        if (filterValue === 'v6') {
            return modelKey === 'v6' || modelKey === 'v6-wild' || modelKey === 'v6-mini' ||
                major === 'v6' || modelName === 'chirp-hawk' || modelName === 'chirp-hawk-wild' || modelName === 'chirp-goose';
        }

        return modelKey === filterValue;
    }

    function matchesSongFilters(song, filterState) {
        if (filterState.searchText && !song.title.toLowerCase().includes(filterState.searchText)) {
            return false;
        }

        if (!matchesTriState(filterState.liked, song.is_liked)) {
            return false;
        }

        if (!matchesTriState(filterState.stems, song.is_stem)) {
            return false;
        }

        if (!matchesTriState(filterState.public, song.is_public)) {
            return false;
        }

        if (!matchesTriState(filterState.offline, cachedSongIds.has(song.id))) {
            return false;
        }

        // The currently playing song stays visible in every Unplayed state, so
        // the row cannot vanish under the mini player. Everything else follows
        // include/exclude.
        if (song.id !== filterState.currentSongId
            && !matchesTriState(filterState.unplayed, normalizePlayCount(song.play_count) === 0)) {
            return false;
        }

        if (!matchesModelFilter(song, filterState.modelVersion)) {
            return false;
        }

        return true;
    }

    function filterSongs(songs, filterState) {
        const isShowingMySongs = !Array.isArray(playlistSongs);
        return songs.filter(song => {
            if (isShowingMySongs && isSongFromOtherArtist(song)) {
                return false;
            }
            return matchesSongFilters(song, filterState);
        });
    }

    function getSortMode() {
        return sortSelect ? sortSelect.value : 'date-desc';
    }

    function sortSongsForDisplay(songs) {
        if (Array.isArray(playlistSongs)) {
            const playlistOrder = new Map(playlistSongs.map((song, index) => [song.id, index]));
            return [...songs].sort((a, b) => {
                const aIndex = playlistOrder.get(a.id);
                const bIndex = playlistOrder.get(b.id);
                if (typeof aIndex === 'number' && typeof bIndex === 'number' && aIndex !== bIndex) {
                    return aIndex - bIndex;
                }
                if (typeof aIndex === 'number') return -1;
                if (typeof bIndex === 'number') return 1;
                return (a.title || '').localeCompare(b.title || '');
            });
        }

        const mode = getSortMode();

        if (mode === 'likes-desc') {
            return [...songs].sort((a, b) => {
                const aLikes = a.upvote_count || 0;
                const bLikes = b.upvote_count || 0;
                if (bLikes !== aLikes) return bLikes - aLikes;
                return (a.title || '').localeCompare(b.title || '');
            });
        }

        if (mode === 'likes-asc') {
            return [...songs].sort((a, b) => {
                const aLikes = a.upvote_count || 0;
                const bLikes = b.upvote_count || 0;
                if (aLikes !== bLikes) return aLikes - bLikes;
                return (a.title || '').localeCompare(b.title || '');
            });
        }

        if (mode === 'date-asc') {
            return [...songs].sort((a, b) => {
                const aTs = getSongTimestamp(a);
                const bTs = getSongTimestamp(b);
                if (aTs !== bTs) return aTs - bTs;
                return (a.title || '').localeCompare(b.title || '');
            });
        }

        return [...songs].sort((a, b) => {
            const aTs = getSongTimestamp(a);
            const bTs = getSongTimestamp(b);
            if (bTs !== aTs) return bTs - aTs;
            return (a.title || '').localeCompare(b.title || '');
        });
    }

    // ---- Rendered row bookkeeping -------------------------------------------
    //
    // `renderedSongItems` maps songId → the element that is currently in the
    // list DOM, and its iteration order is the DOM order. `songItemCache` is a
    // different thing: it is the *creation* cache, and it may hold entries for
    // rows that are not rendered. Both are needed.

    function detachRenderedSongItem(item) {
        if (!item) {
            return;
        }

        if (songListVisibleObserver) {
            songListVisibleObserver.unobserve(item);
        }
        item.dataset.visibleObserved = '0';

        const songId = item.dataset.songId;
        if (songId && visibleSongItems.get(songId) === item) {
            visibleSongItems.delete(songId);
        }

        if (item.parentNode === songList) {
            songList.removeChild(item);
        }
    }

    function clearRenderedSongItems() {
        const items = Array.from(renderedSongItems.values());
        renderedSongItems.clear();
        visibleSongItems.clear();
        items.forEach(detachRenderedSongItem);
    }

    // The element that should render `song`: the cached one when it still
    // matches the song's data, otherwise a fresh one. The thumbnail element is
    // carried over when the image did not change, so rebuilding a row does not
    // re-request the cover art.
    function getOrCreateSongListItem(song, options = {}) {
        const cached = songItemCache.get(song.id);
        const existing = renderedSongItems.get(song.id);

        const canReuse = cached
            && (existing === undefined || existing === cached)
            && (cached.dataset.renderSignature || '') === getSongItemRenderSignature(song);

        if (canReuse) {
            observeSongListItem(cached);
            return cached;
        }

        const newItem = createSongListItem(song, options);

        const previous = existing || cached;
        if (previous && (previous.dataset.thumbnailSignature || '') === (newItem.dataset.thumbnailSignature || '')) {
            const oldThumbnail = previous.querySelector('.song-thumbnail');
            const newThumbnail = newItem.querySelector('.song-thumbnail');
            if (oldThumbnail && newThumbnail && newThumbnail.parentNode === newItem) {
                newItem.replaceChild(oldThumbnail, newThumbnail);
            }
        }

        songItemCache.set(song.id, newItem);
        observeSongListItem(newItem);
        return newItem;
    }

    function renderSongList(options = {}) {
        const { preserveScroll = false, minimumRenderCount = SONG_RENDER_BATCH_SIZE } = options;
        // A direct render already uses the latest sorted model; any queued
        // background render is superseded (including when the list is cleared).
        pendingSongListReconciliationOptions = null;
        const previousScrollTop = preserveScroll ? songList.scrollTop : 0;

        // The old implementation tore the whole list down and re-appended every
        // row on every call. applyFilter() runs once per crawled page and on
        // every metadata update, so that was O(rendered rows) of DOM churn for a
        // list whose content had not changed — and it re-created the row of any
        // song whose metadata had moved, which re-requested its cover art.
        //
        // The list is now reconciled: a row that stays keeps its element, its
        // image and its observer registration, and only the rows that actually
        // moved are touched.
        //
        // The row count is rounded up to a whole batch, exactly like the old
        // chunk loop did, so a re-render never renders *fewer* rows than before.
        const targetCount = Math.min(
            Math.ceil(Math.max(minimumRenderCount, 1) / SONG_RENDER_BATCH_SIZE) * SONG_RENDER_BATCH_SIZE,
            sortedFilteredSongs.length
        );

        if (!sortedFilteredSongs.length) {
            clearRenderedSongItems();
            songList.textContent = '';
            renderedSongCount = 0;

            const activeSongs = getActiveSongs();
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'bettersuno-empty';
            if (getFilterState(filterOffline) === 'include') {
                emptyDiv.textContent = cachedSongIds.size > 0
                    ? 'No offline songs match the current filters'
                    : 'No offline songs cached yet. Select songs and use Save to DB.';
            } else {
                emptyDiv.textContent = activeSongs.length > 0 ? 'No songs match the current filters' : 'No songs loaded yet';
            }
            songList.appendChild(emptyDiv);
            updateSelectedCount();
            return;
        }

        ensureSongListSentinel();

        // One layout read for the whole render. While the panel is closed the
        // rows still hydrate from IndexedDB, but no cover is downloaded.
        const allowThumbnails = isSongListVisible();

        const newEls = [];
        for (let index = 0; index < targetCount; index += 1) {
            newEls.push(getOrCreateSongListItem(sortedFilteredSongs[index], { allowThumbnails }));
        }

        const currentEls = Array.from(renderedSongItems.values());

        // Longest common prefix and suffix of the two element sequences. Rows
        // outside that window are the only ones that have to move.
        let prefix = 0;
        while (prefix < currentEls.length && prefix < newEls.length && currentEls[prefix] === newEls[prefix]) {
            prefix += 1;
        }

        let suffix = 0;
        while (
            suffix < currentEls.length - prefix &&
            suffix < newEls.length - prefix &&
            currentEls[currentEls.length - 1 - suffix] === newEls[newEls.length - 1 - suffix]
        ) {
            suffix += 1;
        }

        const newElSet = new Set(newEls);
        for (let index = prefix; index < currentEls.length - suffix; index += 1) {
            const item = currentEls[index];
            if (newElSet.has(item)) {
                continue; // only moving — the insertion below relocates it
            }
            detachRenderedSongItem(item);
        }

        if (newEls.length - suffix > prefix) {
            const fragment = document.createDocumentFragment();
            for (let index = prefix; index < newEls.length - suffix; index += 1) {
                fragment.appendChild(newEls[index]);
            }
            const anchorEl = suffix > 0 ? newEls[newEls.length - suffix] : songListSentinel;
            songList.insertBefore(fragment, anchorEl);
        }

        // Rebuild the bookkeeping in the new DOM order.
        renderedSongItems.clear();
        for (const item of newEls) {
            renderedSongItems.set(item.dataset.songId, item);
        }

        renderedSongCount = targetCount;

        // Same warm-ahead as the chunk path: the first screen is followed by a
        // prefetched second screen, so scrolling starts with covers ready.
        if (targetCount < sortedFilteredSongs.length) {
            prefetchThumbnailsForSongs(sortedFilteredSongs.slice(targetCount, targetCount + THUMBNAIL_PREFETCH_AHEAD));
        }

        updateSongListSentinelState();

        updateSelectedCount();
        if (renderedSongCount > 0) {
            scheduleVisibleSongRefresh();
        }

        if (preserveScroll) {
            songList.scrollTop = previousScrollTop;
        } else {
            songList.scrollTop = 0;
        }
    }

    function getSelectedSongIds() {
        const activeSongIds = new Set(filteredSongs.map(song => song.id));
        return Array.from(selectedSongIds).filter(id => activeSongIds.has(id));
    }

    function getDownloadOptions() {
        return {
            music: !!downloadMusicCheckbox?.checked,
            lyrics: !!downloadLyricsCheckbox?.checked,
            image: !!downloadImageCheckbox?.checked
        };
    }

    function updatePlaylistActionButtons(selectedSongs) {
        const hasVisibleSelection = Array.isArray(selectedSongs) && selectedSongs.length > 0;
        const hasAnySelection = selectedSongIds.size > 0;
        const selectedPlaylist = getSelectedPlaylistMetadata();
        const canEditSelectedPlaylist = canModifyPlaylist(selectedPlaylist);
        const canRemove = hasVisibleSelection && canEditSelectedPlaylist;
        const isInPlaylistView = Array.isArray(playlistSongs);

        if (addToPlaylistBtn) {
            // Show "Add to PL" only when NOT in a playlist view (i.e. "All My Songs")
            addToPlaylistBtn.classList.toggle('hidden', isInPlaylistView || !hasAnySelection);
            addToPlaylistBtn.disabled = !hasAnySelection;
            if (!hasAnySelection) {
                addToPlaylistBtn.title = 'Select songs first, then add them to a playlist';
            } else {
                addToPlaylistBtn.title = 'Add selected songs to a playlist';
            }
        }

        if (removeFromPlaylistBtn) {
            // Show "Remove from PL" only when in a playlist view with removable songs
            removeFromPlaylistBtn.classList.toggle('hidden', !isInPlaylistView || !canRemove);
            removeFromPlaylistBtn.disabled = !canRemove;
            if (!selectedPlaylist?.id) {
                removeFromPlaylistBtn.title = 'Select a playlist first to remove songs';
            } else if (!canModifyPlaylist(selectedPlaylist)) {
                removeFromPlaylistBtn.title = 'Cannot remove from playlists you do not own';
            } else {
                removeFromPlaylistBtn.title = 'Remove selected songs from the current playlist, including songs by other artists';
            }
        }
    }

    function updateSelectedCount() {
        const total = filteredSongs.length;
        // One pass over the filtered list instead of three (filter + every +
        // filter). This runs on every selection change and on every filter
        // change, and the list can hold thousands of songs.
        let selected = 0;
        let allChecked = total > 0;
        const selectedSongs = [];
        for (let index = 0; index < total; index += 1) {
            const song = filteredSongs[index];
            if (selectedSongIds.has(song.id)) {
                selected += 1;
                selectedSongs.push(song);
            } else {
                allChecked = false;
            }
        }
        songCount.textContent = `${selected}/${total} selected`;

        // Update select all button state
        const isPressed = allChecked && total > 0;
        selectAllButton.setAttribute('aria-pressed', String(isPressed));
        selectAllButton.textContent = isPressed ? 'Clear All' : 'Select All';

        // Show/hide & disable Download button based on selection + other-artist check
        const hasAnySelectionCount = selectedSongIds.size > 0;
        const fromOtherArtist = selectedSongs.some(song => isSongFromOtherArtist(song));
        if (downloadBtn) {
            downloadBtn.classList.toggle('hidden', !hasAnySelectionCount);
            downloadBtn.disabled = fromOtherArtist;
            if (fromOtherArtist) {
                downloadBtn.title = "Cannot download as files - Songs of other artists can only be saved to local database";
            } else {
                downloadBtn.title = "";
            }
        }

        updatePlaylistActionButtons(selectedSongs);

        // Show/Hide Save to DB / Delete from DB based on cached status of selected songs
        if (selectedSongs.length === 0) {
            if (cacheAllBtn) cacheAllBtn.classList.add('hidden');
            if (deleteCachedBtn) deleteCachedBtn.classList.add('hidden');
        } else {
            const hasUncached = selectedSongs.some(song => song.audio_url && !cachedSongIds.has(song.id));
            const hasCached = selectedSongs.some(song => cachedSongIds.has(song.id));

            if (cacheAllBtn) cacheAllBtn.classList.toggle('hidden', !hasUncached);
            if (deleteCachedBtn) deleteCachedBtn.classList.toggle('hidden', !hasCached);
        }
    }

    function formatDate(dateStr) {
        try {
            return new Date(dateStr).toLocaleDateString();
        } catch {
            return '';
        }
    }

    function getSongTimestamp(song) {
        const raw = song?.created_at || song?.createdAt || song?.timestamp;
        const ts = raw ? Date.parse(raw) : NaN;
        return Number.isFinite(ts) ? ts : 0;
    }
})();
