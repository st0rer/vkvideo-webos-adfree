/**
 * VK Video AdFree 4K - Player Module
 * High-performance hardware-accelerated 4K player for webOS 6.x (LG OLED C1)
 */

class VideoPlayer {
  constructor(app) {
    this.app = app;
    this.container = document.getElementById('player-container');
    if (this.container) this.container.style.display = 'none';
    this.video = document.getElementById('native-player');
    this.osd = document.getElementById('player-osd');
    this.hls = null;
    this.shakaPlayer = null;

    // Install Shaka Player polyfills on init
    if (window.shaka && window.shaka.polyfill) {
      try {
        window.shaka.polyfill.installAll();
      } catch (e) {
        console.warn('[Player] Shaka polyfill warning:', e);
      }
    }
    
    // Player State
    this.currentVideo = null;
    this.availableLevels = [];
    this.currentLevelIndex = -1;
    this.lockedLevelIndex = -1;
    this.preferredQualityHeight = 2160;
    this._hlsRelockCount = 0;
    this._lastHlsRelockMs = 0;
    this._shakaRelockCount = 0;
    this._shakaFailedForSession = false;
    this._shakaDestroyPromise = null;
    this._directStallCount = 0;
    this._hlsMediaErrorCount = 0;
    this._isCleaningUp = false;
    this._isRecoveringStream = false;
    this._userPaused = false;
    this.isPlaying = false;
    this.osdTimeout = null;
    this.statsInterval = null;
    this.keepAliveInterval = null;
    this.playbackHeartbeatInterval = null;
    this._lastHeartbeatTime = -1;
    this._frozenHeartbeats = 0;
    this.dropToastShown = false;
    this.playbackSessionId = 0;
    this.pendingResumeTime = 0;
    this.networkRetryCount = 0;
    this.stallWatchdogTimer = null;
    this.stallRecoveryAttempts = 0;
    this.lastProgressTime = 0;
    this.lastStallNudgeAt = 0;

    // Elements
    this.titleEl = document.getElementById('osd-video-title');
    this.channelEl = document.getElementById('osd-video-channel');
    this.qualityBadgeEl = document.getElementById('osd-active-quality');
    this.bufferingEl = document.getElementById('osd-buffering');
    this.progressBar = document.getElementById('progress-played');
    this.bufferedBar = document.getElementById('progress-buffered');
    this.thumb = document.getElementById('progress-thumb');
    this.timeCurrentEl = document.getElementById('time-current');
    this.timeTotalEl = document.getElementById('time-total');
    this.timeRemainingEl = document.getElementById('time-remaining');
    this.playBtnIcon = document.getElementById('play-btn-icon');
    this.playBtn = document.getElementById('btn-play-pause');
    this.playBtnText = document.getElementById('play-btn-text');

    // Progressive Seek State
    this.seekBubble = document.getElementById('seek-bubble');
    this.seekBubbleText = document.getElementById('seek-bubble-text');
    this.seekBubbleIcon = document.getElementById('seek-bubble-icon');
    this.seekCommitTimer = null;
    this.seekSafetyTimer = null;
    this.seekStreak = 0;
    this.lastSeekTime = 0;
    this.seekDirection = 0;
    this.isSeeking = false;
    this.seekBaseTime = 0;
    this.seekTargetTime = 0;
    this.lastReturnFocusEl = null;
    this.pendingCloseTimer = null;
    this._lastProgressSaveMs = 0;
    this.sponsorSegments = [];
    this.skippedSponsorIds = new Set();
    this._serverHistoryReported = false;
    this._watchSegStart = null;
    this._watchSegList = [];

    this.bindEvents();
  }

  getDuration() {
    if (this.video && isFinite(this.video.duration) && !isNaN(this.video.duration) && this.video.duration > 0) {
      return this.video.duration;
    }
    if (this.currentVideo && isFinite(this.currentVideo.duration) && this.currentVideo.duration > 0) {
      return this.currentVideo.duration;
    }
    return 0;
  }

  seekAccelerated(direction) {
    if (!this.video || (this.currentVideo && this.currentVideo.isLive)) return;

    const dur = this.getDuration();
    if (!dur || dur <= 0) return;

    const now = Date.now();

    // Check if continuing an ongoing seek session within 800ms
    if (this.isSeeking && this.lastSeekTime && (now - this.lastSeekTime < 800)) {
      if (this.seekDirection === direction) {
        // Accelerate streak in same direction
        this.seekStreak = Math.min((this.seekStreak || 1) + 1, 8);
      } else {
        // Direction reversed (e.g. forward then backward):
        // Reset streak to 1 for fine precision, but CONTINUE continuously from seekTargetTime!
        this.seekStreak = 1;
        this.seekDirection = direction;
      }
    } else {
      // Start fresh seek session
      this.isSeeking = true;
      this.seekStreak = 1;
      this.seekDirection = direction;
      this.seekBaseTime = this.video.currentTime || 0;
      this.seekTargetTime = this.seekBaseTime;
    }

    // Cancel pending resume/safety timers so intentional seek never snaps back
    this.pendingResumeTime = 0;
    if (this.seekSafetyTimer) {
      clearTimeout(this.seekSafetyTimer);
      this.seekSafetyTimer = null;
    }

    this.lastSeekTime = now;

    // Fast progressive ladder: 10s -> 20s -> 30s -> 60s -> 120s -> 180s
    let step = 10;
    if (this.seekStreak === 2) step = 20;
    else if (this.seekStreak === 3) step = 30;
    else if (this.seekStreak === 4) step = 60;
    else if (this.seekStreak === 5) step = 120;
    else if (this.seekStreak >= 6) step = 180;

    // Compute target continuously from seekTargetTime (zero glitching when reversing direction)
    this.seekTargetTime = Math.max(0, Math.min(dur, this.seekTargetTime + direction * step));
    this._updateSeekPreviewUI(this.seekTargetTime, dur);

    // 2. Visually reveal seekbar HUD when full OSD is hidden, or refresh auto-hide timer without breaking seek state
    if (this.osd) {
      if (this.osd.classList.contains('hidden')) {
        this.osd.classList.add('seeking');
      } else {
        this.wakeOSD(4500);
      }
    }

    // 3. Show sleek central seek bubble with relative delta from seekBaseTime
    if (this.seekBubble) {
      this.seekBubble.style.display = 'flex';
      this.seekBubbleIcon.textContent = direction > 0 ? '⏩' : '⏪';
      const delta = Math.round(this.seekTargetTime - this.seekBaseTime);
      const absDelta = Math.abs(delta);
      const sign = delta > 0 ? `+${this.formatTime(absDelta)}` : (delta < 0 ? `-${this.formatTime(absDelta)}` : '0s');
      this.seekBubbleText.textContent = `${sign} [${this.formatTime(this.seekTargetTime)} / ${this.formatTime(dur)}]`;
    }

    clearTimeout(this.seekCommitTimer);
    this.seekCommitTimer = setTimeout(() => {
      this.commitSeekNow();
    }, 650);
  }

  _updateSeekPreviewUI(targetSec, dur) {
    const targetPct = dur > 0 ? Math.max(0, Math.min(100, (targetSec / dur) * 100)) : 0;
    const remainingSec = Math.max(0, dur - targetSec);
    if (this.progressBar) this.progressBar.style.width = `${targetPct}%`;
    if (this.thumb) this.thumb.style.left = `${targetPct}%`;
    if (this.timeCurrentEl) this.timeCurrentEl.textContent = this.formatTime(targetSec);
    if (this.timeTotalEl) this.timeTotalEl.textContent = this.formatTime(dur);
    if (this.timeRemainingEl) this.timeRemainingEl.textContent = dur > 1 ? `(-${this.formatTime(remainingSec)})` : '';
  }

