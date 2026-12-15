// content.js — Floating notification panel injected into suno.com
(function () {
  if (document.getElementById('bettersuno-root')) return; // already injected

  // Track how many notifications we've seen so we know which are "new"
  let lastSeenCount = 0;
  let panelOpen = false;
  let betterSunoPlaybackActive = false;
  let currentTab = 'library';
  const NOTIFICATION_RENDER_BATCH_SIZE = 25;
  let currentNotifications = [];
  let renderedNotificationCount = 0;
  // Identity of the notification array currently materialised in the DOM. Lets
  // renderNotifications() recognise a re-delivered identical list and skip the
  // rebuild — the main per-tab idle cost when several Suno tabs are open.
  let renderedNotificationFingerprint = null;
  let notificationsSentinel = null;
  let notificationsObserver = null;
  let olderNotificationsFetching = false;
  let olderNotificationsExhausted = false;
  const isAndroidFirefox = /Android/i.test(navigator.userAgent) && /Firefox/i.test(navigator.userAgent);
  let androidFirefoxKeepAliveEnabled = false;
  let androidFirefoxKeepAliveIsOwner = false;
  let androidFirefoxKeepAliveOwnerTabId = null;

  /* Light haptic feedback on Android (silently ignored elsewhere) */
  function haptic(ms = 10) {
    if (isAndroidFirefox && navigator.vibrate) {
      try { navigator.vibrate(ms); } catch (_) { /* noop */ }
    }
  }

  function getPanelMarkup() {
    return `
    <div id="bettersuno-panel">
      <div id="bettersuno-header">
        <h3 id="bettersuno-title">BetterSuno</h3>
      </div>
      <div id="bettersuno-tabs" role="tablist" aria-label="Sections">
        <button class="bettersuno-tab active" data-tab="library" role="tab" aria-selected="true" aria-controls="bettersuno-download-content">Library</button>
        <button class="bettersuno-tab" data-tab="player" role="tab" aria-selected="false" aria-controls="bettersuno-player-content">Player</button>
        <button class="bettersuno-tab" data-tab="create" role="tab" aria-selected="false" aria-controls="bettersuno-create-content">Create</button>
        <button class="bettersuno-tab" data-tab="notifications" role="tab" aria-selected="false" aria-controls="bettersuno-list">Notifications</button>
        <button class="bettersuno-tab" data-tab="settings" role="tab" aria-selected="false" aria-controls="bettersuno-settings-content">Settings</button>
      </div>
      <div id="bettersuno-list" class="bettersuno-content" style="display: none;" role="tabpanel" aria-label="Notifications">
        <div class="bettersuno-empty">No notifications yet</div>
      </div>
      <div id="bettersuno-download-content" class="bettersuno-content" style="display: flex;" role="tabpanel" aria-label="Song Library">
        <div id="bettersuno-downloader-wrapper">
          <div id="songListContainer">
            <div id="playlistControls">
              <label>📋 Playlist:</label>
              <select id="playlistFilter">
                <option value="">All My Songs</option>
              </select>
              <button id="deletePlaylistBtn" class="btn-danger" title="Delete selected external playlist from local database" type="button" style="display: none;">🗑</button>
              <button id="addPlaylistBtn" class="btn-secondary" title="Load a playlist by URL or ID" type="button">＋</button>
            </div>

            <dialog id="bettersuno-playlist-dialog">
              <div class="playlist-dialog-header">
                <span class="playlist-dialog-title">Add Playlist</span>
                <button id="playlistDialogCloseBtn" class="playlist-dialog-close" type="button" aria-label="Close">✕</button>
              </div>
              <div id="playlistSearchControls">
                <input type="text" id="playlistSearchInput" placeholder="Search playlist by name or paste URL/ID..." autocomplete="off" inputmode="search" enterkeyhint="search" />
                <button id="playlistSearchBtn" class="btn-secondary" type="button">Search</button>
              </div>
              <div id="playlistSearchResults"></div>
            </dialog>

            <div id="filterControls">
              <label>Filter:</label>
              <label class="checkbox-label filter-tri-state" style="margin: 0; padding: 0" title="Click to cycle: filter off → only matching → exclude matching">
                <input type="checkbox" id="filterLiked" data-filter-state="off" /> ❤️ Liked
              </label>
              <label class="checkbox-label filter-tri-state" style="margin: 0; padding: 0" title="Click to cycle: filter off → only matching → exclude matching">
                <input type="checkbox" id="filterStems" data-filter-state="off" /> 🎹 Stems
              </label>
              <label class="checkbox-label filter-tri-state" style="margin: 0; padding: 0" title="Click to cycle: filter off → only matching → exclude matching">
                <input type="checkbox" id="filterPublic" data-filter-state="include" checked /> 🌐 Public
              </label>
              <label class="checkbox-label filter-tri-state" style="margin: 0; padding: 0" title="Click to cycle: filter off → only matching → exclude matching">
                <input type="checkbox" id="filterOffline" data-filter-state="off" /> 💾 Offline
              </label>
              <label class="checkbox-label filter-tri-state" style="margin: 0; padding: 0" title="Click to cycle: filter off → only matching → exclude matching">
                <input type="checkbox" id="filterUnplayed" data-filter-state="off" /> 🆕 Unplayed
              </label>
              <label style="margin-left: 12px !important">Model:</label>
              <select id="filterModel" class="bettersuno-select">
                <option value="">All</option>
                <option value="v6.1">V6.1</option>
                <option value="v6.1-wild">V6.1-Wild</option>
                <option value="v6">V6</option>
                <option value="v6-wild">V6-Wild</option>
                <option value="v6-mini">V6-Mini</option>
                <option value="studio">Studio</option>
                <option value="speech">Speech</option>
                <option value="v5.5">V5.5</option>
                <option value="v5">V5</option>
                <option value="v4.5+">4.5+</option>
                <option value="v4.5">V4.5</option>
                <option value="v4">V4</option>
                <option value="v3.5">V3.5</option>
                <option value="__unknown__">Unknown</option>
              </select>
              <label style="margin-left: 12px !important">Sort:</label>
              <select id="sortSelect" class="bettersuno-select">
                <option value="date-desc">Newest</option>
                <option value="date-asc">Oldest</option>
                <option value="likes-desc">Most Liked</option>
                <option value="likes-asc">Least Liked</option>
              </select>
            </div>

            <input type="text" id="filterInput" placeholder="🔍 Search songs by title..." inputmode="search" enterkeyhint="search" autocomplete="off" />

            <span id="selectControls">
              <button id="selectAll" class="btn-secondary" type="button" aria-pressed="false">Select All</button>
              <button id="downloadBtn" class="btn-secondary hidden" type="button" title="Download selected songs">Download</button>
              <button id="stopDownloadBtn" class="btn-stop hidden" type="button">Stop</button>
              <button id="addToPlaylistBtn" class="btn-secondary hidden" type="button" title="Add selected songs to one of your playlists">Add to PL</button>
              <button id="removeFromPlaylistBtn" class="btn-danger hidden" type="button" title="Remove selected songs from the current playlist">Remove from PL</button>
              <button id="cacheAllBtn" class="btn-secondary hidden" title="Download selected songs as M4A into the browser database for offline playback">Save to DB</button>
              <button id="stopCacheBtn" class="btn-stop hidden">Stop</button>
              <button id="deleteCachedBtn" class="btn-danger hidden" title="Delete the selected songs from the browser database">Delete from DB</button>
              <button id="syncNewBtn" class="btn-secondary" title="Refresh metadata for all songs (likes, privacy status, etc.)">Refresh</button>
              <span id="songCount">0 songs</span>
            </span>

            <div id="songList"></div>

            <dialog id="bettersuno-download-dialog">
              <div class="playlist-dialog-header">
                <span class="playlist-dialog-title">Download Options</span>
                <button id="downloadDialogCloseBtn" class="playlist-dialog-close" type="button" aria-label="Close">✕</button>
              </div>
              <div id="downloadTypeControls">
                <label style="display: block; margin-bottom: 5px; font-weight: bold;">Include:</label>
                <label class="checkbox-label">
                  <input type="checkbox" id="downloadMusic" checked />Music
                </label>
                <label class="checkbox-label">
                  <input type="checkbox" id="downloadLyrics" checked />Lyrics
                </label>
                <label class="checkbox-label">
                  <input type="checkbox" id="downloadImage" checked />Cover Image
                </label>
                <hr style="border-color: var(--bettersuno-border); margin: 10px 0;" />
                <label style="display: block; margin-bottom: 5px; font-weight: bold;">Format:</label>
                <div id="formatControls" style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap">
                  <label class="checkbox-label" title="M4A stream from Suno. Unlimited — no download credit used.">
                    <input type="radio" name="format" id="formatM4a" value="m4a" checked />M4A
                  </label>
                  <label class="checkbox-label" title="Rendered from the stream in your browser. No download credit used; quality is limited to the stream, not the lossless master.">
                    <input type="radio" name="format" id="formatWav" value="wav" />WAV (local)
                  </label>
                  <label class="checkbox-label" title="Official lossless WAV from Suno. Uses one Suno download credit; falls back to a local render if unavailable.">
                    <input type="radio" name="format" id="formatWavCredit" value="wav_credit" />WAV (1 credit)
                  </label>
                </div>
              </div>
              <div style="margin-top: 14px; display: flex; gap: 8px; justify-content: flex-end;">
                <button id="downloadDialogCancelBtn" class="btn-secondary" style="margin-bottom: 1rem;" type="button">Cancel</button>
                <button id="downloadDialogConfirmBtn" class="btn-primary" style="margin: 0 1rem 1rem 0;" type="button">Download</button>
              </div>
            </dialog>
          </div>

          <div id="bettersuno-mini-player" class="mini-player" style="display: none;">
            <div class="player-controls">
              <button id="player-play-pause" class="player-btn">▶</button>
              <div class="player-info">
                <div id="player-song-title" class="player-title">No song selected</div>
                <div class="player-progress-container">
                  <div id="player-progress-bar" class="player-progress"></div>
                </div>
              </div>
              <div id="player-time" class="player-time">0:00</div>
              <audio id="bettersuno-audio-element"></audio>
            </div>
          </div>

          <div id="status" role="status" aria-live="polite">Ready...</div>
          <div id="versionFooter" class="version-footer"></div>
        </div>
      </div>
      <div id="bettersuno-create-content" class="bettersuno-content" style="display: none;" role="tabpanel" aria-label="Create">
        <!-- create.js will populate this -->
      </div>
      <div id="bettersuno-settings-content" class="bettersuno-content" style="display: none;" role="tabpanel" aria-label="Settings">
        <div class="bettersuno-settings-form">
          <div class="bettersuno-setting-row">
            <h4>Notification Settings</h4>
          </div>
          <div class="bettersuno-setting-row">
            <label>Theme:</label>
            <label class="checkbox-label" style="margin: 0; padding: 0">
              <input type="checkbox" id="bettersuno-setting-theme" />
              ☀️ Light mode
            </label>
          </div>
          <div class="bettersuno-setting-row">
            <label>Polling Interval (seconds):</label>
            <input type="number" id="bettersuno-setting-interval" class="bettersuno-setting" data-key="intervalMs" min="10" step="10" value="120" inputmode="numeric" autocomplete="off">
          </div>
          <div class="bettersuno-setting-row">
            <label>
              <input type="checkbox" checked="" id="bettersuno-setting-desktop" class="bettersuno-setting" data-key="desktopNotificationsEnabled">
              Desktop Notifications
            </label>
          </div>
          <div class="bettersuno-setting-row">
            <label>
              <input type="checkbox" id="bettersuno-setting-android-keepalive" class="bettersuno-setting" data-key="androidFirefoxKeepAliveEnabled">
              Android Firefox tab keepalive (experimental)
            </label>
          </div>
          <div class="bettersuno-setting-row">
            <div id="bettersuno-setting-android-keepalive-note" class="bettersuno-setting-value"></div>
          </div>
          <hr>
          <div class="bettersuno-setting-row">
            <h4>Download Settings</h4>
          </div>
          <div class="bettersuno-setting-row">
            <label>Download Folder:</label>
            <input type="text" id="folder" class="bettersuno-setting" data-key="downloadFolder" value="Suno_Songs" placeholder="Folder name in Downloads" style="flex: 1;" inputmode="text" autocomplete="off" />
          </div>
          <div class="bettersuno-setting-row">
            <label>Local DB Usage:</label>
            <div id="bettersuno-db-usage" class="bettersuno-setting-value">Calculating...</div>
          </div>
          <div class="bettersuno-setting-row">
            <label>
              <input type="checkbox" id="bettersuno-setting-auto-cache" class="bettersuno-setting" data-key="autoCacheListened" />
              💾 Auto-cache songs I listen to
            </label>
          </div>
          <div class="bettersuno-setting-row">
            <div id="bettersuno-setting-auto-cache-note" class="bettersuno-setting-value">Saves a song to the local database the first time you play it, so it plays offline later. Already-cached songs are skipped, and the 500 MB local DB limit still applies.</div>
          </div>
          <div class="bettersuno-setting-row" style="display: inline-flex; gap: 5px; align-items: flex-start;">
            <button id="bettersuno-fetch-songs-btn" class="btn-primary" style="padding: 8px 16px; cursor: pointer;">Refetch Library</button>
            <button id="bettersuno-stop-fetch-btn" class="btn-stop" style="padding: 8px 16px; cursor: pointer; display: none;">Stop Fetch</button>
            <button id="bettersuno-delete-library-btn" class="btn-danger" style="padding: 8px 16px; cursor: pointer;">Delete Library</button>
          </div>
        </div>
      </div>
      <div id="bettersuno-player-content" class="bettersuno-content" style="display: none;" role="tabpanel" aria-label="Player">
        <div class="player-tab-inner">
          <div class="player-tab-no-song" id="player-tab-no-song">
            <div class="player-tab-no-song-icon">♪</div>
            <div>No song playing</div>
          </div>
          <div class="player-tab-song" id="player-tab-song" style="display: none;">
            <div class="player-tab-subtabs" id="player-tab-subtabs">
              <button type="button" class="player-tab-subtab active" id="player-tab-subtab-cover" data-view="cover">Cover</button>
              <button type="button" class="player-tab-subtab" id="player-tab-subtab-lyrics" data-view="lyrics">Lyrics</button>
              <button type="button" class="player-tab-subtab" id="player-tab-subtab-comments" data-view="comments">Comments</button>
            </div>
            <div class="player-tab-view" id="player-tab-view-cover">
              <div class="player-tab-title" id="player-tab-title"></div>
              <div class="player-tab-media-controls" id="player-tab-media-controls">
                <div class="player-tab-media-hint" id="player-tab-media-hint" style="display: none;"></div>
              </div>
              <div class="player-tab-art-wrapper" id="player-tab-art-wrapper">
                <video class="player-tab-video-media" id="player-tab-video" style="display: none;" autoplay loop muted playsinline></video>
                <img class="player-tab-cover-image" id="player-tab-cover-image" style="display: none;" alt="Cover art" />
                <button type="button" class="btn-secondary player-tab-media-toggle" id="player-tab-media-toggle" style="display: none;" aria-label="Show cover video" title="Show cover video">≫</button>
              </div>
            </div>
            <div class="player-tab-view" id="player-tab-view-lyrics" style="display: none;">
              <div class="player-tab-lyrics-wrapper">
                <div class="player-tab-lyrics" id="player-tab-lyrics">No lyrics available.</div>
                <textarea class="player-tab-lyrics-edit" id="player-tab-lyrics-edit" style="display: none;"></textarea>
              </div>
              <div class="player-tab-lyrics-edit-actions" id="player-tab-lyrics-edit-actions" style="display: none;">
                <button type="button" class="btn-primary" id="player-tab-lyrics-save">Save</button>
                <button type="button" class="btn-secondary" id="player-tab-lyrics-cancel">Cancel</button>
              </div>
              <div class="player-tab-lyrics-btn-row">
                <button type="button" class="player-tab-copy-lyrics-btn" id="player-tab-copy-lyrics-btn" style="display: none;">Copy Lyrics</button>
                <button type="button" class="player-tab-edit-lyrics-btn" id="player-tab-edit-lyrics-btn" style="display: none;">Edit Lyrics</button>
              </div>
            </div>
            <div class="player-tab-view" id="player-tab-view-comments" style="display: none;">
              <div class="player-tab-comments-wrapper">
                <div class="player-tab-comments-list" id="player-tab-comments-list">
                  <div class="player-tab-comments-loading">Loading comments...</div>
                </div>
                <div class="player-tab-comments-input-area">
                  <div class="player-tab-emoji-picker" id="player-tab-emoji-picker">
                    <span class="emoji-item">👍</span>
                    <span class="emoji-item">🔥</span>
                    <span class="emoji-item">❤️</span>
                    <span class="emoji-item">⭐</span>
                    <span class="emoji-item">✨</span>
                    <span class="emoji-item">🎵</span>
                    <span class="emoji-item">🙌</span>
                    <span class="emoji-item">🎸</span>
                    <span class="emoji-item">🎹</span>
                    <span class="emoji-item">🎤</span>
                    <select id="player-tab-emoji-select" class="player-tab-emoji-select" style="display: none;">
                      <option value="">Emoji...</option>
                    </select>
                  </div>
                  <textarea id="player-tab-comment-input" placeholder="Add a comment..."></textarea>
                  <button id="player-tab-comment-submit" class="btn-primary" disabled>Post</button>
                </div>
              </div>
            </div>
          </div>
          <div class="player-tab-controls">
            <div class="player-tab-progress-row">
              <div class="player-progress-container" id="player-tab-progress-container">
                <div class="player-progress" id="player-tab-progress-bar"></div>
              </div>
              <div class="player-time" id="player-tab-time">0:00 / 0:00</div>
            </div>
            <div class="player-tab-buttons">
              <button id="player-tab-prev" class="player-btn" title="Previous track">⏮︎</button>
              <button id="player-tab-play-pause" class="player-btn player-btn-large" title="Play/Pause">▶</button>
              <button id="player-tab-next" class="player-btn" title="Next track">⏭︎</button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <button id="bettersuno-bell" title="BetterSuno" aria-label="Toggle BetterSuno panel">
      <svg viewBox="0 0 24 24"><path d="m12 17.27 6.18 3.73-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>
      <span id="bettersuno-badge" aria-live="polite">0</span>
    </button>
  `;
  }

  // ---- Build DOM ----
  const root = document.createElement('div');
  root.id = 'bettersuno-root';

  root.innerHTML = getPanelMarkup();

  document.body.appendChild(root);

  const bell = root.querySelector('#bettersuno-bell');
  const badge = root.querySelector('#bettersuno-badge');
  const panel = root.querySelector('#bettersuno-panel');
  const list = root.querySelector('#bettersuno-list');
  const tabButtons = root.querySelectorAll('.bettersuno-tab');
  const title = root.querySelector('#bettersuno-title');
  const settingsContent = root.querySelector('#bettersuno-settings-content');
  const libraryContent = root.querySelector('#bettersuno-download-content');
  const playerContent = root.querySelector('#bettersuno-player-content');
  const createContent = root.querySelector('#bettersuno-create-content');

  const savedTheme = localStorage.getItem('bettersuno-theme');
  if (savedTheme === 'light') {
    root.setAttribute('data-bettersuno-theme', 'light');
  }

  const androidFirefoxKeepAliveManager = (() => {
    const KEEPALIVE_AUDIO_ID = 'bettersuno-android-keepalive-audio';
    const KEEPALIVE_TITLE = 'BetterSuno KeepAlive';
    const KEEPALIVE_ARTIST = 'Experimental Android Firefox keepalive';
    const KEEPALIVE_FREQUENCY_HZ = 18000;
    const KEEPALIVE_GAIN = 0.00001;
    const KEEPALIVE_INTERVAL_MS = 5000;
    const KEEPALIVE_LOCK_NAME = 'bettersuno-android-firefox-keepalive';

    let running = false;
    let audioContext = null;
    let oscillatorNode = null;
    let gainNode = null;
    let mediaDestination = null;
    let audioElement = null;
    let resumeTimer = null;
    let webLockAbortController = null;
    let gestureRetryHandler = null;

    function clearGestureRetry() {
      if (!gestureRetryHandler) {
        return;
      }

      document.removeEventListener('pointerdown', gestureRetryHandler, true);
      document.removeEventListener('touchstart', gestureRetryHandler, true);
      gestureRetryHandler = null;
    }

    function armGestureRetry() {
      if (gestureRetryHandler) {
        return;
      }

      gestureRetryHandler = () => {
        if (!running) {
          clearGestureRetry();
          return;
        }

        void tick();
      };

      document.addEventListener('pointerdown', gestureRetryHandler, true);
      document.addEventListener('touchstart', gestureRetryHandler, true);
    }

    function isOtherMediaPlaying() {
      try {
        const mediaElements = document.querySelectorAll('audio,video');
        for (const element of mediaElements) {
          if (element === audioElement) {
            continue;
          }
          if (!element.paused && !element.ended && element.readyState > 2) {
            return true;
          }
        }
      } catch (e) {
        return false;
      }

      return false;
    }

    function clearOwnedMediaSession() {
      if (!("mediaSession" in navigator)) {
        return;
      }

      try {
        if (navigator.mediaSession.metadata?.title === KEEPALIVE_TITLE) {
          navigator.mediaSession.playbackState = 'none';
          navigator.mediaSession.metadata = null;
        }
      } catch (e) {}

      ['play', 'pause', 'stop'].forEach((action) => {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch (e) {}
      });
    }

    function setOwnedMediaSessionPlaying() {
      if (!("mediaSession" in navigator)) {
        return;
      }

      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: KEEPALIVE_TITLE,
          artist: KEEPALIVE_ARTIST,
          album: 'BetterSuno'
        });
        navigator.mediaSession.playbackState = 'playing';
      } catch (e) {}

      ['play', 'pause', 'stop'].forEach((action) => {
        try {
          navigator.mediaSession.setActionHandler(action, () => {
            void tick();
          });
        } catch (e) {}
      });
    }

    async function acquireWebLock() {
      if (!("locks" in navigator) || webLockAbortController) {
        return;
      }

      try {
        webLockAbortController = new AbortController();
        navigator.locks.request(
          KEEPALIVE_LOCK_NAME,
          {
            mode: 'exclusive',
            signal: webLockAbortController.signal
          },
          () => new Promise(() => {})
        ).catch(() => {
          webLockAbortController = null;
        });
      } catch (e) {
        webLockAbortController = null;
      }
    }

    function releaseWebLock() {
      if (!webLockAbortController) {
        return;
      }

      try {
        webLockAbortController.abort();
      } catch (e) {}
      webLockAbortController = null;
    }

    function ensureAudioElement() {
      if (audioElement?.isConnected) {
        return audioElement;
      }

      audioElement = document.getElementById(KEEPALIVE_AUDIO_ID);
      if (!audioElement) {
        audioElement = document.createElement('audio');
        audioElement.id = KEEPALIVE_AUDIO_ID;
        audioElement.hidden = true;
        audioElement.playsInline = true;
        audioElement.setAttribute('aria-hidden', 'true');
        audioElement.style.display = 'none';
        document.documentElement.appendChild(audioElement);
      }

      return audioElement;
    }

    async function startAudioPlayback() {
      if (!isAndroidFirefox) {
        return false;
      }

      try {
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) {
          return false;
        }

        if (!audioContext || audioContext.state === 'closed') {
          audioContext = new AudioContextCtor();
          oscillatorNode = audioContext.createOscillator();
          gainNode = audioContext.createGain();
          mediaDestination = audioContext.createMediaStreamDestination();

          oscillatorNode.type = 'sine';
          oscillatorNode.frequency.value = KEEPALIVE_FREQUENCY_HZ;
          gainNode.gain.value = KEEPALIVE_GAIN;

          oscillatorNode.connect(gainNode);
          gainNode.connect(mediaDestination);
          oscillatorNode.start();
        }

        const element = ensureAudioElement();
        if (element.srcObject !== mediaDestination.stream) {
          element.srcObject = mediaDestination.stream;
        }

        if (audioContext.state === 'suspended') {
          await audioContext.resume();
        }

        if (element.paused) {
          await element.play();
        }

        return element.paused === false;
      } catch (e) {
        console.debug('[BetterSuno] Android Firefox keepalive audio start failed:', e?.message || e);
        return false;
      }
    }

    function stopAudioPlayback() {
      try {
        if (audioElement) {
          try {
            audioElement.pause();
          } catch (e) {}

          try {
            const srcObject = audioElement.srcObject;
            if (srcObject?.getTracks) {
              srcObject.getTracks().forEach(track => {
                try {
                  track.stop();
                } catch (e) {}
              });
            }
          } catch (e) {}

          audioElement.srcObject = null;
          audioElement.remove();
          audioElement = null;
        }

        if (oscillatorNode) {
          try {
            oscillatorNode.stop();
          } catch (e) {}
          try {
            oscillatorNode.disconnect();
          } catch (e) {}
          oscillatorNode = null;
        }

        if (gainNode) {
          try {
            gainNode.disconnect();
          } catch (e) {}
          gainNode = null;
        }

        if (mediaDestination) {
          try {
            mediaDestination.disconnect();
          } catch (e) {}
          mediaDestination = null;
        }

        if (audioContext) {
          try {
            audioContext.close();
          } catch (e) {}
          audioContext = null;
        }
      } catch (e) {}
    }

    async function tick() {
      if (!running) {
        return false;
      }

      if (isOtherMediaPlaying()) {
        clearOwnedMediaSession();
        stopAudioPlayback();
        clearGestureRetry();
        return false;
      }

      const started = await startAudioPlayback();
      if (started) {
        setOwnedMediaSessionPlaying();
        clearGestureRetry();
      } else {
        armGestureRetry();
      }

      return started;
    }

    async function start() {
      if (!isAndroidFirefox) {
        return false;
      }

      running = true;
      await acquireWebLock();
      const started = await tick();

      if (resumeTimer) {
        clearInterval(resumeTimer);
      }
      resumeTimer = setInterval(() => {
        void tick();
      }, KEEPALIVE_INTERVAL_MS);

      return started;
    }

    function stop() {
      running = false;

      if (resumeTimer) {
        clearInterval(resumeTimer);
        resumeTimer = null;
      }

      clearGestureRetry();
      clearOwnedMediaSession();
      stopAudioPlayback();
      releaseWebLock();
    }

    return {
      start,
      stop,
      isRunning: () => running
    };
  })();

  function updateAndroidFirefoxKeepAliveUi() {
    const checkbox = document.getElementById('bettersuno-setting-android-keepalive');
    const note = document.getElementById('bettersuno-setting-android-keepalive-note');
    if (!checkbox || !note) {
      return;
    }

    checkbox.disabled = !isAndroidFirefox;

    if (!isAndroidFirefox) {
      note.textContent = 'Available only on Firefox for Android. When enabled there, BetterSuno uses a silent media session to reduce MIUI and HyperOS tab reloads.';
      return;
    }

    if (androidFirefoxKeepAliveEnabled && androidFirefoxKeepAliveIsOwner) {
      note.textContent = 'Active in this tab. Android should show a BetterSuno media notification while Suno is idle. Battery use may increase.';
      return;
    }

    if (androidFirefoxKeepAliveEnabled) {
      note.textContent = 'Enabled, but another Suno tab currently owns the keepalive session.';
      return;
    }

    note.textContent = 'Disabled. Enable this only if Firefox on Android keeps reloading Suno after app switching or screen-off.';
  }

  function applyAndroidFirefoxKeepAliveControl(control) {
    androidFirefoxKeepAliveEnabled = control?.enabled === true;
    androidFirefoxKeepAliveIsOwner = control?.isOwner === true;
    androidFirefoxKeepAliveOwnerTabId = typeof control?.ownerTabId === 'number' ? control.ownerTabId : null;

    updateAndroidFirefoxKeepAliveUi();

    if (!isAndroidFirefox || !androidFirefoxKeepAliveEnabled || !androidFirefoxKeepAliveIsOwner) {
      androidFirefoxKeepAliveManager.stop();
      return;
    }

    void androidFirefoxKeepAliveManager.start();
  }

  function requestAndroidFirefoxKeepAliveState() {
    if (!isAndroidFirefox || !isContextValid()) {
      return;
    }

    try {
      chrome.runtime.sendMessage({ type: 'contentSyncAndroidKeepAlive' }, (response) => {
        if (chrome.runtime.lastError || !response) {
          return;
        }

        applyAndroidFirefoxKeepAliveControl(response);
      });
    } catch (e) {
      console.debug('[BetterSuno] Could not sync Android Firefox keepalive state');
    }
  }

  updateAndroidFirefoxKeepAliveUi();

  function applyTheme(isLight) {
    root.toggleAttribute('data-bettersuno-theme', isLight);
    localStorage.setItem('bettersuno-theme', isLight ? 'light' : 'dark');
  }

  function setActiveTab(tabName, activeButton = null) {
    haptic(8);
    currentTab = tabName;
    title.textContent = 'BetterSuno';

    tabButtons.forEach(button => {
      button.classList.toggle('active', button === activeButton);
      button.setAttribute('aria-selected', button === activeButton ? 'true' : 'false');
    });

    const sections = {
      notifications: list,
      library: libraryContent,
      player: playerContent,
      create: createContent,
      settings: settingsContent
    };

    Object.entries(sections).forEach(([name, element]) => {
      if (!element) return;
      element.style.display = name === tabName
        ? (name === 'library' || name === 'player' ? 'flex' : 'block')
        : 'none';
    });

    if (tabName === 'settings') {
      loadSettings();
      document.dispatchEvent(new CustomEvent('bettersuno:settings-opened'));
    }

    if (tabName === 'create') {
      document.dispatchEvent(new CustomEvent('bettersuno:create-tab-opened'));
    }

    if (tabName === 'library') {
      document.dispatchEvent(new CustomEvent('bettersuno:panel-opened'));
    }
  }
  
  // ---- Panel open / close ----
  //
  // Every open/close path funnels through showPanel()/hidePanel() so `panelOpen`
  // and the `.open` class can never drift apart. The tap decision is derived from
  // what is actually on screen — never from the cached `panelOpen` flag, which
  // survives back/forward-cache restores and Suno's SPA route changes.

  // The state that made the old interactive probe wrong is "the panel has a box
  // but the user still cannot see it": Suno paints a later, equal-z-index layer
  // over us, or sets visibility/opacity on an ancestor. A rect alone reports full
  // size in both cases, so a tap there *closed* an invisible panel and the next
  // tap reopened it behind the same layer — indistinguishable from a dead button.
  //
  // This probe therefore checks, in order: attached to the document, a direct
  // child of body, a non-zero box that intersects the viewport, the computed
  // style, and finally whether the panel owns the topmost paint at its centre.
  // Do not replace it with offsetParent: root and panel are `position: fixed
  // !important`, which always reports null. elementFromPoint is the only check
  // that can see z-index burial. When it is unavailable or returns null we fall
  // through to "visible" rather than claiming hidden on uncertainty.
  function isPanelVisiblyOpen() {
    if (!document.documentElement.contains(root)) return false;
    if (document.body && root.parentNode !== document.body) return false;

    const rect = panel.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return false;

    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;

    if (viewportWidth > 0 && viewportHeight > 0) {
      const horizontalOverlap = Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0);
      const verticalOverlap = Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0);
      if (horizontalOverlap <= 0 || verticalOverlap <= 0) return false;
    }

    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(panel);
      if (style) {
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
          return false;
        }
        if (Number(style.opacity) === 0) return false;
      }
    }

    if (typeof document.elementFromPoint === 'function'
      && viewportWidth > 0 && viewportHeight > 0) {
      const x = Math.max(0, Math.min(viewportWidth - 1, rect.left + (rect.width / 2)));
      const y = Math.max(0, Math.min(viewportHeight - 1, rect.top + (rect.height / 2)));
      let hit = null;
      try {
        hit = document.elementFromPoint(x, y);
      } catch (e) {
        hit = null;
      }
      if (hit && hit !== panel && !panel.contains(hit)) return false;
    }

    return true;
  }

  function showPanel() {
    // A container can keep `root` in the document while making it unrenderable
    // (display:none, a transformed ancestor that breaks fixed positioning).
    // Moving it to body is the only state our fixed layout cannot be defeated
    // by. Appending also moves it last, so it wins paint order against Suno
    // layers that use the same (clamped) maximum z-index.
    const host = document.body || document.documentElement;
    if (host && (root.parentNode !== host || root.nextElementSibling)) {
      host.appendChild(root);
    }

    // Re-assert first: re-attaches a detached root and restores stripped inline
    // styles, so the gesture that reports the problem is also the gesture that
    // repairs it.
    ensureVisibility();

    panelOpen = true;
    panel.classList.add('open');
    // The class rule lives in content.css. Asserting the same declarations
    // inline means a Suno stylesheet or a style strip cannot keep the panel
    // hidden after we decided to show it. hidePanel() removes them again so the
    // stylesheet stays authoritative for the closed state.
    applyImportantStyles(panel, PANEL_OPEN_INLINE_STYLES);

    // refresh state immediately when the panel opens
    refresh();
    // Mark all current notifications as seen after fetching
    lastSeenCount = currentNotifCount;
    badge.style.display = 'none';
    badge.textContent = '0';
    if (currentTab === 'library') {
      document.dispatchEvent(new CustomEvent('bettersuno:panel-opened'));
    }
    // A star/toolbar open is the user's natural "anything new?" gesture. The
    // event is declared on every open, whatever tab is active, but the
    // downloader only schedules the incremental scan for idle time, so the
    // first paint never waits on a token or a crawl.
    document.dispatchEvent(new CustomEvent('bettersuno:check-new-songs'));
  }

  function hidePanel({ focusBell = false } = {}) {
    panelOpen = false;
    panel.classList.remove('open');
    clearImportantStyles(panel, PANEL_OPEN_INLINE_STYLES);
    if (focusBell) {
      bell.focus();
    }
  }

  // ---- Bell activation ----
  //
  // Three things made a tap look like a no-op:
  //   1. our root was detached (Suno's SPA replacing body children, or a
  //      back/forward-cache restore), so the whole subtree was not rendered;
  //   2. the panel was in the document but not on screen (z-index burial,
  //      visibility/opacity, a hidden ancestor);
  //   3. an impatient second tap toggled off what the first tap had just opened.
  // The first two are handled by isPanelVisiblyOpen() + showPanel(). The third
  // is the coalescing window: a repeat activation inside it is dropped, so a
  // double tap can only ever leave the panel open.
  //
  // The listener is registered on `window` in the *capture* phase. Suno's SPA
  // installs capture-phase handlers around its modals; one that calls
  // stopPropagation() would otherwise keep a bubble-phase bell listener from
  // ever running. Capture at window fires before any document/body capture
  // handler. pointerup makes the tap work even when a page `touchstart`
  // preventDefault() suppresses the synthesized click; the click listener
  // covers keyboard activation (Enter/Space), where no pointer events fire.
  const BELL_ACTIVATION_COALESCE_MS = 400;
  let lastBellActivationAt = 0;
  let bellPointerDown = false;

  function isBellTarget(target) {
    return !!target && (target === bell || bell.contains(target));
  }

  function activateBell(now = Date.now()) {
    if (now - lastBellActivationAt < BELL_ACTIVATION_COALESCE_MS) {
      return 'coalesced';
    }
    lastBellActivationAt = now;

    if (isPanelVisiblyOpen()) {
      hidePanel({ focusBell: true });
      return 'closed';
    }

    showPanel();
    return 'opened';
  }

  window.addEventListener('pointerdown', (event) => {
    bellPointerDown = isBellTarget(event.target);
  }, true);

  window.addEventListener('pointerup', (event) => {
    if (!bellPointerDown) return;
    bellPointerDown = false;
    if (!isBellTarget(event.target)) return;
    activateBell();
  }, true);

  window.addEventListener('pointercancel', () => {
    bellPointerDown = false;
  }, true);

  window.addEventListener('click', (event) => {
    if (!isBellTarget(event.target)) return;
    activateBell();
  }, true);

  // Launcher bridge for background.js. A runtime message cannot reach an
  // orphaned content script (the extension was updated while the tab stayed
  // open), but its DOM listeners are still alive, so the toolbar icon falls
  // back to dispatching this event. It only opens — same rule as the icon.
  document.addEventListener('bettersuno:show-panel', () => {
    showPanel();
  });

  // Playback can take an async detour through IndexedDB/background decryption.
  // Track that pending state so the panel cannot disappear before audio.paused
  // flips to false.
  document.addEventListener('bettersuno:playback-state', (e) => {
    const state = e.detail?.state;
    betterSunoPlaybackActive = state === 'loading' || state === 'playing';
    if (betterSunoPlaybackActive && panelOpen) {
      panel.classList.add('open');
      applyImportantStyles(panel, PANEL_OPEN_INLINE_STYLES);
    }
  });

  // The panel is a full-viewport overlay, so the bell and Escape are the only
  // explicit close paths. Playback (including its async source resolution) must
  // never dismiss or strand the panel/mini-player.

  // Close panel with Escape key
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panelOpen) {
      const activeDialog = root.querySelector('dialog[open]');
      if (!activeDialog) {
        hidePanel({ focusBell: true });
      }
    }
  });

  // ---- Tab switching ----
  tabButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      const tab = e.currentTarget.dataset.tab;
      setActiveTab(tab, e.currentTarget);
    });
  });

  // ---- Load settings from background ----
  function loadSettings() {
    // This one lives in IndexedDB (userPreferences) rather than background state: it
    // is a purely local playback behaviour that downloader.js reads directly.
    // content-idb.js is injected immediately after this file, and loadSettings only
    // runs on a user click, so the API is present by now.
    void (async () => {
      try {
        const autoCache = await window.BetterSunoIDB?.loadPreferenceFromIDB('autoCacheListened');
        const autoCacheCheckbox = document.getElementById('bettersuno-setting-auto-cache');
        if (autoCacheCheckbox) autoCacheCheckbox.checked = autoCache === true;
      } catch (e) {
        console.debug('[BetterSuno] Could not load auto-cache setting');
      }
    })();

    try {
      chrome.runtime.sendMessage({ type: 'contentGetState' }, (response) => {
        if (chrome.runtime.lastError || !response) return;
        const state = response;
        
        document.getElementById('bettersuno-setting-interval').value = (state.intervalMs || 120000) / 1000;
        document.getElementById('bettersuno-setting-desktop').checked = state.desktopNotificationsEnabled !== false;
        document.getElementById('bettersuno-setting-android-keepalive').checked = state.androidFirefoxKeepAliveEnabled === true;
        const savedTheme = localStorage.getItem('bettersuno-theme');
        const isLight = savedTheme === 'light';
        const themeCheckbox = document.getElementById('bettersuno-setting-theme');
        if (themeCheckbox) {
          themeCheckbox.checked = isLight;
          applyTheme(isLight);
        }
        androidFirefoxKeepAliveEnabled = state.androidFirefoxKeepAliveEnabled === true;
        updateAndroidFirefoxKeepAliveUi();
      });
    } catch (e) {
      console.debug('[BetterSuno] Extension context unavailable');
    }
  }

  // ---- Save settings on change ----
  const settingsControls = root.querySelectorAll('.bettersuno-setting');
  settingsControls.forEach(control => {
    control.addEventListener('change', () => {
      // Auto-cache is local-only (IndexedDB), not part of the background settings
      // broadcast below, so it handles itself and returns.
      if (control.id === 'bettersuno-setting-auto-cache') {
        const enabled = !!control.checked;
        void (async () => {
          try {
            await window.BetterSunoIDB?.savePreferenceToIDB('autoCacheListened', enabled);
            // downloader.js listens for this so the change applies without a reload,
            // and it keeps working while the panel is closed.
            document.dispatchEvent(new CustomEvent('bettersuno:settings-changed', {
              detail: { autoCacheListened: enabled }
            }));
            console.log('[BetterSuno] Auto-cache listened songs:', enabled ? 'on' : 'off');
          } catch (e) {
            console.debug('[BetterSuno] Could not save auto-cache setting');
          }
        })();
        return;
      }

      const intervalSeconds = Number(document.getElementById('bettersuno-setting-interval').value);
      const intervalMs = intervalSeconds * 1000;
      const desktopNotifications = document.getElementById('bettersuno-setting-desktop').checked;
      const androidFirefoxKeepAlive = document.getElementById('bettersuno-setting-android-keepalive').checked;

      if (control.id === 'bettersuno-setting-android-keepalive') {
        androidFirefoxKeepAliveEnabled = androidFirefoxKeepAlive;
        updateAndroidFirefoxKeepAliveUi();

        if (isAndroidFirefox && androidFirefoxKeepAlive) {
          void androidFirefoxKeepAliveManager.start();
        } else {
          androidFirefoxKeepAliveManager.stop();
        }
      }
      
      try {
        chrome.runtime.sendMessage({
          type: 'contentUpdateSettings',
          tabId: 'global',
          settings: {
            enabled: true,
            intervalMs,
            desktopNotificationsEnabled: desktopNotifications,
            androidFirefoxKeepAliveEnabled: androidFirefoxKeepAlive
          }
        }, (response) => {
          if (!chrome.runtime.lastError) {
            if (response?.androidKeepAlive) {
              applyAndroidFirefoxKeepAliveControl(response.androidKeepAlive);
            }
            console.log('[BetterSuno] Settings updated');
          }
        });
      } catch (e) {
        console.debug('[BetterSuno] Could not send settings update');
      }
    });
  });

  // ---- Theme toggle ----
  const themeCheckbox = document.getElementById('bettersuno-setting-theme');
  if (themeCheckbox) {
    themeCheckbox.addEventListener('change', () => {
      applyTheme(themeCheckbox.checked);
    });
  }

  // ---- Fetch Songs button ----
  const fetchSongsBtn = root.querySelector('#bettersuno-fetch-songs-btn');
  if (fetchSongsBtn) {
    fetchSongsBtn.addEventListener('click', () => {
      const libraryTabButton = root.querySelector('.bettersuno-tab[data-tab="library"]');
      if (libraryTabButton) {
        libraryTabButton.click();
      }

      document.dispatchEvent(new CustomEvent('bettersuno:refresh-library'));
    });
  }

  // stop fetching button
  const stopFetchBtn = root.querySelector('#bettersuno-stop-fetch-btn');
  if (stopFetchBtn) {
    stopFetchBtn.addEventListener('click', () => {
      const warn = confirm("Stopping the fetch early will likely leave your song list incomplete. Are you sure you want to stop?");
      if (!warn) return;
      // hide the button immediately to avoid double-clicks
      stopFetchBtn.style.display = 'none';
      fetchSongsBtn.style.display = 'block'; // re-show fetch button
      try {
        chrome.runtime.sendMessage({ action: 'stop_fetch' });
      } catch (e) {
        console.debug('[BetterSuno] Could not send stop fetch command');
      }
      console.log('[BetterSuno] Stop fetch request sent');
    });
  }

  // ---- Delete Library button ----
  const deleteLibraryBtn = root.querySelector('#bettersuno-delete-library-btn');
  if (deleteLibraryBtn) {
    deleteLibraryBtn.addEventListener('click', () => {
      const confirm_delete = confirm("Delete the entire song library from local storage? This cannot be undone.");
      if (!confirm_delete) return;
      document.dispatchEvent(new CustomEvent('bettersuno:delete-library'));
    });
  }

  // ---- HTML escaping ----
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ---- Time formatting ----
  function formatAgo(ts) {
    if (!ts) return '';
    const diff = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }

  // ---- Describe a notification ----
  function describeNotif(n) {
    const users = n.user_profiles || [];
    const total = n.total_users || users.length;
    const firstName = users[0]?.display_name || 'Someone';
    const firstHandle = users[0]?.handle || '';
    const avatar = users[0]?.avatar_image_url || '';
    const others = total - 1;
    const title = n.content_title || '';
    const contentImg = n.content_image_url || '';
    const contentId = n.content_id || '';
    const type = n.notification_type || n.type || '';

    let who = firstName;
    if (others > 0) who += ` +${others}`;

    let text = '';
    let url = 'https://suno.com';
    switch (type) {
      case 'clip_like':
        text = `liked your song "${title}"`;
        url = `https://suno.com/song/${contentId}`;
        break;
      case 'clip_comment':
        text = `commented on "${title}"`;
        url = `https://suno.com/song/${contentId}?show_comments=true`;
        break;
      case 'comment_like':
        text = `liked your comment on "${title}"`;
        url = `https://suno.com/song/${contentId}?show_comments=true`;
        break;
      case 'comment_reply':
        text = `replied to your comment on "${title}"`;
        url = `https://suno.com/song/${contentId}?show_comments=true`;
        break;
      case 'video_cover_hook_like':
        text = 'liked your video cover';
        url = `https://suno.com/hook/${contentId}`;
        break;
      case 'hook_like':
        text = 'liked your hook';
        url = `https://suno.com/hook/${contentId}`;
        break;
      case 'hook_comment':
        text = 'commented on your hook';
        url = `https://suno.com/hook/${contentId}?show_comments=true`;
        break;
      case 'playlist_like':
        text = `liked your playlist "${title}"`;
        url = `https://suno.com/playlist/${contentId}`;
        break;
      case 'follow':
        text = 'followed you';
        url = firstHandle ? `https://suno.com/@${firstHandle}` : url;
        break;
      case 'comment_mention':
        text = `mentioned you in a comment on "${title}"`;
        if (n.content_message) text += `: "${n.content_message}"`;
        url = `https://suno.com/song/${contentId}?show_comments=true`;
        break;
      case 'caption_mention':
        text = `mentioned you in their caption on "${title}"`;
        if (n.content_message) text += `: "${n.content_message}"`;
        url = `https://suno.com/song/${contentId}`;
        break;
      default:
        text = 'sent a notification';
    }

    const ts = n.updated_at || n.created_at || n.notified_at || '';

    return { who, firstHandle, avatar, text, contentImg, url, ts };
  }

  // ---- Render notification list ----
  let currentNotifCount = 0;

  function ensureNotificationObserver() {
    if (notificationsObserver || !list) {
      return;
    }

    notificationsObserver = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        renderNotificationChunk();
      }
    }, {
      root: list,
      rootMargin: '0px 0px 160px 0px'
    });
  }

  function updateNotificationSentinelState() {
    if (!notificationsSentinel) {
      return;
    }

    const remaining = Math.max(currentNotifications.length - renderedNotificationCount, 0);
    notificationsSentinel.classList.toggle('is-complete', remaining === 0);
    notificationsSentinel.classList.toggle('is-loadmore', false);
    notificationsSentinel.onclick = null;

    if (remaining > 0) {
      notificationsSentinel.textContent = `Scroll to load ${Math.min(remaining, NOTIFICATION_RENDER_BATCH_SIZE)} more notifications`;
    } else if (currentNotifications.length === 0) {
      notificationsSentinel.textContent = '';
    } else if (olderNotificationsFetching) {
      notificationsSentinel.textContent = 'Loading older notifications…';
    } else if (olderNotificationsExhausted) {
      notificationsSentinel.textContent = 'All notifications loaded';
    } else {
      notificationsSentinel.classList.toggle('is-loadmore', true);
      notificationsSentinel.textContent = 'Load older notifications';
      notificationsSentinel.onclick = loadOlderNotifications;
    }
  }

  function loadOlderNotifications() {
    if (olderNotificationsFetching || olderNotificationsExhausted || !isContextValid()) return;

    const oldest = currentNotifications[currentNotifications.length - 1];
    if (!oldest) return;

    const beforeUtc = oldest.updated_at || oldest.notified_at || oldest.created_at;
    if (!beforeUtc) return;

    olderNotificationsFetching = true;
    updateNotificationSentinelState();

    chrome.runtime.sendMessage({ type: 'contentFetchOlder', beforeUtc }, (response) => {
      olderNotificationsFetching = false;
      if (!response || response.count === 0 || response.exhausted) {
        olderNotificationsExhausted = true;
      }
      updateNotificationSentinelState();
    });
  }

  function ensureNotificationSentinel() {
    ensureNotificationObserver();

    if (!notificationsSentinel) {
      notificationsSentinel = document.createElement('div');
      notificationsSentinel.className = 'bettersuno-list-sentinel';
    }

    if (!notificationsSentinel.isConnected) {
      list.appendChild(notificationsSentinel);
    }

    if (notificationsObserver) {
      notificationsObserver.disconnect();
      notificationsObserver.observe(notificationsSentinel);
    }

    updateNotificationSentinelState();
  }

  function createNotificationItem(n) {
    const d = describeNotif(n);

    const itemDiv = document.createElement('div');
    itemDiv.className = 'bettersuno-item';

    if (d.avatar) {
      const avatarLink = document.createElement('a');
      avatarLink.href = `https://suno.com/@${d.firstHandle}`;
      avatarLink.target = '_blank';
      const avatarImg = document.createElement('img');
      avatarImg.className = 'bettersuno-avatar';
      avatarImg.src = d.avatar;
      avatarLink.appendChild(avatarImg);
      itemDiv.appendChild(avatarLink);
    }

    const bodyDiv = document.createElement('div');
    bodyDiv.className = 'bettersuno-body';

    const textDiv = document.createElement('div');
    textDiv.className = 'bettersuno-text';

    const whoLink = document.createElement('a');
    whoLink.href = `https://suno.com/@${d.firstHandle}`;
    whoLink.target = '_blank';
    whoLink.textContent = d.who;
    textDiv.appendChild(whoLink);

    textDiv.appendChild(document.createTextNode(' ' + d.text));

    const timeDiv = document.createElement('div');
    timeDiv.className = 'bettersuno-time';
    timeDiv.textContent = formatAgo(d.ts);

    bodyDiv.appendChild(textDiv);
    bodyDiv.appendChild(timeDiv);
    itemDiv.appendChild(bodyDiv);

    if (d.contentImg) {
      const imgLink = document.createElement('a');
      imgLink.href = d.url;
      imgLink.target = '_blank';
      const contentImg = document.createElement('img');
      contentImg.className = 'bettersuno-content-img';
      contentImg.src = d.contentImg;
      imgLink.appendChild(contentImg);
      itemDiv.appendChild(imgLink);
    }

    return itemDiv;
  }

  function renderNotificationChunk(count = NOTIFICATION_RENDER_BATCH_SIZE) {
    if (!currentNotifications.length) {
      return;
    }

    ensureNotificationSentinel();

    const start = renderedNotificationCount;
    const end = Math.min(start + count, currentNotifications.length);
    if (start >= end) {
      updateNotificationSentinelState();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (let index = start; index < end; index++) {
      fragment.appendChild(createNotificationItem(currentNotifications[index]));
    }

    list.insertBefore(fragment, notificationsSentinel);
    renderedNotificationCount = end;
    updateNotificationSentinelState();
  }

  // Cheap identity for "the list we are already showing". Rebuilding the
  // notification list is the most expensive thing this content script does while
  // idle: it discards every DOM node and rebuilds from the full array. That array
  // is re-delivered to *every* extension context on each background poll, and
  // The fields of one notification that the list actually renders. A
  // fingerprint over these (rather than over the id alone) is what makes the
  // "unchanged" check meaningful: an entry whose content changed while its id
  // and timestamp did not would otherwise keep the stale DOM.
  function notificationSignature(entry) {
    if (!entry || typeof entry !== 'object') return '';

    const users = entry.user_profiles || [];
    const first = users[0] || {};

    return [
      entry.id || '',
      entry.notification_type || entry.type || '',
      entry.content_title || '',
      entry.content_id || '',
      entry.content_image_url || '',
      entry.content_message || '',
      entry.total_users ?? users.length,
      first.display_name || '',
      first.handle || '',
      first.avatar_image_url || '',
      entry.updated_at || entry.created_at || entry.notified_at || ''
    ].join('\u0001');
  }

  // `refreshInterval` additionally asks for it every 30s *per tab* — so with
  // BetterSuno open in several tabs every background tab re-rendered an identical
  // list over and over. Compare this fingerprint and bail out when nothing moved.
  function notificationFingerprint(notifications) {
    if (!notifications || notifications.length === 0) {
      return 'empty';
    }

    const newest = notifications[0];
    const oldest = notifications[notifications.length - 1];
    return [
      notifications.length,
      newest?.id || '',
      oldest?.id || '',
      newest?.updated_at || newest?.notified_at || newest?.created_at || '',
      // A signature of every entry. The length and the two end ids alone
      // cannot tell a list whose *middle* entry changed from the list that is
      // on screen: a notification edited, or its content resolved server-side,
      // without bumping `updated_at`. The DOM would then keep the stale item.
      // An O(n) pass over a few hundred entries every 30 s is trivially
      // cheaper than the teardown it buys back.
      notifications.map(notificationSignature).join('\u0002')
    ].join('|');
  }

  function renderNotifications(notifications, enabled) {
    const nextFingerprint = notificationFingerprint(notifications);
    const unchanged = nextFingerprint === renderedNotificationFingerprint;

    currentNotifCount = (notifications || []).length;

    // Badge (only show new ones since last panel open)
    const newCount = Math.max(0, currentNotifCount - lastSeenCount);
    if (!panelOpen && newCount > 0) {
      badge.textContent = newCount > 99 ? '99+' : String(newCount);
      badge.style.display = 'flex';
    } else if (panelOpen || newCount === 0) {
      badge.style.display = 'none';
    }

    // Keep the model in sync with the array we were handed even when the DOM work
    // is skipped: `loadOlderNotifications()` paginates from the last entry of
    // `currentNotifications` and the sentinel derives its "load N more" count from
    // it, so both must keep describing the list that is actually on screen. The
    // badge above is recomputed unconditionally for the same reason.
    if (unchanged) {
      currentNotifications = notifications || [];
      return;
    }

    renderedNotificationFingerprint = nextFingerprint;

    if (!notifications || notifications.length === 0) {
      list.textContent = '';
      currentNotifications = [];
      const emptyDiv = document.createElement('div');
      emptyDiv.className = 'bettersuno-empty';
      emptyDiv.textContent = 'No notifications yet';
      list.appendChild(emptyDiv);
      return;
    }

    list.textContent = '';
    currentNotifications = notifications;
    renderedNotificationCount = 0;
    list.scrollTop = 0;
    ensureNotificationSentinel();
    renderNotificationChunk();
  }

  // ---- Guard: detect invalidated extension context ----
  function isContextValid() {
    try {
      return !!chrome.runtime?.id;
    } catch { return false; }
  }

  // ---- Fetch state from background and render ----
  let refreshInterval;

  function renderCurrentState() {
    try {
      chrome.runtime.sendMessage({ type: 'contentGetState' }, (response) => {
        if (!chrome.runtime.lastError && response) {
          renderNotifications(response.notifications, response.enabled);
        }
      });
    } catch (e) {
      console.debug('[BetterSuno] Could not refresh state');
    }
  }

  function claimRefreshHost() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'contentClaimRefreshHost' }, (response) => {
          if (chrome.runtime.lastError || !response) {
            resolve(false);
            return;
          }

          resolve(response.isOwner === true);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  // An orphaned content script (the extension was updated or reloaded while the
  // Suno tab stayed open) cannot reach the background again: `chrome.runtime.id`
  // is gone and every message throws. Removing `root` here used to make the
  // panel vanish on the first bell tap after an update — the star looked dead.
  // Keep the DOM and say what happened instead: the bell still opens, and the
  // page is the only thing that can be reloaded to reconnect.
  let contextInvalidNoticeShown = false;

  function renderContextInvalidNotice() {
    if (contextInvalidNoticeShown || !root) {
      return;
    }

    contextInvalidNoticeShown = true;

    const notice = document.createElement('div');
    notice.id = 'bettersuno-context-invalid';
    notice.setAttribute('role', 'status');
    notice.textContent = 'BetterSuno was updated or reloaded. Reload this page to reconnect.';
    notice.style.cssText = [
      'margin: 10px 12px 0',
      'padding: 10px 12px',
      'border-radius: 6px',
      'background: #7f1d1d',
      'color: #fff',
      'font: 13px/1.4 system-ui, sans-serif'
    ].join(';');

    const anchor = root.querySelector('#bettersuno-panel') || root;
    anchor.insertBefore(notice, anchor.firstChild);
  }

  async function refresh() {
    if (!isContextValid()) {
      clearInterval(refreshInterval);
      androidFirefoxKeepAliveManager.stop();
      renderContextInvalidNotice();
      return;
    }

    // Paint whatever the background already holds before any round trip. This
    // used to wait for claimRefreshHost() (and, for the host tab, a network
    // fetch) before the first notification row existed, so opening the panel on
    // a cold service worker showed an empty list for as long as the wake-up
    // took. The cached paint is a local message callback, not a network wait.
    renderCurrentState();

    const isOwner = await claimRefreshHost();

    if (!isOwner) {
      return;
    }

    // ask the background to fetch current notifications from Suno
    chrome.runtime.sendMessage({ type: 'contentFetchExisting' }, () => {
      renderCurrentState();
    });
  }

  // ---- Listen for live updates ----
// Rendered on demand by background.handleMcpCaptchaRequest when script
// injection into the page fails (e.g. a sleeping/discarded tab): the content
// script is alive on any loaded suno.com page, so the checkbox can still show.
//
// Deliberately avoids `wrappedJSObject` (Firefox denies it in some worlds) and
// does not assume Suno exposes a `window.turnstile` global: the widget is
// rendered by a page-world script we inject, and the token comes back through
// a DOM attribute that both worlds can read.
async function loadTurnstileApi() {
  const src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  if (document.querySelector(`script[src*="challenges.cloudflare.com/turnstile"]`)) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not load the Turnstile API script'));
    (document.head || document.documentElement).appendChild(script);
  });
  // Give the API a moment to define its global.
  for (let i = 0; i < 50; i++) {
    if (document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 500));
}