  _isTimeBuffered(targetSec) {
    if (!this.video || !this.video.buffered || typeof this.video.buffered.length !== 'number') return false;
    try {
      for (let i = 0; i < this.video.buffered.length; i++) {
        if (targetSec >= this.video.buffered.start(i) && targetSec <= this.video.buffered.end(i)) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  commitSeekNow() {
    if (this.seekCommitTimer) {
      clearTimeout(this.seekCommitTimer);
      this.seekCommitTimer = null;
    }
    this.commitSeekTo(this.seekTargetTime);
  }

  commitSeekTo(target) {
    const dur = this.getDuration();
    const maxSeek = dur > 1 ? Math.max(0, dur - 0.5) : dur;
    const finalTarget = maxSeek > 0 ? Math.max(0, Math.min(maxSeek, Number(target) || 0)) : Math.max(0, Number(target) || 0);

    this._closeWatchSegment(this.video ? (this.video.currentTime || 0) : 0);
    this.isSeeking = true;
    this.seekStreak = 0;
    this.lastSeekTime = 0;
    this.lastProgressTime = finalTarget;

    if (this.video && this.video.readyState === 0) {
      this.pendingResumeTime = finalTarget;
    } else {
      this.pendingResumeTime = 0;
    }

    const buffered = this._isTimeBuffered(finalTarget);
    if (!buffered && this.video && !this.video.paused) {
      this.showBuffering(true);
    }

    if (this.video) {
      try {
        this.video.currentTime = finalTarget;
      } catch (e) {
        console.warn('[Player] currentTime set error:', e);
      }
    }

    // Ensure HLS.js promptly fetches segments for unbuffered or paused seeks on webOS
    if (this.hls && typeof this.hls.startLoad === 'function' && (!buffered || (this.video && this.video.paused))) {
      try {
        this.hls.startLoad(finalTarget);
      } catch (e) {}
    }

    if (this.video && !this.video.paused) {
      this.scheduleStallWatchdog();
    }

    if (this.osd) this.osd.classList.remove('seeking');
    if (this.seekBubble) this.seekBubble.style.display = 'none';

    // Hold isSeeking until seeked fires (with fallback timer if browser omits seeked)
    clearTimeout(this.seekSafetyTimer);
    this.seekSafetyTimer = setTimeout(() => {
      this.seekSafetyTimer = null;
      if (!this.seekCommitTimer) {
        this.isSeeking = false;
      }
    }, 1500);
  }

  seekTo(targetSeconds) {
    if (!this.video || (this.currentVideo && this.currentVideo.isLive)) return;
    const dur = this.getDuration();
    if (!dur || dur <= 0) return;

    clearTimeout(this.seekCommitTimer);
    this.seekCommitTimer = null;
    clearTimeout(this.seekSafetyTimer);
    this.seekSafetyTimer = null;

    const clamped = Math.max(0, Math.min(Math.max(0, dur - 0.5), Number(targetSeconds) || 0));
    this.seekBaseTime = clamped;
    this.seekTargetTime = clamped;
    this._updateSeekPreviewUI(clamped, dur);
    this.commitSeekTo(clamped);
    this.wakeOSD(4500);
  }

  seekProgressive(step) {
    this.seekAccelerated(step > 0 ? 1 : -1);
  }

  getValidResumeTime(videoId, isLive = false) {
    if (!videoId || isLive || !this.app || typeof this.app.getSavedPosition !== 'function') return 0;
    const saved = Number(this.app.getSavedPosition(videoId)) || 0;
    if (saved <= 15) return 0;
    const dur = this.getDuration();
    if (dur > 0 && saved >= dur - 12) return 0;
    return Math.floor(saved);
  }

  applyResumePosition(targetTime) {
    if (!targetTime || targetTime <= 0 || !this.video) return;
    this.pendingResumeTime = targetTime;
    // In Chromium/webOS MSE, setting currentTime when readyState === 0 can stall or be ignored.
    // Apply immediately when metadata exists (readyState >= 1) or in unit-test mocks (readyState === undefined).
    if (this.video.readyState === undefined || this.video.readyState >= 1) {
      try {
        const dur = this.getDuration();
        if (dur > 0 && targetTime >= dur - 10) {
          this.pendingResumeTime = 0;
          return;
        }
        this.video.currentTime = targetTime;
      } catch (e) {
        console.warn('[Player] Resume currentTime error:', e);
      }
    }
  }

  clearStallWatchdog() {
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  startPlaybackHeartbeat() {
    this.stopPlaybackHeartbeat();
    this._lastHeartbeatTime = this.video ? (this.video.currentTime || 0) : 0;
    this._frozenHeartbeats = 0;
    const sessionId = this.playbackSessionId;
    this.playbackHeartbeatInterval = setInterval(() => {
      if (sessionId !== this.playbackSessionId || !this.video || !this.currentVideo) {
        this.stopPlaybackHeartbeat();
        return;
      }
      if (this._userPaused || this.isSeeking) {
        this._frozenHeartbeats = 0;
        this._lastHeartbeatTime = this.video.currentTime || 0;
        return;
      }
      const cur = this.video.currentTime || 0;
      const dur = this.getDuration();
      if (dur > 0 && cur >= dur - 0.5) {
        this._frozenHeartbeats = 0;
        return;
      }
      if (Math.abs(cur - (this._lastHeartbeatTime || 0)) >= 0.05) {
        this._lastHeartbeatTime = cur;
        this._frozenHeartbeats = 0;
        return;
      }
      this._frozenHeartbeats = (this._frozenHeartbeats || 0) + 1;
      // 2 consecutive frozen heartbeats (~5s) with no currentTime progress -> rescue silent black screen
      if (this._frozenHeartbeats >= 2) {
        this._frozenHeartbeats = 0;
        this.showBuffering(true);
        if (this.video.paused && !this._userPaused) {
          try {
            const p = this.video.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (e) {}
        }
        if (!this.stallWatchdogTimer) {
          this.scheduleStallWatchdog(true);
        }
      }
    }, 2500);
  }

  stopPlaybackHeartbeat() {
    if (this.playbackHeartbeatInterval) {
      clearInterval(this.playbackHeartbeatInterval);
      this.playbackHeartbeatInterval = null;
    }
    this._frozenHeartbeats = 0;
  }

  scheduleStallWatchdog(force = false) {
    this.clearStallWatchdog();
    if (!this.video || !this.currentVideo || this._userPaused || (!force && this.video.paused)) return;
    if (this.currentVideo.isLive && !force) return;
    const sessionId = this.playbackSessionId;
    this.stallWatchdogTimer = setTimeout(() => {
      if (sessionId !== this.playbackSessionId || !this.video || !this.currentVideo || this._userPaused || (!force && this.video.paused)) return;
      this.stallRecoveryAttempts = (this.stallRecoveryAttempts || 0) + 1;
      const resumeAt = Math.floor(this.video.currentTime || this.pendingResumeTime || 0);
      console.warn(`[Player] Stall watchdog triggered (attempt ${this.stallRecoveryAttempts}) at ${resumeAt}s`);

      // If Shaka DASH (AV1/VP9) stalled briefly, retry streaming once before falling back to Direct/HLS
      if (this.shakaPlayer) {
        if (this.stallRecoveryAttempts === 1 && typeof this.shakaPlayer.retryStreaming === 'function') {
          try {
            this.shakaPlayer.retryStreaming();
          } catch (e) {}
          this.scheduleStallWatchdog(true);
          return;
        }
        if (this.currentVideo.streams && (this.currentVideo.streams.mp4_2160 || this.currentVideo.streams.hls)) {
          this._shakaFailedForSession = true;
          const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
          if (!this.currentVideo.isLive && this.currentVideo.streams.mp4_2160 && targetH >= 2160) {
            this.app.showToast('Переключение на прямой 4K поток...');
            this.playDirect(this.currentVideo.streams.mp4_2160, '4K 2160p', resumeAt);
            return;
          }
          if (this.currentVideo.streams.hls && window.Hls && Hls.isSupported()) {
            this.app.showToast('Переключение на стабильный HLS поток...');
            this.playHls(this.currentVideo.streams.hls, this.currentVideo.isLive, resumeAt, targetH);
            return;
          }
        }
      }

      if (this.hls) {
        if (this.stallRecoveryAttempts <= 2) {
          const targetPos = resumeAt > 0 ? resumeAt + 0.25 : 0;
          try {
            if (targetPos > 0) this.video.currentTime = targetPos;
            this.hls.startLoad(targetPos > 0 ? targetPos : -1);
            if (this.video.paused && !this._userPaused) {
              const p = this.video.play();
              if (p && typeof p.catch === 'function') p.catch(() => {});
            }
          } catch (e) {}
          this.scheduleStallWatchdog(true);
        } else {
          this.recoverExpiredStream(resumeAt);
        }
        return;
      }

      // Direct MP4 fallback recovery: refresh URL once, then escalate to HLS / lower MP4 if MP4 keeps stalling
      this._directStallCount = (this._directStallCount || 0) + 1;
      if (this._directStallCount >= 2 && this.currentVideo.streams && this.currentVideo.streams.hls && window.Hls && Hls.isSupported()) {
        this._directFallbackAttempted = true;
        const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
        this.app.showToast('Переключение на HLS поток...');
        this.playHls(this.currentVideo.streams.hls, Boolean(this.currentVideo.isLive), resumeAt, targetH);
        return;
      }
      if (this.stallRecoveryAttempts <= 2) {
        this.recoverExpiredStream(resumeAt);
      } else {
        const s = (this.currentVideo && this.currentVideo.streams) ? this.currentVideo.streams : {};
        const stepDownUrl = s.mp4_1440 || s.mp4_1080 || s.mp4_720;
        const stepDownLabel = s.mp4_1440 ? '2K 1440p' : (s.mp4_1080 ? '1080p FHD' : '720p HD');
        if (stepDownUrl && this.video.src !== stepDownUrl) {
          this.app.showToast(`Переключение на ${stepDownLabel}...`);
          this.playDirect(stepDownUrl, stepDownLabel, resumeAt);
        } else {
          this.showBuffering(false);
          this.app.showToast('Не удалось загрузить видеопоток — попробуйте перезапустить');
        }
      }
    }, 7000);
  }

  async recoverExpiredStream(resumeAt = 0) {
    if (!this.currentVideo || !this.app || !this.app.api || typeof this.app.api.getVideoDetails !== 'function') return;
    if (this._isRecoveringStream) return;
    this._isRecoveringStream = true;
    const sessionId = this.playbackSessionId;
    const targetTime = resumeAt > 0 ? resumeAt : Math.floor(this.video.currentTime || this.pendingResumeTime || 0);
    try {
      this.app.showToast('Обновление видеопотока...');
      const freshDetails = await this.app.api.getVideoDetails(this.currentVideo.id);
      if (sessionId !== this.playbackSessionId || !this.currentVideo) return;
      this.currentVideo = freshDetails;
      const streams = freshDetails.streams || {};
      const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
      const dashUrl = streams.dash_webm || streams.dash_webm_av1;
      if (!this._shakaFailedForSession && dashUrl && window.shaka && shaka.Player.isBrowserSupported()) {
        this.playShaka(dashUrl, targetH, targetTime);
      } else if (!freshDetails.isLive && !this._directFallbackAttempted && streams.mp4_2160 && (targetH === undefined || targetH >= 2160)) {
        this.playDirect(streams.mp4_2160, '4K 2160p', targetTime);
      } else if (streams.hls && window.Hls && Hls.isSupported()) {
        this.playHls(streams.hls, freshDetails.isLive, targetTime, targetH);
      } else {
        const direct = streams.mp4_2160 || streams.mp4_1440 || streams.mp4_1080 || streams.mp4_720 || streams.mp4_480 || streams.mp4_360;
        if (direct) {
          const directLabel = streams.mp4_2160 ? '4K 2160p'
            : streams.mp4_1440 ? '2K 1440p'
            : streams.mp4_1080 ? '1080p FHD'
            : (freshDetails.maxQuality || '720p HD');
          this.playDirect(direct, directLabel, targetTime);
        }
      }
    } catch (e) {
      console.warn('[Player] Stream refresh failed:', e);
    } finally {
      this._isRecoveringStream = false;
    }
  }

  bindEvents() {
    this.video.addEventListener('waiting', () => {
      this.showBuffering(true);
      this.scheduleStallWatchdog();
    });
    this.video.addEventListener('stalled', () => {
      this.scheduleStallWatchdog();
    });
    this.video.addEventListener('loadedmetadata', () => {
      const dur = this.getDuration();
      if (this.currentVideo && !this.currentVideo.isLive && this.currentVideo.description && dur > 0) {
        if (!this.sponsorSegments || this.sponsorSegments.length === 0) {
          this.sponsorSegments = this.parseSponsorSegments(this.currentVideo.description, dur);
        }
        this.renderSponsorMarkers();
      }
      if (this.pendingResumeTime > 0) {
        if (dur > 0 && this.pendingResumeTime >= dur - 10) {
          this.pendingResumeTime = 0;
          return;
        }
        if (Math.abs((this.video.currentTime || 0) - this.pendingResumeTime) > 3) {
          try {
            this.video.currentTime = this.pendingResumeTime;
          } catch (e) {}
        }
      }
    });
    this.video.addEventListener('playing', () => {
      this.showBuffering(false);
      this.clearStallWatchdog();
      this.stallRecoveryAttempts = 0;
      this._hlsMediaErrorCount = 0;
      this._frozenHeartbeats = 0;
      if (this.pendingResumeTime > 0 && Math.abs((this.video.currentTime || 0) - this.pendingResumeTime) <= 10) {
        this.pendingResumeTime = 0;
      }
      if (this.currentVideo && !this.currentVideo.isLive && this.pendingResumeTime === 0 && this._watchSegStart === null) {
        this._watchSegStart = Math.max(0, Math.floor(this.video.currentTime || 0));
      }
    });
    this.video.addEventListener('canplay', () => {
      // Do NOT clear stall watchdog on canplay: on webOS Starfish, canplay fires before HW decoder renders frames.
      // Only hide spinner if playback is not paused; real frame progress (playing / timeupdate) clears the watchdog.
      if (this.video && !this.video.paused) {
        this.showBuffering(false);
      }
      if (this.pendingResumeTime > 0) {
        const cur = this.video.currentTime || 0;
        if (Math.abs(cur - this.pendingResumeTime) > 4) {
          try {
            this.video.currentTime = this.pendingResumeTime;
            if (this.hls) this.hls.startLoad(this.pendingResumeTime);
          } catch (e) {}
        } else {
          this.pendingResumeTime = 0;
        }
      }
    });
    this.video.addEventListener('pause', () => {
      // Only clear stall watchdog when the USER explicitly paused.
      // Queued async 'pause' events from cleanupEngines() or MSE transitions must NEVER disarm the startup watchdog!
      if (this._userPaused) {
        this.clearStallWatchdog();
      }
      this._flushServerWatchSegments(this.video ? this.video.currentTime : 0);
    });
    this.video.addEventListener('seeked', () => {
      if (!this.seekCommitTimer) {
        clearTimeout(this.seekSafetyTimer);
        this.seekSafetyTimer = null;
        this.isSeeking = false;
      }
      if (this.video && this.video.readyState >= 3) {
        this.showBuffering(false);
        this.clearStallWatchdog();
      }
      if (this.pendingResumeTime > 0 && Math.abs((this.video.currentTime || 0) - this.pendingResumeTime) <= 10) {
        this.pendingResumeTime = 0;
      }
    });
    
    this.video.addEventListener('timeupdate', () => this.onTimeUpdate());
    this.video.addEventListener('ended', () => this.onEnded());
    this.video.addEventListener('error', (e) => this.onError(e));

    // Wake OSD on intentional Magic Remote pointer movement only (ignores micro-jitter, hidden player, and post-hide cooldown)
    this._lastMouseX = null;
    this._lastMouseY = null;
    this._lastHideOsdMs = 0;
    window.addEventListener('mousemove', (e) => {
      if (!this.container || this.container.style.display === 'none' || this.isSeeking) return;
      if (this.app && this.app.nav && !this.app.nav.pointerActive) return;
      if (Date.now() - (this._lastHideOsdMs || 0) < 800) return;
      const x = e && typeof e.clientX === 'number' ? e.clientX : null;
      const y = e && typeof e.clientY === 'number' ? e.clientY : null;
      if (x !== null && y !== null && this._lastMouseX !== null && this._lastMouseY !== null) {
        if (Math.hypot(x - this._lastMouseX, y - this._lastMouseY) < 18) return;
      }
      this._lastMouseX = x;
      this._lastMouseY = y;
      this.wakeOSD();
    }, { passive: true });
  }

  /**
   * Play Video Object
   */
  async loadAndPlay(videoData) {
    this.playbackSessionId++;
    this.clearStallWatchdog();
    clearTimeout(this.pendingCloseTimer);
    this.pendingCloseTimer = null;
    clearTimeout(this.seekCommitTimer);
    clearTimeout(this.seekSafetyTimer);
    this.seekCommitTimer = null;
    this.seekSafetyTimer = null;
    this.isSeeking = false;
    this.pendingResumeTime = 0;
    this.networkRetryCount = 0;
    this.stallRecoveryAttempts = 0;
    this.preferredQualityHeight = 2160;
    this.lockedLevelIndex = -1;
    this._hlsRelockCount = 0;
    this._lastHlsRelockMs = 0;
    this._shakaRelockCount = 0;
    this._shakaFailedForSession = false;
    this._directFallbackAttempted = false;
    this._directStallCount = 0;
    this._hlsMediaErrorCount = 0;
    this._isRecoveringStream = false;
    this._userPaused = false;
    this.dropToastShown = false;
    this.lastProgressTime = 0;
    this._lastProgressSaveMs = 0;
    this._serverHistoryReported = false;
    this._watchSegStart = null;
    this._watchSegList = [];

    this.currentVideo = videoData;
    this.skippedSponsorIds = new Set();
    this.sponsorSegments = (!videoData.isLive)
      ? this.parseSponsorSegments(videoData.description, videoData.duration)
      : [];
    this.renderSponsorMarkers();

    // Remember the exact focused card/button in #main-content to restore scroll & focus on player close
    this.lastReturnFocusEl = null;
    const mainEl = document.getElementById('main-content');
    if (this.app.nav && this.app.nav.currentFocused && mainEl && mainEl.contains(this.app.nav.currentFocused)) {
      this.lastReturnFocusEl = this.app.nav.currentFocused;
    }

    if (this.video) {
      try {
        this.video.playbackRate = 1.0;
      } catch (e) {}
    }
    
    // Completely hide #app to eliminate background paint overhead & prevent recommendations shining through
    const appEl = document.getElementById('app');
    if (appEl) appEl.style.display = 'none';

    if (document.activeElement && document.activeElement.blur) {
      document.activeElement.blur();
    }
    if (this.app.nav && this.playBtn) {
      this.app.nav.setFocus(this.playBtn);
    }

    this.container.style.display = 'block';
    this.wakeOSD(4500);

    this.titleEl.textContent = videoData.title;
    const rawAuthor = videoData.author ? String(videoData.author).trim() : '';
    const isNumericAuthor = /^-?\d+$/.test(rawAuthor);
    this.channelEl.textContent = (rawAuthor && !isNumericAuthor) ? rawAuthor : 'VK Видео';
    if (this.progressBar) this.progressBar.style.width = '0%';
    if (this.bufferedBar) this.bufferedBar.style.width = '0%';
    if (this.thumb) this.thumb.style.left = '0%';
    if (this.timeCurrentEl) this.timeCurrentEl.textContent = videoData.isLive ? '🔴 LIVE' : '0:00';
    if (this.timeTotalEl) this.timeTotalEl.textContent = videoData.isLive ? 'В ЭФИРЕ' : '0:00';
    if (this.timeRemainingEl) this.timeRemainingEl.textContent = '';
    this._updateLiveControlsState(Boolean(videoData.isLive));
    this._updateSpeedButtonLabel(1.0);
    this.qualityBadgeEl.textContent = 'Определение...';
    this.showBuffering(true);

    // Save to local watch history
    this.app.addToHistory(videoData);

    const streams = videoData.streams || {};
    const hlsUrl = streams.hls;
    const direct4K = streams.mp4_2160;
    const direct1440 = streams.mp4_1440;
    const direct1080 = streams.mp4_1080;
    const direct720 = streams.mp4_720;
    const direct480 = streams.mp4_480;
    const direct360 = streams.mp4_360;

    // Start screensaver suppression & silent-freeze heartbeat for LG OLED
    this.startPowerKeepAlive();
    this.startPlaybackHeartbeat();

    // Priority 1: Hardware-accelerated 4K VP9 / AV1 via Shaka Player (VP9 = 0.0% drop on LG C1)
    // Priority 2: Direct MP4 4K via native webOS Starfish pipeline (avoids 34-42% MSE H.264 drops)
    const vp9Url = streams.dash_webm;
    const av1Url = streams.dash_webm_av1;
    if ((vp9Url || av1Url) && window.shaka && shaka.Player.isBrowserSupported()) {
      this.playShaka(vp9Url || av1Url, 2160);
    } else if (!videoData.isLive && direct4K) {
      this.playDirect(direct4K, '4K 2160p');
    } else if (hlsUrl && window.Hls && Hls.isSupported()) {
      this.playHls(hlsUrl, videoData.isLive, null, 2160);
    } else if (direct4K) {
      this.playDirect(direct4K, '4K 2160p');
    } else if (direct1440) {
      this.playDirect(direct1440, '2K 1440p');
    } else if (direct1080) {
      this.playDirect(direct1080, '1080p FHD');
    } else if (direct720) {
      this.playDirect(direct720, '720p HD');
    } else if (direct480) {
      this.playDirect(direct480, '480p SD');
    } else if (direct360) {
      this.playDirect(direct360, '360p SD');
    } else if (hlsUrl) {
      this.playDirect(hlsUrl, 'Auto HLS');
    } else {
      this.app.showToast('Внимание: Видео недоступно или заблокировано правообладателем');
      const errSession = this.playbackSessionId;
      this.pendingCloseTimer = setTimeout(() => {
        if (errSession === this.playbackSessionId) this.close();
      }, 2500);
    }
  }

  cleanupEngines() {
    this.clearStallWatchdog();
    this._isCleaningUp = true;
    try {
      if (this.hls) {
        this.hls.destroy();
        this.hls = null;
      }
      if (this.shakaPlayer) {
        const oldShaka = this.shakaPlayer;
        this.shakaPlayer = null;
        try {
          const destroyRes = oldShaka.destroy();
          if (destroyRes && typeof destroyRes.then === 'function') {
            let guardTimer = null;
            const bounded = Promise.race([
              destroyRes.catch(() => {}),
              new Promise(res => { guardTimer = setTimeout(res, 2000); })
            ]).finally(() => {
              if (guardTimer) clearTimeout(guardTimer);
              if (this._shakaDestroyPromise === bounded) this._shakaDestroyPromise = null;
            });
            this._shakaDestroyPromise = bounded;
          }
        } catch (e) {}
      }
      if (this.video) {
        try {
          if (typeof this.video.pause === 'function') this.video.pause();
          if (typeof this.video.removeAttribute === 'function') this.video.removeAttribute('src');
          if (typeof this.video.load === 'function') this.video.load();
        } catch (e) {}
      }
    } finally {
      this._isCleaningUp = false;
    }
  }

  _getShakaCodecTag(codec) {
    const low = typeof codec === 'string' ? codec.toLowerCase() : '';
    if (low.includes('vp09') || low.includes('vp9')) return 'VP9';
    if (low.includes('av01')) return 'AV1';
    if (low.includes('hev1') || low.includes('hvc1')) return 'HEVC';
    return 'AV1';
  }

  async playShaka(manifestUrl, preferredHeight = 2160, resumeOverride = null) {
    this.cleanupEngines();
    const sessionId = this.playbackSessionId;
    const vidId = this.currentVideo ? this.currentVideo.id : null;
    const isLive = Boolean(this.currentVideo && this.currentVideo.isLive);
    const resumeTime = resumeOverride !== null ? resumeOverride : this.getValidResumeTime(vidId, isLive);
    this.pendingResumeTime = resumeTime;
    this._userPaused = false;

    if (this._shakaDestroyPromise) {
      await this._shakaDestroyPromise;
      if (sessionId !== this.playbackSessionId) return;
    }

    try {
      this.shakaPlayer = new shaka.Player(this.video);

      const lockQuality = preferredHeight !== -1;

      // Safe buffer & retry configuration for LG OLED C1 (avoid bufferBehind: 0 which evicts seeked GOPs!)
      // Start with high bandwidth estimate and ignore navigator.connection.downlink (10Mbps cap on webOS)
      // so initial segments load immediately at 4K before ABR is disabled.
      this.shakaPlayer.configure({
        abr: {
          enabled: true,
          defaultBandwidthEstimate: 100000000,
          useNetworkInformation: false
        },
        preferredVideoCodecs: ['vp09', 'vp9', 'av01'],
        streaming: {
          bufferingGoal: 12,
          rebufferingGoal: 2,
          bufferBehind: 15,
          stallEnabled: true,
          stallThreshold: 1.5,
          stallSkip: 0.25,
          retryParameters: {
            timeout: 15000,
            maxAttempts: 4,
            baseDelay: 500,
            backoffFactor: 1.5
          }
        }
      });

      // Handle async Shaka errors occurring after load (e.g. during post-resume segment download)
      this.shakaPlayer.addEventListener('error', (event) => {
        if (sessionId !== this.playbackSessionId) return;
        const err = event && event.detail ? event.detail : event;
        console.warn('[Player] Shaka async error:', err);
        this._shakaFailedForSession = true;
        const resumeAt = Math.floor(this.video.currentTime || this.pendingResumeTime || resumeTime || 0);
        const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
        const streams = this.currentVideo && this.currentVideo.streams ? this.currentVideo.streams : {};
        if (!isLive && streams.mp4_2160 && targetH >= 2160) {
          this.app.showToast('Переключение на прямой 4K поток...');
          this.playDirect(streams.mp4_2160, '4K 2160p', resumeAt);
        } else if (streams.hls && window.Hls && Hls.isSupported()) {
          this.app.showToast('Переключение на HLS поток...');
          this.playHls(streams.hls, isLive, resumeAt, targetH);
        }
      });

      // Guard against any unexpected adaptation away from locked resolution
      this.shakaPlayer.addEventListener('adaptation', () => {
        if (sessionId !== this.playbackSessionId || !this.shakaPlayer) return;
        const activeTracks = typeof this.shakaPlayer.getVariantTracks === 'function'
          ? this.shakaPlayer.getVariantTracks().filter(t => t.active && t.height)
          : [];
        const active = activeTracks[0];
        if (this.lockedLevelIndex === -1) {
          if (active && this.qualityBadgeEl) {
            this.qualityBadgeEl.textContent = active.height >= 2160 ? 'Авто (4K)' : `Авто (${active.height}p)`;
          }
          return;
        }
        const lockedLvl = this.availableLevels[this.lockedLevelIndex];
        if (lockedLvl && lockedLvl.shakaTrack && (!active || active.id !== lockedLvl.shakaTrack.id) && this._shakaRelockCount < 6) {
          this._shakaRelockCount++;
          try {
            this.shakaPlayer.configure({ abr: { enabled: false } });
            this.shakaPlayer.selectVariantTrack(lockedLvl.shakaTrack, false);
          } catch (e) {}
        }
      });

      // Handle relative BaseURL in VK DASH manifests (?expires=...)
      const manifestUrlObj = new URL(manifestUrl);
      this.shakaPlayer.getNetworkingEngine().registerRequestFilter((type, request) => {
        if (request.uris && request.uris[0] && request.uris[0].startsWith('?')) {
          request.uris[0] = manifestUrlObj.origin + manifestUrlObj.pathname + request.uris[0];
        }
      });

      // Load manifest directly at saved resumeTime with a hard 12s timeout so hung streams fall back instead of black-screening
      let loadTimer = null;
      await Promise.race([
        this.shakaPlayer.load(manifestUrl, resumeTime > 0 ? resumeTime : null).finally(() => {
          if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
        }),
        new Promise((_, reject) => {
          loadTimer = setTimeout(() => reject(new Error('Shaka load timeout (12s)')), 12000);
        })
      ]);
      if (sessionId !== this.playbackSessionId || !this.shakaPlayer) return;

      const loadedDur = this.getDuration();
      if (loadedDur > 0 && resumeTime >= loadedDur - 10) {
        this.pendingResumeTime = 0;
        try { this.video.currentTime = 0; } catch (e) {}
      }

      // Extract unique resolution tracks for quality modal (prefer VP9 over AV1 on LG C1, then higher bandwidth)
      const rawTracks = this.shakaPlayer.getVariantTracks();
      const heightMap = new Map();
      const isVp9Codec = (c) => typeof c === 'string' && (c.toLowerCase().includes('vp09') || c.toLowerCase().includes('vp9'));
      rawTracks.filter(t => t.videoCodec && t.height).forEach(t => {
        const existing = heightMap.get(t.height);
        if (!existing) {
          heightMap.set(t.height, t);
        } else {
          const tVp9 = isVp9Codec(t.videoCodec);
          const eVp9 = isVp9Codec(existing.videoCodec);
          if ((tVp9 && !eVp9) || (tVp9 === eVp9 && (t.bandwidth || 0) > (existing.bandwidth || 0))) {
            heightMap.set(t.height, t);
          }
        }
      });

      this.availableLevels = Array.from(heightMap.values()).map(t => ({
        height: t.height,
        width: t.width,
        bitrate: t.bandwidth,
        codec: t.videoCodec,
        shakaTrack: t
      })).sort((a, b) => b.height - a.height);

      if (!lockQuality) {
        this.shakaPlayer.configure({ abr: { enabled: true } });
        this.currentLevelIndex = -1;
        this.lockedLevelIndex = -1;
        this.preferredQualityHeight = -1;
        const activeTrack = rawTracks.find(t => t.active && t.height) || this.availableLevels[0] || null;
        const hLabel = activeTrack && activeTrack.height ? (activeTrack.height >= 2160 ? '4K' : `${activeTrack.height}p`) : '';
        this.qualityBadgeEl.textContent = hLabel ? `Авто (${hLabel})` : 'Auto';
      } else {
        // Select target quality (4K AV1 by default) and UNCONDITIONALLY disable ABR
        // even when Shaka already picked 4K during load(), so it never downgrades later.
        let targetIndex = this.availableLevels.findIndex(t => t.height === preferredHeight);
        if (targetIndex === -1) targetIndex = this.availableLevels.findIndex(t => t.height >= 2160);
        if (targetIndex === -1) targetIndex = 0;

        this.shakaPlayer.configure({ abr: { enabled: false } });
        const targetLvl = this.availableLevels[targetIndex];
        let activeCodecTag = 'AV1';
        if (targetLvl && targetLvl.shakaTrack) {
          if (!targetLvl.shakaTrack.active) {
            this.shakaPlayer.selectVariantTrack(targetLvl.shakaTrack, true);
          }
          this.currentLevelIndex = targetIndex;
          this.lockedLevelIndex = targetIndex;
          this.preferredQualityHeight = targetLvl.height;
          activeCodecTag = this._getShakaCodecTag(targetLvl.codec);
          const label = targetLvl.height >= 2160 ? `4K 2160p (${activeCodecTag})` : `${targetLvl.height}p (${activeCodecTag})`;
          this.qualityBadgeEl.textContent = label;
        }
      }

      if (resumeTime > 0) {
        if (Math.abs((this.video.currentTime || 0) - resumeTime) > 3) {
          this.applyResumePosition(resumeTime);
        }
        this.app.showToast(`▶ Продолжение с ${this.formatTime(resumeTime)}`);
      } else {
        const chosenLvl = this.availableLevels[this.currentLevelIndex] || this.availableLevels[0];
        const tag = this._getShakaCodecTag(chosenLvl && chosenLvl.codec);
        this.app.showToast(`⚡ 4K ${tag}`);
      }

      this.scheduleStallWatchdog(true);
      try {
        await this.video.play();
      } catch (playErr) {
        if (sessionId !== this.playbackSessionId || this._userPaused) return;
        // AbortError within the SAME active session (e.g. from selectVariantTrack buffer flush) -> retry once before fallback
        if (playErr && playErr.name === 'AbortError') {
          await new Promise(r => setTimeout(r, 250));
          if (sessionId !== this.playbackSessionId || this._userPaused) return;
          await this.video.play();
        } else {
          throw playErr;
        }
      }
      if (sessionId !== this.playbackSessionId) return;
      this.isPlaying = true;
      this.updatePlayBtn();
    } catch (err) {
      if (sessionId !== this.playbackSessionId || this._userPaused) return;
      console.warn('[Player] Shaka load/play failed, falling back:', err);
      this._shakaFailedForSession = true;
      this.cleanupEngines();
      const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
      const streams = this.currentVideo && this.currentVideo.streams ? this.currentVideo.streams : {};
      if (!isLive && streams.mp4_2160 && targetH >= 2160) {
        this.app.showToast('Переключение на прямой 4K поток...');
        this.playDirect(streams.mp4_2160, '4K 2160p', resumeTime);
      } else if (streams.hls) {
        this.app.showToast('Переключение на HLS поток...');
        this.playHls(streams.hls, isLive, resumeTime, targetH);
      }
    }
  }

  async playDirect(url, qualityLabel, resumeOverride = null) {
    this.cleanupEngines();
    const sessionId = this.playbackSessionId;
    const vidId = this.currentVideo ? this.currentVideo.id : null;
    const isLive = Boolean(this.currentVideo && this.currentVideo.isLive);
    const resumeTime = resumeOverride !== null ? resumeOverride : this.getValidResumeTime(vidId, isLive);
    this._userPaused = false;

    // Wait for any previous Shaka Player async destroy() to finish detaching before setting direct src
    if (this._shakaDestroyPromise) {
      await this._shakaDestroyPromise;
      if (sessionId !== this.playbackSessionId) return;
    }

    // Populate quality levels from direct MP4 streams so Quality Modal works cleanly
    const s = (this.currentVideo && this.currentVideo.streams) ? this.currentVideo.streams : {};
    const directCandidates = [
      { height: 2160, width: 3840, bitrate: 8000000, url: s.mp4_2160, label: '4K 2160p' },
      { height: 1440, width: 2560, bitrate: 4500000, url: s.mp4_1440, label: '2K 1440p' },
      { height: 1080, width: 1920, bitrate: 3000000, url: s.mp4_1080, label: '1080p FHD' },
      { height: 720,  width: 1280, bitrate: 1800000, url: s.mp4_720,  label: '720p HD' },
      { height: 480,  width: 852,  bitrate: 900000,  url: s.mp4_480,  label: '480p SD' },
      { height: 360,  width: 640,  bitrate: 600000,  url: s.mp4_360,  label: '360p SD' }
    ].filter(c => !!c.url);
    this.availableLevels = directCandidates;
    const matchedIdx = directCandidates.findIndex(c => c.url === url);
    if (matchedIdx !== -1) {
      this.currentLevelIndex = matchedIdx;
      this.lockedLevelIndex = matchedIdx;
      this.preferredQualityHeight = directCandidates[matchedIdx].height;
    } else if (directCandidates.length > 0) {
      this.currentLevelIndex = 0;
      this.lockedLevelIndex = 0;
    }

    this.video.src = url;
    this.qualityBadgeEl.textContent = qualityLabel;

    if (resumeTime > 0) {
      this.applyResumePosition(resumeTime);
      this.app.showToast(`▶ Продолжение с ${this.formatTime(resumeTime)}`);
    } else {
      this.pendingResumeTime = 0;
    }

    this.scheduleStallWatchdog(true);
    const onDirectPlayFail = (err) => {
      if (sessionId !== this.playbackSessionId || this._userPaused) return;
      console.warn('[Player] Direct play error, trying fallback:', err);
      const resumeAt = Math.floor(this.video.currentTime || this.pendingResumeTime || resumeTime || 0);
      if (!this._directFallbackAttempted && s.hls && window.Hls && Hls.isSupported()) {
        this._directFallbackAttempted = true;
        this.app.showToast('Переключение на HLS поток...');
        this.playHls(s.hls, isLive, resumeAt, this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160);
      } else {
        this.recoverExpiredStream(resumeAt);
      }
    };
    this.video.play().then(() => {
      if (sessionId !== this.playbackSessionId) return;
      this.isPlaying = true;
      this.updatePlayBtn();
      if (resumeTime <= 0) {
        this.app.showToast(`⚡ Воспроизведение: ${qualityLabel}`);
      }
    }).catch(err => {
      if (sessionId !== this.playbackSessionId || this._userPaused) return;
      if (err && err.name === 'AbortError') {
        setTimeout(() => {
          if (sessionId !== this.playbackSessionId || this._userPaused) return;
          this.video.play().then(() => {
            if (sessionId !== this.playbackSessionId) return;
            this.isPlaying = true;
            this.updatePlayBtn();
          }).catch(onDirectPlayFail);
        }, 250);
        return;
      }
      onDirectPlayFail(err);
    });
  }

  async playHls(url, isLive = false, resumeOverride = null, preferredHeight = 2160) {
    this.cleanupEngines();
    const sessionId = this.playbackSessionId;
    const vidId = this.currentVideo ? this.currentVideo.id : null;
    const liveFlag = Boolean(isLive || (this.currentVideo && this.currentVideo.isLive));
    const resumeTime = resumeOverride !== null ? resumeOverride : this.getValidResumeTime(vidId, liveFlag);
    this.pendingResumeTime = resumeTime;
    this.networkRetryCount = 0;
    this._hlsMediaErrorCount = 0;
    this._userPaused = false;

    // Wait for any previous Shaka Player async destroy() to finish detaching before attaching HLS MSE
    if (this._shakaDestroyPromise) {
      await this._shakaDestroyPromise;
      if (sessionId !== this.playbackSessionId) return;
    }

    // Configured for smooth 4K hardware playback and reliable resume on LG webOS 6.x
    this.hls = new Hls({
      enableWorker: true,
      lowLatencyMode: liveFlag,
      backBufferLength: 10,             // Keep 10s back buffer so seeked GOPs aren't evicted mid-decode
      maxBufferLength: 12,              // 12s forward buffer prevents post-resume starvation
      maxMaxBufferLength: 20,
      maxBufferSize: 40 * 1024 * 1024,  // 40MB RAM ceiling for 4K segments without choking
      maxBufferHole: 0.5,               // Skip tiny PTS gaps cleanly on seek/resume
      highBufferWatchdogPeriod: 2,      // Watchdog to prevent stalls
      nudgeMaxRetry: 8,                 // Fast audio/video sync recovery
      nudgeOffset: 0.2,
      startPosition: resumeTime > 0 ? resumeTime : -1,
      fragLoadingTimeOut: 20000,
      manifestLoadingTimeOut: 15000,
      fragLoadingMaxRetry: 6,
      levelLoadingTimeOut: 15000,
      xhrSetup: (xhr, url) => {
        // Prevent CORS preflight failures on VK CDN edge nodes
        xhr.withCredentials = false;
      }
    });

    this.hls.loadSource(url);
    this.hls.attachMedia(this.video);
    this.scheduleStallWatchdog(true);

    this.hls.on(Hls.Events.MANIFEST_PARSED, (event, data) => {
      if (sessionId !== this.playbackSessionId) return;
      this.availableLevels = data.levels || [];
      console.log(`[Player] HLS Levels found: ${this.availableLevels.length}`);

      // MANDATORY REQUIREMENT: Default to the MAXIMUM resolution available up to 4K (unless Auto -1 was chosen)
      if (preferredHeight === -1) {
        this.hls.startLevel = -1;
        this.hls.currentLevel = -1;
        this.hls.nextLevel = -1;
        this.hls.loadLevel = -1;
        this.currentLevelIndex = -1;
        this.lockedLevelIndex = -1;
        this.preferredQualityHeight = -1;
        this.qualityBadgeEl.textContent = 'Auto';
      } else {
        let targetIndex = -1;
        let exactBestBitrate = -1;
        let highestIndex = -1;
        let maxHeight = 0;
        let maxBitrate = -1;

        for (let i = 0; i < this.availableLevels.length; i++) {
          const lvl = this.availableLevels[i];
          const h = lvl.height || 0;
          const bw = lvl.bitrate || 0;
          if (preferredHeight > 0 && h === preferredHeight && bw > exactBestBitrate) {
            exactBestBitrate = bw;
            targetIndex = i;
          }
          if (h > maxHeight || (h === maxHeight && bw > maxBitrate)) {
            maxHeight = h;
            maxBitrate = bw;
            highestIndex = i;
          }
        }
        if (targetIndex === -1) targetIndex = highestIndex;
        if (targetIndex === -1 && this.availableLevels.length > 0) {
          targetIndex = this.availableLevels.length - 1;
        }

        if (targetIndex !== -1) {
          // Lock start/current/next/load level BEFORE playback starts to hold 4K steadily
          this.hls.startLevel = targetIndex;
          this.hls.currentLevel = targetIndex;
          this.hls.nextLevel = targetIndex;
          this.hls.loadLevel = targetIndex;
          this.currentLevelIndex = targetIndex;
          this.lockedLevelIndex = targetIndex;
          const chosenLvl = this.availableLevels[targetIndex];
          if (chosenLvl && chosenLvl.height) this.preferredQualityHeight = chosenLvl.height;
          const label = chosenLvl.height >= 2160 ? '4K 2160p' : (chosenLvl.height ? `${chosenLvl.height}p` : 'MAX');
          this.qualityBadgeEl.textContent = label;
        } else {
          this.qualityBadgeEl.textContent = 'Auto HD';
        }
      }

      if (resumeTime > 0) {
        this.applyResumePosition(resumeTime);
        this.app.showToast(`▶ Продолжение с ${this.formatTime(resumeTime)}`);
      } else {
        this.app.showToast(`⚡ Максимальное качество: ${this.qualityBadgeEl.textContent}`);
      }

      this.scheduleStallWatchdog(true);
      const onHlsPlayFail = (e) => {
        if (sessionId !== this.playbackSessionId || this._userPaused) return;
        console.warn('[Player] HLS play promise error, trying recovery:', e);
        this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || resumeTime || 0));
      };
      this.video.play().then(() => {
        if (sessionId !== this.playbackSessionId) return;
        this.isPlaying = true;
        this.updatePlayBtn();
      }).catch(e => {
        if (sessionId !== this.playbackSessionId || this._userPaused) return;
        if (e && e.name === 'AbortError') {
          setTimeout(() => {
            if (sessionId !== this.playbackSessionId || this._userPaused) return;
            this.video.play().then(() => {
              if (sessionId !== this.playbackSessionId) return;
              this.isPlaying = true;
              this.updatePlayBtn();
            }).catch(onHlsPlayFail);
          }, 250);
          return;
        }
        onHlsPlayFail(e);
      });
    });

    // Auto-select AAC stereo/multichannel track if multiple audio tracks are present
    this.hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (event, data) => {
      if (data.audioTracks && data.audioTracks.length > 1) {
        // Find best AAC track
        const aacIdx = data.audioTracks.findIndex(t => !t.codec || t.codec.includes('mp4a'));
        if (aacIdx !== -1) {
          this.hls.audioTrack = aacIdx;
        }
      }
    });

    this.hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
      if (sessionId !== this.playbackSessionId || !this.hls) return;
      const lvl = this.availableLevels[data.level];
      if (this.lockedLevelIndex === -1) {
        if (lvl && this.qualityBadgeEl) {
          const hLabel = lvl.height >= 2160 ? '4K' : (lvl.height ? `${lvl.height}p` : '');
          this.qualityBadgeEl.textContent = hLabel ? `Авто (${hLabel})` : 'Auto';
        }
        return;
      }
      // hls.js error-controller resets loadLevel = -1 (Auto) on transient errors; restore the locked 4K level
      if (data.level !== this.lockedLevelIndex) {
        const now = Date.now();
        if (now - (this._lastHlsRelockMs || 0) > 30000) {
          this._hlsRelockCount = 0;
        }
        if (this.hls.autoLevelEnabled && this._hlsRelockCount < 4) {
          this._hlsRelockCount++;
          this._lastHlsRelockMs = now;
          this.hls.currentLevel = this.lockedLevelIndex;
          this.hls.nextLevel = this.lockedLevelIndex;
          this.hls.loadLevel = this.lockedLevelIndex;
          const lockedLvl = this.availableLevels[this.lockedLevelIndex];
          if (lockedLvl && this.qualityBadgeEl) {
            this.qualityBadgeEl.textContent = lockedLvl.height >= 2160 ? '4K 2160p' : (lockedLvl.height ? `${lockedLvl.height}p` : 'MAX');
          }
          return;
        }
      }
      if (lvl && this.qualityBadgeEl) {
        const label = lvl.height >= 2160 ? '4K 2160p' : (lvl.height ? `${lvl.height}p` : 'MAX');
        this.qualityBadgeEl.textContent = label;
      }
    });

    this.hls.on(Hls.Events.ERROR, (event, data) => {
      if (sessionId !== this.playbackSessionId) return;
      console.warn('[Player] Hls Error:', data.type, data.details, 'fatal:', data.fatal);

      // Handle non-fatal buffer stalls that frequently happen after seeking on Chromium 79
      if (!data.fatal) {
        if ((data.details === 'bufferStalledError' || data.details === 'bufferNudgeOnStall') && this.video && !this.video.paused) {
          const now = Date.now();
          if (now - (this.lastStallNudgeAt || 0) > 2500) {
            this.lastStallNudgeAt = now;
            const pos = this.video.currentTime || this.pendingResumeTime || 0;
            const dur = this.getDuration();
            if (!dur || pos + 0.25 < dur) {
              try {
                this.video.currentTime = pos + 0.2;
                if (this.hls) this.hls.startLoad(pos + 0.2);
              } catch (e) {}
            }
          }
        }
        return;
      }

      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          // HTTP 403/410 means VK CDN signed URL expired (e.g. after long pause) -> refresh URLs
          if (data.response && (data.response.code === 403 || data.response.code === 410)) {
            this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
            return;
          }
          this.networkRetryCount = (this.networkRetryCount || 0) + 1;
          if (this.networkRetryCount <= 5) {
            const delay = Math.min(1000 * Math.pow(1.5, this.networkRetryCount), 6000);
            const retryPos = this.video.currentTime || this.pendingResumeTime || -1;
            this.app.showToast(`Восстановление соединения (${this.networkRetryCount}/5)...`);
            setTimeout(() => {
              if (this.hls && sessionId === this.playbackSessionId) {
                this.hls.startLoad(retryPos > 0 ? retryPos : -1);
              }
            }, delay);
          } else {
            this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
          }
          break;
        case Hls.ErrorTypes.MEDIA_ERROR:
          this._hlsMediaErrorCount = (this._hlsMediaErrorCount || 0) + 1;
          if (this._hlsMediaErrorCount === 1) {
            this.hls.recoverMediaError();
          } else if (this._hlsMediaErrorCount === 2) {
            if (typeof this.hls.swapAudioCodec === 'function') {
              try { this.hls.swapAudioCodec(); } catch (e) {}
            }
            this.hls.recoverMediaError();
          } else {
            this.hls.destroy();
            this.hls = null;
            this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
          }
          break;
        default:
          this.hls.destroy();
          this.hls = null;
          this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
          break;
      }
    });
  }

  togglePlay() {
    if (this.video.paused) {
      if (this.video.error) {
        this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
        return;
      }
      // If buffer was evicted during a long pause, kick-start fragment loading on HLS
      if (this.hls && (!this.video.buffered || this.video.buffered.length === 0)) {
        try {
          this.hls.startLoad(this.video.currentTime || -1);
        } catch (e) {}
      }
      this._userPaused = false;
      this.scheduleStallWatchdog(true);
      this.video.play().then(() => {
        this.isPlaying = true;
        this.updatePlayBtn();
        this.wakeOSD(3000);
        this.app.showToast('▶ Воспроизведение');
      }).catch(err => {
        console.warn('[Player] play error, trying stream recovery:', err);
        this.recoverExpiredStream(Math.floor(this.video.currentTime || this.pendingResumeTime || 0));
      });
    } else {
      this._userPaused = true;
      this.clearStallWatchdog();
      this.video.pause();
      this.isPlaying = false;
      this.updatePlayBtn();
      this._flushWatchProgress();
      this.wakeOSD(4500); // Display controls cleanly for 4.5s on pause, then auto-fade
      if (this.app.nav && this.playBtn) {
        this.app.nav.setFocus(this.playBtn);
      }
      this.app.showToast('⏸ Пауза');
    }
  }

  _closeWatchSegment(posSec) {
    if (this._watchSegStart === null || this._watchSegStart === undefined) return;
    const endSec = Math.max(0, Math.floor(Number(posSec) || 0));
    const startSec = Math.max(0, Math.floor(Number(this._watchSegStart) || 0));
    this._watchSegStart = null;
    if (endSec > startSec) {
      if (!Array.isArray(this._watchSegList)) this._watchSegList = [];
      const prev = this._watchSegList[this._watchSegList.length - 1];
      if (prev && startSec <= prev.end + 2 && endSec >= prev.end) {
        prev.end = endSec;
      } else {
        this._watchSegList.push({ start: startSec, end: endSec });
      }
    }
  }

  _flushServerWatchSegments(posSec) {
    if (!this.currentVideo || this.currentVideo.isLive) return;
    this._closeWatchSegment(posSec);
    if (!Array.isArray(this._watchSegList) || this._watchSegList.length === 0) return;

    const sendable = [];
    const remaining = [];
    for (const seg of this._watchSegList) {
      if (seg.end - seg.start >= 30) sendable.push(seg);
      else remaining.push(seg);
    }
    this._watchSegList = remaining;

    if (sendable.length > 0 && this.app && this.app.api && typeof this.app.api.reportWatchSegments === 'function') {
      this.app.api.reportWatchSegments(
        this.currentVideo.id,
        sendable,
        this.currentVideo.trackCode || ''
      );
    }
  }

  _flushWatchProgress() {
    if (!this.currentVideo || !this.video || (this.currentVideo && this.currentVideo.isLive)) return;
    if (this.pendingResumeTime > 0) return;
    const cur = this.video.currentTime || 0;
    const dur = this.getDuration();
    if (cur > 5 && dur > 10 && this.app && typeof this.app.saveWatchProgress === 'function') {
      this.app.saveWatchProgress(this.currentVideo.id, cur, dur);
      this._lastProgressSaveMs = Date.now();
    }
  }

  wakeOSD(duration = 4500) {
    this.osd.classList.remove('hidden');
    if (!this.isSeeking && !this.seekCommitTimer) {
      this.osd.classList.remove('seeking');
    }
    clearTimeout(this.osdTimeout);
    if (duration > 0) {
      this.osdTimeout = setTimeout(() => {
        this.osd.classList.add('hidden');
      }, duration);
    }
  }

  cancelSeek() {
    clearTimeout(this.seekCommitTimer);
    this.seekCommitTimer = null;
    clearTimeout(this.seekSafetyTimer);
    this.seekSafetyTimer = null;
    this.isSeeking = false;
    this.seekStreak = 0;
    if (this.seekBubble) this.seekBubble.style.display = 'none';
    if (this.osd) this.osd.classList.remove('seeking');
    if (this.video) {
      const dur = this.getDuration();
      if (dur > 0) this._updateSeekPreviewUI(this.video.currentTime || 0, dur);
    }
  }

  hideOSD() {
    clearTimeout(this.osdTimeout);
    this._lastHideOsdMs = Date.now();
    const hadPendingSeek = Boolean(this.seekCommitTimer || this.isSeeking);
    this.cancelSeek();
    if (hadPendingSeek && this.osd) this.osd.classList.remove('seeking');
    this.osd.classList.add('hidden');
  }

  updatePlayBtn() {
    if (this.video.paused) {
      this.playBtnIcon.innerHTML = '<path d="M8 5v14l11-7z"/>';
      if (this.playBtnText) this.playBtnText.textContent = 'Воспроизвести';
    } else {
      this.playBtnIcon.innerHTML = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
      if (this.playBtnText) this.playBtnText.textContent = 'Пауза';
    }
  }

  seekBy(seconds) {
    this.seekAccelerated(seconds > 0 ? 1 : -1);
  }

  _updateSpeedButtonLabel(speed) {
    const speedBtn = typeof document !== 'undefined' ? document.getElementById('btn-speed') : null;
    if (!speedBtn || typeof speedBtn.querySelector !== 'function') return;
    const labelSpan = speedBtn.querySelector('span');
    if (labelSpan) {
      labelSpan.textContent = (speed && Math.abs(speed - 1.0) > 0.01) ? `Скорость · ${speed}x` : 'Скорость';
    }
  }

  _updateLiveControlsState(isLive) {
    if (typeof document === 'undefined') return;
    const toggleVis = (id, show) => {
      const el = document.getElementById(id);
      if (el && el.style) el.style.display = show ? '' : 'none';
    };
    toggleVis('btn-rewind', !isLive);
    toggleVis('btn-forward', !isLive);
    toggleVis('btn-speed', !isLive);
    const track = document.getElementById('progress-track');
    if (track && track.classList) {
      if (isLive) track.classList.remove('focusable');
      else track.classList.add('focusable');
    }
  }

  setSpeed(speed) {
    this.video.playbackRate = speed;
    this._updateSpeedButtonLabel(speed);
    this.app.showToast(`Скорость: ${speed}x`);
    this.wakeOSD();
  }

  setQuality(levelIndex) {
    this.currentLevelIndex = levelIndex;
    this.lockedLevelIndex = levelIndex;
    this._hlsRelockCount = 0;
    this._shakaRelockCount = 0;
    if (levelIndex === -1) {
      this.preferredQualityHeight = -1;
    } else {
      const chosen = this.availableLevels[levelIndex];
      if (chosen && chosen.height) this.preferredQualityHeight = chosen.height;
    }

    if (this.shakaPlayer) {
      if (levelIndex === -1) {
        this.shakaPlayer.configure({ abr: { enabled: true } });
        this.qualityBadgeEl.textContent = 'Auto';
        this.app.showToast('Качество: Авто');
      } else {
        this.shakaPlayer.configure({ abr: { enabled: false } });
        const lvl = this.availableLevels[levelIndex];
        if (lvl && lvl.shakaTrack) {
          this.shakaPlayer.selectVariantTrack(lvl.shakaTrack, true);
          const is4k = lvl.height >= 2160;
          const tag = this._getShakaCodecTag(lvl.codec);
          const label = is4k ? `4K 2160p (${tag})` : `${lvl.height}p (${tag})`;
          this.qualityBadgeEl.textContent = label;
          this.app.showToast(`Качество: ${label}`);
        }
      }
    } else if (this.hls) {
      this.hls.currentLevel = levelIndex;
      this.hls.nextLevel = levelIndex;
      this.hls.loadLevel = levelIndex;
      if (levelIndex === -1) {
        this.qualityBadgeEl.textContent = 'Auto';
        this.app.showToast('Качество: Авто');
      } else {
        const lvl = this.availableLevels[levelIndex];
        const label = lvl.height >= 2160 ? '4K 2160p' : (lvl.height ? `${lvl.height}p` : 'MAX');
        this.qualityBadgeEl.textContent = label;
        this.app.showToast(`Качество: ${label}`);
      }
    } else if (this.currentVideo && this.currentVideo.streams) {
      const curPos = Math.floor(this.video.currentTime || this.pendingResumeTime || 0);
      if (levelIndex === -1) {
        if (this.currentVideo.streams.hls && window.Hls && Hls.isSupported()) {
          this.playHls(this.currentVideo.streams.hls, Boolean(this.currentVideo.isLive), curPos, -1);
        }
      } else {
        const lvl = this.availableLevels[levelIndex];
        if (lvl && lvl.url) {
          const label = lvl.label || (lvl.height >= 2160 ? '4K 2160p' : `${lvl.height}p`);
          this.playDirect(lvl.url, label, curPos);
        }
      }
    }
    this.wakeOSD();
  }

  onTimeUpdate() {
    if (this.isSeeking) return;

    if (this.currentVideo && this.currentVideo.isLive) {
      this.timeCurrentEl.textContent = '🔴 LIVE';
      this.timeTotalEl.textContent = 'В ЭФИРЕ';
      if (this.timeRemainingEl) this.timeRemainingEl.textContent = '';
      this.progressBar.style.width = '100%';
      this.thumb.style.left = '100%';
      return;
    }

    const cur = this.video.currentTime || 0;
    const dur = this.getDuration() || 1;
    const remainingSec = Math.max(0, dur - cur);

    // Progress actually moved -> clear buffering spinner & stall watchdog
    if (Math.abs(cur - (this.lastProgressTime || 0)) > 0.2) {
      this.lastProgressTime = cur;
      this.showBuffering(false);
      this.clearStallWatchdog();
      this.stallRecoveryAttempts = 0;
    }

    const pct = Math.max(0, Math.min(100, (cur / dur) * 100));

    this.progressBar.style.width = `${pct}%`;
    this.thumb.style.left = `${pct}%`;
    this.timeCurrentEl.textContent = this.formatTime(cur);
    this.timeTotalEl.textContent = this.formatTime(dur);
    if (this.timeRemainingEl) {
      this.timeRemainingEl.textContent = dur > 1 ? `(-${this.formatTime(remainingSec)})` : '';
    }

    // Buffer track
    if (this.video.buffered && this.video.buffered.length > 0) {
      const end = this.video.buffered.end(this.video.buffered.length - 1);
      const bufPct = (end / dur) * 100;
      this.bufferedBar.style.width = `${Math.min(100, bufPct)}%`;
    }

    // Monitor dropped frames in 4K
    if (!this.dropToastShown && this.video.webkitDecodedFrameCount > 150) {
      const dropped = this.video.webkitDroppedFrameCount || 0;
      const decoded = this.video.webkitDecodedFrameCount || 1;
      if (dropped / (decoded + dropped) > 0.22) {
        this.dropToastShown = true;
        this.app.showToast('💡 Совет: В меню Качество выберите 2K (1440p) для 60 fps без пропуска кадров');
      }
    }

    // Protect saved resume position from being overwritten by early pre-seek timeupdate frames
    if (this.pendingResumeTime > 0) {
      if (Math.abs(cur - this.pendingResumeTime) <= 10) {
        this.pendingResumeTime = 0;
      } else {
        return;
      }
    }

    // Periodically save watch progress & sync playback to VK Server
    if (this.currentVideo && cur > 5 && dur > 10) {
      if (this._watchSegStart === null && !this.video.paused) {
        this._watchSegStart = Math.max(0, Math.floor(cur));
      }
      if (!this._serverHistoryReported && this._watchSegStart !== null && (cur - this._watchSegStart >= 5 || cur >= 10)) {
        this._serverHistoryReported = true;
        if (this.app && this.app.api && typeof this.app.api.reportVideoStarted === 'function') {
          this.app.api.reportVideoStarted(this.currentVideo.id);
        }
      }
      const nowMs = Date.now();
      if (!this._lastProgressSaveMs || (nowMs - this._lastProgressSaveMs >= 5000)) {
        this._lastProgressSaveMs = nowMs;
        this.app.saveWatchProgress(this.currentVideo.id, cur, dur);
      }
    }

    // Automatically skip sponsor/ad integrations parsed from description timecodes
    if (this.pendingResumeTime === 0 && this.sponsorSegments && this.sponsorSegments.length > 0) {
      this.checkSponsorAutoSkip(cur, dur);
    }
  }

  /**
   * Parse timecodes / chapters from VK video description and detect ad integration intervals
   */
  parseSponsorSegments(description, totalDuration = 0) {
    if (!description || typeof description !== 'string') return [];

    const lines = description.split(/\r?\n/);
    const chapters = [];
    const sponsorBrandHints = new Set();

    const toSeconds = (tsStr) => {
      const parts = tsStr.split(':').map(n => parseInt(n, 10));
      if (parts.some(isNaN)) return -1;
      if (parts.length === 2) {
        const [m, s] = parts;
        if (s >= 60 || m < 0 || s < 0) return -1;
        return m * 60 + s;
      }
      if (parts.length === 3) {
        const [h, m, s] = parts;
        if (m >= 60 || s >= 60 || h < 0 || m < 0 || s < 0) return -1;
        return h * 3600 + m * 60 + s;
      }
      return -1;
    };

    // Pass 1: Extract explicit capitalized/quoted brand hints near "erid:" / "Реклама." blocks
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (/\berid\s*:/i.test(line) || /^реклама(?=$|[\s.,:])/i.test(line)) {
        const contextChunk = [lines[i - 1] || '', line].join(' ');
        const cleanTokens = contextChunk
          .replace(/https?:\/\/\S+/gi, ' ')
          .replace(/\berid\s*:\s*\S+/gi, ' ')
          .match(/[A-ZА-ЯЁ][A-Za-zА-Яа-яЁё0-9\-]{3,}/g) || [];
        const stopTokens = new Set(['реклама', 'рекламодатель', 'продавец', 'место', 'регистрации', 'москва', 'россия', 'подробнее', 'узнать', 'заказать', 'программа', 'социальная', 'приоритеты', 'область', 'город', 'улица', 'ленинградская', 'россии']);
        for (const tok of cleanTokens) {
          const low = tok.toLowerCase();
          if (!stopTokens.has(low) && !/^\d+$/.test(low) && low.length >= 4) {
            sponsorBrandHints.add(low);
          }
        }
      }
    }

    // Pass 2: Extract structured chapter timecodes
    const leadingTsRe = /^\s*[\[\(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\]\)]?(?:[\s\-–—:.|•]+(.*))?$/;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      // Ignore event schedule lines with calendar dates (e.g. "20.12.2026 | 19:00 | КЗ Москва")
      if (/\b\d{1,2}\.\d{2}\.\d{4}\b/.test(line)) continue;

      const m = line.match(leadingTsRe);
      if (!m) continue;
      const sec = toSeconds(m[1]);
      if (sec < 0) continue;
      const label = (m[2] || '').trim();
      if (!label) continue;

      // Avoid duplicates or out-of-order noise
      if (chapters.length === 0 || sec > chapters[chapters.length - 1].start) {
        chapters.push({ start: sec, label });
      }
    }

    // Require at least 2 structured chapters so standalone numbers aren't misread
    if (chapters.length < 2) return [];

    const dur = Number(totalDuration) > 0 ? Number(totalDuration) : (chapters[chapters.length - 1].start + 120);
    // Avoid generic words like "партнёрство" (topic in tech/news); match explicit ad/promo/self-promo markers cleanly
    const directAdRegex = /(реклам|интеграц|спонсор\w*|партн[её]р(?:ский|ная|ы)?\s+(?:выпуск|блок|интеграц|материал|рубрик)|промокод|\berid\b|подписк[ау]\s+на\s+|наш\s+(?:мерч|магазин)|при\s+поддержке|спецпроект|\bsponsor\w*|\bad\b|\bpromo\b)/i;

    const rawAdSegments = [];
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const nextStart = (i + 1 < chapters.length) ? chapters[i + 1].start : dur;
      let end = Math.min(nextStart, dur);
      const segLen = end - ch.start;

      // Safety bounds: genuine ad integrations last between 8s and 420s (7 min)
      if (segLen < 8 || segLen > 420) continue;
      if (dur > 10 && end >= dur - 1.5) {
        end = Math.max(ch.start, dur - 1);
      }

      let isAd = directAdRegex.test(ch.label);
      if (!isAd && sponsorBrandHints.size > 0 && chapters.length >= 3) {
        const labelLow = ch.label.toLowerCase();
        // Match explicit sponsor brand mention if chapter isn't huge
        if (segLen <= 240) {
          for (const brand of sponsorBrandHints) {
            if (brand.length >= 5 && labelLow.includes(brand)) {
              isAd = true;
              break;
            }
          }
        }
      }

      if (isAd && end > ch.start + 6) {
        rawAdSegments.push({
          id: `${ch.start}_${end}`,
          start: ch.start,
          end: end,
          label: ch.label
        });
      }
    }

    // Merge contiguous ad segments
    const merged = [];
    for (const seg of rawAdSegments) {
      const prev = merged[merged.length - 1];
      if (prev && seg.start - prev.end <= 2) {
        prev.end = seg.end;
        prev.id = `${prev.start}_${prev.end}`;
      } else {
        merged.push({ ...seg });
      }
    }
    return merged;
  }

  renderSponsorMarkers() {
    const track = document.getElementById('progress-track');
    if (!track) return;
    if (typeof track.querySelectorAll === 'function') {
      track.querySelectorAll('.progress-sponsor-marker').forEach(el => el.remove && el.remove());
    }
    const dur = this.getDuration();
    if (!dur || dur <= 0 || !this.sponsorSegments || this.sponsorSegments.length === 0) return;
    for (const seg of this.sponsorSegments) {
      const marker = document.createElement('div');
      marker.className = 'progress-sponsor-marker';
      const leftPct = Math.max(0, Math.min(100, (seg.start / dur) * 100));
      const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((seg.end - seg.start) / dur) * 100));
      marker.style.left = `${leftPct}%`;
      marker.style.width = `${widthPct}%`;
      track.appendChild(marker);
    }
  }

  checkSponsorAutoSkip(curTime, totalDuration = 0) {
    if (!this.video || !this.sponsorSegments || this.sponsorSegments.length === 0) return false;
    const dur = totalDuration || this.getDuration() || 0;
    for (const seg of this.sponsorSegments) {
      if (this.skippedSponsorIds && this.skippedSponsorIds.has(seg.id)) continue;
      if (curTime >= seg.start && curTime < seg.end - 1.5) {
        if (this.skippedSponsorIds) this.skippedSponsorIds.add(seg.id);
        this._closeWatchSegment(curTime);
        const target = dur > 1 ? Math.max(0, Math.min(dur - 0.5, seg.end)) : seg.end;
        this.lastProgressTime = target;
        try {
          this.video.currentTime = target;
          if (this.hls && typeof this.hls.startLoad === 'function' && !this._isTimeBuffered(target)) {
            this.hls.startLoad(target);
          }
        } catch (e) {}
        if (dur > 0) this._updateSeekPreviewUI(target, dur);
        const skippedSec = Math.max(1, Math.round(seg.end - seg.start));
        if (this.app && typeof this.app.showToast === 'function') {
          this.app.showToast(`⏭ Пропущена интеграция (${this.formatTime(skippedSec)})`);
        }
        return true;
      }
    }
    return false;
  }

  showBuffering(show) {
    this.bufferingEl.style.display = show ? 'block' : 'none';
  }

  onEnded() {
    this.clearStallWatchdog();
    this.pendingResumeTime = 0;
    this._flushWatchProgress();
    this.isPlaying = false;
    this.updatePlayBtn();
    this.wakeOSD();
    this.app.showToast('Видео завершено');
  }

  onError(e) {
    if (this._isCleaningUp || !this.currentVideo) return;
    const hasSrc = Boolean(this.video && (this.video.src || (typeof this.video.getAttribute === 'function' && this.video.getAttribute('src'))));
    if (!hasSrc && !this.shakaPlayer && !this.hls) return;
    console.error('[Player] Video element error:', e);
    if (!this.shakaPlayer && !this.hls) {
      this.showBuffering(false);
      this.clearStallWatchdog();
      const resumeAt = Math.floor(this.video.currentTime || this.pendingResumeTime || 0);
      if (!this._directFallbackAttempted && this.currentVideo.streams && this.currentVideo.streams.hls && window.Hls && Hls.isSupported()) {
        this._directFallbackAttempted = true;
        const targetH = this.preferredQualityHeight !== undefined ? this.preferredQualityHeight : 2160;
        this.app.showToast('Переключение на HLS поток...');
        this.playHls(this.currentVideo.streams.hls, Boolean(this.currentVideo.isLive), resumeAt, targetH);
      } else {
        this.recoverExpiredStream(resumeAt);
      }
    }
  }

  formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const s = Math.floor(seconds);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) {
      return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  /**
   * LG OLED Screensaver Keep-Alive
   */
  startPowerKeepAlive() {
    this.stopPowerKeepAlive();
    // Periodically send keep-alive signal to webOS power manager
    this.keepAliveInterval = setInterval(() => {
      if (window.webOS && window.webOS.service) {
        try {
          window.webOS.service.request('luna://com.webos.service.tvpower/power', {
            method: 'powerOffByTimer',
            parameters: { reset: true }
          });
        } catch (e) {}
      }
    }, 30000);
  }

  stopPowerKeepAlive() {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  close() {
    this.playbackSessionId++;
    this._flushWatchProgress();
    this._flushServerWatchSegments(this.video ? (this.video.currentTime || 0) : 0);
    const closedVideoId = this.currentVideo ? this.currentVideo.id : null;
    this.stopPowerKeepAlive();
    this.stopPlaybackHeartbeat();
    this._isRecoveringStream = false;
    clearTimeout(this.pendingCloseTimer);
    this.pendingCloseTimer = null;
    clearTimeout(this.osdTimeout);
    clearTimeout(this.seekCommitTimer);
    clearTimeout(this.seekSafetyTimer);
    this.seekCommitTimer = null;
    this.seekSafetyTimer = null;
    this.isSeeking = false;
    this.pendingResumeTime = 0;
    this.stallRecoveryAttempts = 0;
    this.showBuffering(false);
    if (this.osd) this.osd.classList.remove('seeking');
    if (this.seekBubble) this.seekBubble.style.display = 'none';
    this.cleanupEngines();
    this.video.pause();
    try {
      this.video.playbackRate = 1.0;
    } catch (e) {}
    this.video.removeAttribute('src');
    this.video.load();
    this.container.style.display = 'none';

    // Restore #app visibility when exiting player
    const appEl = document.getElementById('app');
    if (appEl) appEl.style.display = 'flex';

    this.isPlaying = false;
    this.currentVideo = null;
    this.sponsorSegments = [];
    this.skippedSponsorIds = new Set();
    this.renderSponsorMarkers();

    if (closedVideoId && this.app && typeof this.app.refreshCardProgress === 'function') {
      this.app.refreshCardProgress(closedVideoId);
    }

    const mainEl = document.getElementById('main-content');
    const returnEl = this.lastReturnFocusEl;
    this.lastReturnFocusEl = null;
    if (returnEl && mainEl && mainEl.contains(returnEl) && this.app.nav) {
      this.app.nav.setFocus(returnEl);
    } else {
      this.app.focusCurrentSection();
    }
  }
}

if (typeof window !== 'undefined') window.VideoPlayer = VideoPlayer;
if (typeof globalThis !== 'undefined') globalThis.VideoPlayer = VideoPlayer;