async function renderCaptchaWidget(fallbackSitekey) {
  await loadTurnstileApi();

  const container = document.createElement('div');
  container.id = 'bettersuno-captcha-container';
  container.style.cssText = 'position:fixed;top:14px;right:14px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;';
  const hint = document.createElement('div');
  hint.textContent = 'Suno verification — tick "Verify you are human"';
  hint.style.cssText = 'background:#18181b;color:#fff;border:1px solid #3f3f46;border-radius:8px;padding:8px 12px;font:600 13px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.45);max-width:340px;';
  const host = document.createElement('div');
  host.id = 'bettersuno-captcha-host';
  host.dataset.token = '';
  host.dataset.error = '';
  container.appendChild(hint);
  container.appendChild(host);
  document.body.appendChild(container);

  // Page-world renderer: only the page can talk to the Turnstile API.
  const runner = document.createElement('script');
  runner.textContent = `
    (function () {
      var host = document.getElementById('bettersuno-captcha-host');
      if (!host) return;
      var tries = 0;
      (function attempt() {
        if (typeof window.turnstile !== 'undefined' && window.turnstile.render) {
          try {
            window.turnstile.render(host, {
              sitekey: ${JSON.stringify(fallbackSitekey)},
              callback: function (token) { host.dataset.token = token || ''; },
              'error-callback': function () { host.dataset.error = 'Cloudflare rejected the solve'; },
            });
          } catch (err) {
            host.dataset.error = 'render failed: ' + (err && err.message ? err.message : err);
          }
          return;
        }
        if (++tries > 100) { host.dataset.error = 'Turnstile API did not become available'; return; }
        setTimeout(attempt, 100);
      })();
    })();
  `;
  (document.head || document.documentElement).appendChild(runner);

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (host.dataset.token) {
        clearInterval(tick);
        const token = host.dataset.token;
        container.remove();
        runner.remove();
        resolve(token);
        return;
      }
      if (host.dataset.error) {
        clearInterval(tick);
        const message = host.dataset.error;
        container.remove();
        runner.remove();
        reject(new Error(message));
        return;
      }
      if (Date.now() - started > 110000) {
        clearInterval(tick);
        container.remove();
        runner.remove();
        reject(new Error('Turnstile widget timed out after 110s'));
      }
    }, 250);
  });
}

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'get_clerk_token') {
      const wjs = typeof wrappedJSObject !== 'undefined' ? wrappedJSObject : window;
      const getToken = wjs?.Clerk?.session?.getToken;
      if (typeof getToken === 'function') {
        getToken.call(wjs.Clerk.session).then(token => {
          sendResponse({ ok: true, token });
        }).catch(err => {
          sendResponse({ ok: false, error: err.message });
        });
      } else {
        sendResponse({ ok: false, error: 'no-clerk-session' });
      }
      return true;
    }

    if (msg.type === 'renderCaptchaWidget') {
      renderCaptchaWidget(msg.sitekey)
        .then(token => sendResponse({ ok: true, token }))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'bettersunoProbeTab') {
      sendResponse({ ok: true });
      return;
    }

    // Toolbar (browser action) launcher. background.js sends this only from a
    // Suno tab, and it only ever opens — never toggles — so repeated toolbar
    // clicks cannot hide the panel the first click showed.
    if (msg.type === 'bettersunoShowPanel') {
      showPanel();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'androidKeepAliveControl') {
      applyAndroidFirefoxKeepAliveControl(msg);
      return;
    }

    if (msg.type === 'stateUpdate') {
      // previous versions filtered for "global" only; after the
      // background started sending both tab-specific and global
      // updates this restriction was unnecessary and in fact meant the
      // UI would never refresh on Chrome.  Just render whatever we get.
      const newNotifs = msg.state.notifications || [];
      // Detect "append older" update: same newest item, list grew, all current items already rendered
      if (
        currentNotifications.length > 0 &&
        renderedNotificationCount === currentNotifications.length &&
        newNotifs.length > currentNotifications.length &&
        newNotifs[0]?.id === currentNotifications[0]?.id
      ) {
        const appendStart = currentNotifications.length;
        currentNotifications = newNotifs;
        currentNotifCount = newNotifs.length;
        // The DOM now holds the grown array, so the fingerprint must follow it —
        // otherwise the next identical broadcast would look "changed" and force a
        // full rebuild, throwing away the incremental render we just did.
        renderedNotificationFingerprint = notificationFingerprint(newNotifs);
        const end = Math.min(appendStart + NOTIFICATION_RENDER_BATCH_SIZE, currentNotifications.length);
        if (appendStart < end) {
          const fragment = document.createDocumentFragment();
          for (let i = appendStart; i < end; i++) {
            fragment.appendChild(createNotificationItem(currentNotifications[i]));
          }
          if (notificationsSentinel) {
            list.insertBefore(fragment, notificationsSentinel);
          } else {
            list.appendChild(fragment);
          }
          renderedNotificationCount = end;
        }
        updateNotificationSentinelState();
      } else {
        olderNotificationsExhausted = false;
        renderNotifications(newNotifs, msg.state.enabled);
      }
    }
  });

  // ---- Ensure button stays visible (combat Suno's CSS/JS that may hide it) ----

  // The inline styles that keep the panel and its bell on top of Suno's page.
  // They are re-asserted with `!important` because a stylesheet rule cannot
  // outrank an important inline declaration.
  const ROOT_INLINE_STYLES = [
    ['position', 'fixed'],
    ['top', '20px'],
    ['left', '20px'],
    ['right', 'auto'],
    ['bottom', 'auto'],
    ['display', 'block'],
    ['visibility', 'visible'],
    ['opacity', '1'],
    ['pointer-events', 'auto'],
    ['z-index', '9999999999']
  ];

  const BELL_INLINE_STYLES = [
    ['display', 'flex'],
    ['visibility', 'visible'],
    ['opacity', '1'],
    ['pointer-events', 'auto']
  ];

  // Declarations asserted inline only while the panel should be open. They
  // mirror the `#bettersuno-panel.open` rule, so a stylesheet override or a
  // stripped style cannot leave the panel invisible after a tap decided to
  // show it. hidePanel() removes them, restoring the stylesheet's closed state.
  const PANEL_OPEN_INLINE_STYLES = [
    ['display', 'flex'],
    ['visibility', 'visible'],
    ['opacity', '1'],
    ['pointer-events', 'auto'],
    ['position', 'fixed'],
    ['top', '0'],
    ['left', '0'],
    ['width', '100vw'],
    ['height', '100vh']
  ];

  // Re-assert only the declarations that are actually wrong.
  //
  // Writing all 14 of them unconditionally meant every check invalidated the
  // style of the whole subtree, which was the per-tab idle cost: with
  // BetterSuno open in several tabs the extension crawled. Reading an inline
  // declaration is free — it does not touch layout — so the check is now
  // 14 string comparisons and zero writes in the common case.
  function applyImportantStyles(element, styles) {
    if (!element) return;
    for (let i = 0; i < styles.length; i += 1) {
      const property = styles[i][0];
      const value = styles[i][1];
      if (element.style.getPropertyValue(property) === value
        && element.style.getPropertyPriority(property) === 'important') {
        continue;
      }
      element.style.setProperty(property, value, 'important');
    }
  }

  function clearImportantStyles(element, styles) {
    if (!element) return;
    for (let i = 0; i < styles.length; i += 1) {
      const property = styles[i][0];
      if (element.style.getPropertyValue(property) === '') continue;
      element.style.removeProperty(property);
    }
  }

  function ensureVisibility() {
    // Re-attach root if Suno replaces/removes body children during SPA updates,
    // and also when root is still in the document but nested in another
    // container: an ancestor can hide it (display:none) or break its fixed
    // positioning (transform), and `documentElement.contains(root)` is blind to
    // both. Root's only supported parent is body.
    const host = document.body || document.documentElement;
    if (host && (root.parentNode !== host || !document.documentElement.contains(root))) {
      host.appendChild(root);
    }

    // The observer is anchored to a *node*, so if Suno replaces the body node
    // itself the watcher would be watching a detached node and never fire
    // again. Re-anchor it as soon as the identity of document.body changes.
    if (document.body && document.body !== observedBody) {
      observeBody();
    }

    applyImportantStyles(root, ROOT_INLINE_STYLES);
    applyImportantStyles(bell, BELL_INLINE_STYLES);

    if (panelOpen) {
      panel.classList.add('open');
      applyImportantStyles(panel, PANEL_OPEN_INLINE_STYLES);
    }
  }

  // Run periodic visibility check as a fallback for cases the MutationObserver misses.
  // Keep this infrequent: MutationObserver and visibility events cover most updates.
  const VISIBILITY_CHECK_INTERVAL_VISIBLE_MS = 30000;
  const VISIBILITY_CHECK_INTERVAL_HIDDEN_MS = 120000;
  let visibilityCheckInterval = null;

  function restartVisibilityCheckInterval() {
    if (visibilityCheckInterval) {
      clearInterval(visibilityCheckInterval);
    }

    const intervalMs = document.visibilityState === 'visible'
      ? VISIBILITY_CHECK_INTERVAL_VISIBLE_MS
      : VISIBILITY_CHECK_INTERVAL_HIDDEN_MS;

    visibilityCheckInterval = setInterval(ensureVisibility, intervalMs);
  }

  // Watch for DOM mutations and re-assert visibility after route/layout changes.
  //
  // `root`'s only parent is document.body, so watching body's *direct children*
  // is sufficient to notice every way our root can leave the document. The
  // previous observer watched documentElement with `subtree: true`, which fired
  // on essentially every mutation Suno's SPA makes; each burst debounced into an
  // ensureVisibility() call that rewrote 14 `!important` inline styles (10 on
  // root, 4 on bell). On a busy page that was dozens of style-invalidating writes
  // per second *per open tab*,
  // which is what made the extension crawl with BetterSuno open in several tabs.
  let _visibilityDebounce = null;
  const visibilityObserver = new MutationObserver((records) => {
    const couldDetachRoot = records.some((record) => {
      if (record.target !== document.body) return false;
      for (let i = 0; i < record.removedNodes.length; i += 1) {
        const node = record.removedNodes[i];
        if (node === root || (typeof node.contains === 'function' && node.contains(root))) {
          return true;
        }
      }
      return false;
    });

    if (!couldDetachRoot) return;

    scheduleVisibilityHeal();
  });

  // A style strip is the other way the panel can disappear while `root` stays
  // attached: Suno resets `root.style` or removes the attribute, and the
  // `!important` inline declarations go with it.
  //
  // The old whole-document observer noticed this "for free", because any SPA
  // churn debounced into ensureVisibility(). Narrowing the observer to body
  // childList dropped that, and recovery then waited for the 30 s/120 s
  // interval. Watching root's own `style` attribute restores the fast path
  // without going back to watching the whole document — and now that
  // ensureVisibility() only writes what is actually wrong, the heal is cheap.
  const rootStyleObserver = new MutationObserver(() => {
    scheduleVisibilityHeal();
  });

  function scheduleVisibilityHeal() {
    clearTimeout(_visibilityDebounce);
    _visibilityDebounce = setTimeout(() => {
      _visibilityDebounce = null;
      ensureVisibility();
    }, 50);
  }

  // The body node the observer is currently anchored to.
  let observedBody = null;

  function observeBody() {
    if (!document.body) return;
    visibilityObserver.disconnect();
    visibilityObserver.observe(document.body, { childList: true });
    observedBody = document.body;
  }

  // Arming is idempotent so it can be re-run on `pageshow`: a Firefox Android tab
  // is commonly restored from the back/forward cache after the phone wakes from
  // sleep, and that path used to leave us permanently without a self-heal.
  function armVisibilityWatchers() {
    restartVisibilityCheckInterval();
    ensureVisibility();
    observeBody();
    // Watch our own inline styles: if Suno strips them, the panel disappears
    // even though `root` is still attached.
    rootStyleObserver.disconnect();
    rootStyleObserver.observe(root, { attributes: true, attributeFilter: ['style'] });
  }

  armVisibilityWatchers();

  // ============================================================================
  // Notifications Initialization — (downloader.js handles Library tab)
  // ============================================================================

  // Initial fetch
  refresh();
  requestAndroidFirefoxKeepAliveState();

  document.addEventListener('visibilitychange', () => {
    restartVisibilityCheckInterval();
    if (document.visibilityState === 'visible') {
      requestAndroidFirefoxKeepAliveState();
    }
  }, { passive: true });

  // A `pagehide` tears the visibility watchers down (the keepalive must not run
  // inside a frozen back/forward-cache page), so a `pageshow` has to put them
  // back. Without this, waking the phone restored a live document with no
  // MutationObserver and no interval — and if Suno's SPA had dropped our root in
  // the meantime, tapping the bell toggled a class on a detached subtree and
  // nothing appeared. armVisibilityWatchers() is idempotent, so the initial
  // pageshow (non-persisted) is harmless.
  window.addEventListener('pageshow', (event) => {
    armVisibilityWatchers();
    if (event.persisted) {
      claimRefreshHost().catch(() => {});
      requestAndroidFirefoxKeepAliveState();
    }
  }, { passive: true });

  const releaseAndroidFirefoxKeepAlive = () => {
    if (visibilityCheckInterval) {
      clearInterval(visibilityCheckInterval);
      visibilityCheckInterval = null;
    }
    visibilityObserver.disconnect();
    rootStyleObserver.disconnect();

    androidFirefoxKeepAliveManager.stop();

    if (!androidFirefoxKeepAliveIsOwner || !isContextValid()) {
      return;
    }

    try {
      chrome.runtime.sendMessage({ type: 'contentReleaseAndroidKeepAlive' });
    } catch (e) {
      console.debug('[BetterSuno] Could not release Android Firefox keepalive state');
    }
  };

  window.addEventListener('pagehide', releaseAndroidFirefoxKeepAlive, { passive: true });
  window.addEventListener('beforeunload', releaseAndroidFirefoxKeepAlive, { passive: true });

  // Auto-load existing notifications if there are none stored yet
  try {
    chrome.runtime.sendMessage({ type: 'contentGetState' }, (response) => {
      if (chrome.runtime.lastError || !response) return;
      if (!response.notifications || response.notifications.length === 0) {
        claimRefreshHost().then((isOwner) => {
          if (!isOwner) {
            renderCurrentState();
            return;
          }

          try {
            chrome.runtime.sendMessage({ type: 'contentFetchExisting' }, () => {
              refresh();
            });
          } catch (e) {
            console.debug('[BetterSuno] Could not fetch existing notifications');
          }
        });
      }
    });
  } catch (e) {
    console.debug('[BetterSuno] Extension context unavailable');
  }

  // Periodic refresh as fallback (in case stateUpdate messages are missed).
  refreshInterval = setInterval(() => {
    refresh();
  }, 30000);
})();
