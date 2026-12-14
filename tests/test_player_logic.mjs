import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMockEnvironment, MockElement } from './mock_dom.mjs';

const { root, win, doc, elements } = setupMockEnvironment();

// Mock Hls class
class MockHls {
  static isSupported() { return true; }
  static Events = {
    MANIFEST_PARSED: 'manifestParsed',
    LEVEL_SWITCHED: 'levelSwitched',
    AUDIO_TRACKS_UPDATED: 'audioTracksUpdated',
    ERROR: 'error'
  };
  static ErrorTypes = {
    NETWORK_ERROR: 'networkError',
    MEDIA_ERROR: 'mediaError'
  };

  constructor(cfg) {
    this.cfg = cfg;
    this.handlers = {};
    this.startLevel = -1;
    this.currentLevel = -1;
    this.levels = [];
  }

  loadSource(url) { this.url = url; }
  attachMedia(media) { this.media = media; }
  on(evt, handler) { this.handlers[evt] = handler; }
  trigger(evt, data) { if (this.handlers[evt]) this.handlers[evt](evt, data); }
  destroy() { this.destroyed = true; }
}

globalThis.Hls = MockHls;
win.Hls = MockHls;

// Mock HTMLVideoElement
const videoEl = new MockElement('video', 'native-player');
videoEl.play = async () => {};
videoEl.pause = () => {};
videoEl.currentTime = 0;
videoEl.duration = 1000;
videoEl.paused = false;
elements.set('native-player', videoEl);

// Setup UI elements needed by VideoPlayer
elements.set('player-container', new MockElement('div', 'player-container'));
elements.set('player-osd', new MockElement('div', 'player-osd'));
elements.set('osd-video-title', new MockElement('div', 'osd-video-title'));
elements.set('osd-video-channel', new MockElement('div', 'osd-video-channel'));
elements.set('osd-active-quality', new MockElement('div', 'osd-active-quality'));
elements.set('osd-buffering', new MockElement('div', 'osd-buffering'));
elements.set('progress-played', new MockElement('div', 'progress-played'));
elements.set('progress-buffered', new MockElement('div', 'progress-buffered'));
elements.set('progress-thumb', new MockElement('div', 'progress-thumb'));
elements.set('time-current', new MockElement('div', 'time-current'));
elements.set('time-total', new MockElement('div', 'time-total'));
elements.set('time-remaining', new MockElement('span', 'time-remaining'));
elements.set('play-btn-icon', new MockElement('div', 'play-btn-icon'));
elements.set('seek-bubble', new MockElement('div', 'seek-bubble'));
elements.set('seek-bubble-text', new MockElement('span', 'seek-bubble-text'));
elements.set('seek-bubble-icon', new MockElement('span', 'seek-bubble-icon'));

await import('../src/js/player.js');
const VideoPlayer = globalThis.VideoPlayer;

// Mock App Container
class MockApp {
  constructor() {
    this.history = [];
    this.watchProgress = {};
    this.toasts = [];
  }
  addToHistory(v) { this.history.push(v); }
  showToast(msg) { this.toasts.push(msg); }
  saveWatchProgress(id, cur, dur) {
    this.watchProgress[id] = { currentTime: cur, duration: dur, percent: Math.round((cur/dur)*100) };
  }
  getSavedPosition(id) {
    return this.watchProgress[id]?.currentTime || 0;
  }
  focusCurrentSection() {}
}

test('VideoPlayer - HLS Level Sorting forces 4K 2160p by Default', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  player.loadAndPlay({
    id: '-100_100',
    title: 'Тест 4K',
    streams: { hls: 'https://cdn.vk.com/test.m3u8' }
  });

  assert.ok(player.hls, 'Hls instance created');

  // Simulate Manifest Parsed with multiple qualities up to 4K
  const mockLevels = [
    { height: 360, width: 640 },
    { height: 720, width: 1280 },
    { height: 1080, width: 1920 },
    { height: 1440, width: 2560 },
    { height: 2160, width: 3840 }  // 4K level at index 4
  ];

  player.hls.trigger('manifestParsed', { levels: mockLevels });

  // Verify that level 4 (2160p 4K) was automatically locked!
  assert.equal(player.hls.startLevel, 4, 'HLS startLevel must be index 4 (4K)');
  assert.equal(player.hls.currentLevel, 4, 'HLS currentLevel must be index 4 (4K)');
  assert.equal(player.qualityBadgeEl.textContent, '4K 2160p', 'Quality badge displays 4K 2160p');
  player.close();
});

test('VideoPlayer - HLS Fallback to 1080p if 4K not present', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  player.loadAndPlay({
    id: '-200_200',
    title: 'Тест 1080p',
    streams: { hls: 'https://cdn.vk.com/test1080.m3u8' }
  });

  const mockLevels = [
    { height: 360, width: 640 },
    { height: 720, width: 1280 },
    { height: 1080, width: 1920 }  // Highest is 1080p at index 2
  ];

  player.hls.trigger('manifestParsed', { levels: mockLevels });

  assert.equal(player.hls.startLevel, 2, 'Should pick index 2 (1080p)');
  assert.equal(player.qualityBadgeEl.textContent, '1080p');
  player.close();
});

test('VideoPlayer - Progressive Seek Accumulator', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  player.video.duration = 1000;
  player.video.currentTime = 100;

  // Rapidly press right 3 times (+10, +20, +30)
  player.seekProgressive(10);
  player.seekProgressive(10);
  player.seekProgressive(10);

  assert.equal(player.isSeeking, true, 'isSeeking should be true during active seek');
  assert.equal(player.seekTargetTime, 160, 'Target seek time should accelerate to 160s');
  assert.equal(player.seekBubble.style.display, 'flex');

  // Wait for 650ms commit timer + 350ms settle
  await new Promise(r => setTimeout(r, 750));
  assert.equal(player.video.currentTime, 160, 'Video currentTime should be committed to 160s');
  player.close();
});

test('VideoPlayer - Saved Watch Position Resume', async () => {
  const app = new MockApp();
  // Simulate saved position of 450 seconds (7.5 mins)
  app.saveWatchProgress('-300_300', 450, 1000);

  const player = new VideoPlayer(app);
  player.loadAndPlay({
    id: '-300_300',
    title: 'Фильм с продолжением',
    streams: { hls: 'https://cdn.vk.com/resume.m3u8' }
  });

  player.hls.trigger('manifestParsed', { levels: [{ height: 2160 }] });

  assert.equal(player.video.currentTime, 450, 'Video currentTime should be restored to 450s');
  assert.ok(app.toasts.some(t => t.includes('Продолжение с 7:30')));
  player.close();
});

test('VideoPlayer - Live Stream Mode disables seek and shows LIVE badge', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  player.loadAndPlay({
    id: '-400_400',
    title: 'Прямой эфир',
    isLive: true,
    streams: { hls: 'https://cdn.vk.com/live.m3u8' }
  });

  // Call onTimeUpdate
  player.onTimeUpdate();
  assert.equal(player.timeCurrentEl.textContent, '🔴 LIVE');
  assert.equal(player.timeTotalEl.textContent, 'В ЭФИРЕ');

  // Seek should be blocked during Live
  player.video.currentTime = 50;
  player.seekProgressive(10);
  assert.equal(player.isSeeking, false, 'Seek must be blocked on Live streams');

  // Verify live stream hides seek controls and disables track focus
  const rewindBtn = globalThis.document.getElementById('btn-rewind');
  const speedBtn = globalThis.document.getElementById('btn-speed');
  const track = globalThis.document.getElementById('progress-track');
  assert.equal(rewindBtn.style.display, 'none', 'Rewind button must be hidden in Live mode');
  assert.equal(speedBtn.style.display, 'none', 'Speed button must be hidden in Live mode');
  assert.equal(track.classList.contains('focusable'), false, 'Progress track must not be focusable in Live mode');
  player.close();
});

test('VideoPlayer - loadAndPlay resets stale progress bar widths and speed label for new video', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  // Set up mock speed button with span
  const speedBtn = globalThis.document.getElementById('btn-speed');
  const spanEl = { textContent: 'Скорость' };
  speedBtn.querySelector = () => spanEl;

  player.setSpeed(1.5);
  assert.equal(spanEl.textContent, 'Скорость · 1.5x');

  // Simulate previous playback position on bars
  player.progressBar.style.width = '75%';
  player.thumb.style.left = '75%';
  player.bufferedBar.style.width = '90%';

  player.loadAndPlay({
    id: '-900_1',
    title: 'Новое видео',
    streams: { mp4_1080: 'https://cdn.vk.com/new.mp4' }
  });

  assert.equal(player.progressBar.style.width, '0%', 'Progress bar must reset immediately on new loadAndPlay');
  assert.equal(player.thumb.style.left, '0%', 'Progress thumb must reset immediately on new loadAndPlay');
  assert.equal(player.bufferedBar.style.width, '0%', 'Buffered bar must reset immediately on new loadAndPlay');
  assert.equal(spanEl.textContent, 'Скорость', 'Speed label must reset to default on new video');
  player.close();
});

test('VideoPlayer - HLS Resume configures native startPosition and preserves progress before seek lands', async () => {
  const app = new MockApp();
  app.saveWatchProgress('-500_500', 620, 1200);

  const player = new VideoPlayer(app);
  player.loadAndPlay({
    id: '-500_500',
    title: 'Длинное видео',
    streams: { hls: 'https://cdn.vk.com/long.m3u8' }
  });

  // Verify Hls config received startPosition and non-zero backBufferLength
  assert.equal(player.hls.cfg.startPosition, 620, 'HLS startPosition must match saved position');
  assert.ok(player.hls.cfg.backBufferLength >= 10, 'backBufferLength must be >= 10 to prevent post-seek GOP eviction');

  // Simulate early pre-seek timeupdate before seek lands (readyState 0 -> cur=4s)
  player.video.readyState = 0;
  player.video.currentTime = 4;
  player.hls.trigger('manifestParsed', { levels: [{ height: 2160 }] });
  player.onTimeUpdate();
  assert.equal(app.getSavedPosition('-500_500'), 620, 'Saved position must NOT be overwritten by early pre-seek timeupdate');

  // Simulate metadata loaded -> position applied
  player.video.readyState = 1;
  player.video.dispatchEvent({ type: 'loadedmetadata' });
  assert.equal(player.video.currentTime, 620, 'loadedmetadata must apply pendingResumeTime');

  player.video.readyState = 3;
  player.video.dispatchEvent({ type: 'playing' });
  assert.equal(player.pendingResumeTime, 0, 'pendingResumeTime clears once playing near target');

  player.close();
});

test('VideoPlayer - Shaka passes startTime to load and falls back cleanly to HLS preserving resumeTime', async () => {
  const app = new MockApp();
  app.saveWatchProgress('-600_600', 310, 900);

  let loadedUrl = null;
  let loadedStartTime = null;
  let shakaConfig = null;
  const shakaHandlers = {};

  class MockShakaPlayer {
    static isBrowserSupported() { return true; }
    constructor(video) { this.video = video; }
    configure(cfg) { shakaConfig = Object.assign(shakaConfig || {}, cfg); }
    getNetworkingEngine() { return { registerRequestFilter() {} }; }
    addEventListener(evt, fn) { shakaHandlers[evt] = fn; }
    async load(url, startTime) {
      loadedUrl = url;
      loadedStartTime = startTime;
    }
    getVariantTracks() {
      return [{ height: 2160, width: 3840, bandwidth: 8000000, videoCodec: 'av01', active: true }];
    }
    selectVariantTrack() {}
    destroy() {}
  }

  globalThis.shaka = { Player: MockShakaPlayer };
  win.shaka = globalThis.shaka;

  const player = new VideoPlayer(app);
  player.video.readyState = 4;
  player.video.currentTime = 310;

  await player.loadAndPlay({
    id: '-600_600',
    title: 'AV1 Видео с продолжением',
    streams: {
      dash_webm_av1: 'https://cdn.vk.com/av1.mpd',
      hls: 'https://cdn.vk.com/fallback.m3u8'
    }
  });
  await new Promise(r => setTimeout(r, 20));

  assert.equal(loadedUrl, 'https://cdn.vk.com/av1.mpd');
  assert.equal(loadedStartTime, 310, 'Shaka load() must receive startTime directly');
  assert.ok(shakaConfig.streaming.bufferBehind >= 10, 'Shaka bufferBehind must not be 0');

  // Trigger async Shaka error -> should fall back to HLS at current position (310s)
  shakaHandlers.error({ detail: { code: 3016, severity: 2 } });
  assert.ok(player.hls, 'Should fall back to HLS on async Shaka error');
  assert.equal(player.hls.cfg.startPosition, 310, 'Fallback HLS must preserve resume position 310s');

  player.close();
  delete globalThis.shaka;
  delete win.shaka;
});

test('VideoPlayer - Non-fatal bufferStalledError nudges playback forward', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  let startLoadPos = null;

  player.loadAndPlay({
    id: '-700_700',
    title: 'Тест залипания буфера',
    streams: { hls: 'https://cdn.vk.com/stall.m3u8' }
  });
  player.hls.startLoad = (pos) => { startLoadPos = pos; };
  player.video.paused = false;
  player.video.currentTime = 120;
  player.video.duration = 500;

  player.hls.trigger('error', { fatal: false, type: 'mediaError', details: 'bufferStalledError' });
  assert.ok(player.video.currentTime > 120, 'Non-fatal stall must nudge currentTime forward');
  assert.ok(startLoadPos > 120, 'Non-fatal stall must re-kick HLS startLoad');

  player.close();
});

test('VideoPlayer - Displays remaining watch time and never leaks numeric ownerId in top-left corner', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  player.loadAndPlay({
    id: '-220754053_456248219',
    title: 'Ужин с Роговым',
    ownerId: -220754053,
    streams: { hls: 'https://cdn.vk.com/test.m3u8' }
  });

  // Top-left channel element must fall back cleanly instead of showing "-220754053"
  assert.equal(player.channelEl.textContent, 'VK Видео', 'Must not display raw numeric ownerId in top-left corner');

  // Time update calculates remaining time accurately
  player.video.duration = 1000;
  player.video.currentTime = 400;
  player.onTimeUpdate();
  assert.equal(player.timeCurrentEl.textContent, '6:40');
  assert.equal(player.timeTotalEl.textContent, '16:40');
  assert.equal(player.timeRemainingEl.textContent, '(-10:00)');

  // Seeking updates remaining time live
  player.seekProgressive(10); // +10s -> 410s -> remaining 590s = 9:50
  assert.equal(player.timeRemainingEl.textContent, '(-9:50)');

  player.close();
});

test('VideoPlayer - wakeOSD and mousemove do not cancel active seek streak or snap progress bar back', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  let startLoadTarget = null;

  try {
    player.loadAndPlay({
      id: '-800_800',
      title: 'Тест плавной перемотки',
      streams: { hls: 'https://cdn.vk.com/seek.m3u8' }
    });
    player.hls.startLoad = (pos) => { startLoadTarget = pos; };
    player.video.duration = 1200;
    player.video.currentTime = 100;
    player.pendingResumeTime = 100;

    // Trigger progressive seek twice with wakeOSD & mousemove firing between presses
    player.seekAccelerated(1); // +10s -> 110s
    player.wakeOSD(4500);
    win.dispatchEvent({ type: 'mousemove' });
    assert.equal(player.isSeeking, true, 'wakeOSD and mousemove must NOT clear isSeeking during seek session');

    player.seekAccelerated(1); // streak=2 (+20s) -> 130s
    assert.equal(player.seekTargetTime, 130, 'Seek streak must accumulate continuously without resetting to 100');

    // timeupdate while seeking must not snap UI preview back to 100s
    player.onTimeUpdate();
    assert.equal(player.timeCurrentEl.textContent, '2:10', 'timeupdate must not overwrite preview time while seeking');

    // Commit seek immediately (like pressing OK on OSD)
    player.commitSeekNow();
    assert.equal(player.video.currentTime, 130);
    assert.equal(player.pendingResumeTime, 0, 'Intentional seek commit must clear pendingResumeTime');
    assert.equal(startLoadTarget, 130, 'Unbuffered commit must trigger hls.startLoad at target position');
    assert.equal(player.isSeeking, true, 'isSeeking holds briefly until decoder fires seeked');

    // Browser emits seeked -> clears isSeeking
    player.video.dispatchEvent({ type: 'seeked' });
    assert.equal(player.isSeeking, false, 'seeked event clears isSeeking cleanly');

    // Direct seekTo clamps cleanly near end of stream
    player.seekTo(1250);
    assert.equal(player.video.currentTime, 1199.5, 'seekTo must clamp safely before EOF');
  } finally {
    player.close();
  }
});

test('VideoPlayer - Throttles timeupdate storage writes and flushes progress cleanly on close', async () => {
  let saveCalls = 0;
  let lastSavedArgs = null;
  let refreshedVideoId = null;

  const app = new MockApp();
  app.saveWatchProgress = (id, cur, dur) => {
    saveCalls++;
    lastSavedArgs = { id, cur, dur };
  };
  app.refreshCardProgress = (id) => { refreshedVideoId = id; };

  const player = new VideoPlayer(app);
  try {
    player.loadAndPlay({
      id: '-900_900',
      title: 'Тест сохранения прогресса',
      streams: { hls: 'https://cdn.vk.com/prog.m3u8' }
    });
    player.video.duration = 1000;
    player.video.playbackRate = 1.5;

    // Repeated timeupdate ticks within 5s should throttle to 1 write
    player.video.currentTime = 120;
    player.onTimeUpdate();
    player.video.currentTime = 121;
    player.onTimeUpdate();
    player.video.currentTime = 122;
    player.onTimeUpdate();
    assert.equal(saveCalls, 1, 'Repeated timeupdate ticks within 5s must throttle saveWatchProgress writes');

    // Closing player flushes latest progress, resets playbackRate, and updates card UI
    player.close();
    assert.equal(saveCalls, 2, 'Closing player must flush latest watch progress');
    assert.equal(lastSavedArgs.cur, 122);
    assert.equal(refreshedVideoId, '-900_900', 'Closing player must refresh card progress bar');
    assert.equal(player.video.playbackRate, 1.0, 'Closing player must reset playbackRate to 1.0');
  } finally {
    player.close();
  }
});

test('VideoPlayer - parseSponsorSegments and auto-skip integration chapters without false positives', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);

  const realLikeDesc = `
Dreame X60 Pro Ultra Matrix сам умеет менять щетки. https://clc.to/test
Творческий вечер 20.12.2026 | 19:00 | КЗ Москва
0:00 — Интро: неудачные новинки Apple
04:46 — Распаковка: корпус и экран
07:52 — Интеграция: робот-пылесос Dreame X60 Pro Ultra Matrix
10:14 — Железо и настройка через iPhone
14:15 — Подписка на ЧТИВО
15:35 — Итоги выпуска
Реклама. erid: 2W5zFJkpMj8
  `;

  try {
    player.loadAndPlay({
      id: '-31038184_456244882',
      title: 'Тест автопропуска интеграций',
      description: realLikeDesc,
      duration: 1400,
      streams: { hls: 'https://cdn.vk.com/adskip.m3u8' }
    });
    player.video.duration = 1400;

    assert.equal(player.sponsorSegments.length, 2, 'Must detect both ad integration and self-promo chapters (ignoring 0:00 Интро and 19:00 concert date)');
    assert.deepEqual(
      player.sponsorSegments.map(s => ({ start: s.start, end: s.end })),
      [
        { start: 472, end: 614 },
        { start: 855, end: 935 }
      ]
    );

    // Entering integration at 7:55 (475s) -> auto-skips to 10:14 (614s)
    player.video.currentTime = 475;
    player.onTimeUpdate();
    assert.equal(player.video.currentTime, 614, 'Player must auto-skip sponsor integration end-to-end');
    assert.ok(app.toasts.some(t => t.includes('Пропущена интеграция')), 'Auto-skip must notify user with toast');

    // Manual rewind back into the skipped segment does NOT trap the user in a skip loop
    player.video.currentTime = 480;
    player.onTimeUpdate();
    assert.equal(player.video.currentTime, 480, 'Rewinding manually into already skipped segment must stay there');

    // Entering second promo segment at 14:20 (860s) -> auto-skips to 15:35 (935s)
    player.video.currentTime = 860;
    player.onTimeUpdate();
    assert.equal(player.video.currentTime, 935, 'Second sponsor/promo segment must also auto-skip');
  } finally {
    player.close();
  }
});

test('VideoPlayer - reports started history record and segments >= 30s cleanly without merging skipped gaps', async () => {
  const startedCalls = [];
  const segmentCalls = [];
  const app = new MockApp();
  app.api = {
    reportVideoStarted(videoId) { startedCalls.push(videoId); return Promise.resolve(true); },
    reportWatchSegments(videoId, segs, tc) { segmentCalls.push({ videoId, segs, tc }); return Promise.resolve(true); }
  };

  const player = new VideoPlayer(app);
  player.loadAndPlay({
    id: '-123_456',
    title: 'Синхронизация с сервером',
    duration: 1000,
    trackCode: 'tc_test_1',
    streams: { mp4_1080: 'https://cdn.vk.com/sync.mp4' }
  });
  player.video.duration = 1000;
  player.video.paused = false;

  // Start playing from 10s -> watch to 55s (45s watched segment, triggers reportVideoStarted once)
  player.video.currentTime = 10;
  player.onTimeUpdate();
  player.video.currentTime = 55;
  player.onTimeUpdate();
  assert.deepEqual(startedCalls, ['-123_456'], 'Must report viewing history start after >= 5s playback');

  // Seek from 55s to 400s -> must close [10, 55] and NOT report 55..400 jump
  player.commitSeekTo(400);
  player.video.currentTime = 400;
  player.video.dispatchEvent({ type: 'seeked' });
  player.onTimeUpdate();
  player.video.currentTime = 450;
  player.onTimeUpdate();

  player.close();
  assert.equal(segmentCalls.length, 1);
  assert.equal(segmentCalls[0].videoId, '-123_456');
  assert.equal(segmentCalls[0].tc, 'tc_test_1');
  assert.deepEqual(segmentCalls[0].segs, [
    { start: 10, end: 55 },
    { start: 400, end: 450 }
  ]);
});

test('VideoPlayer - Shaka unconditionally disables ABR even when 4K is already active and relocks on adaptation', async () => {
  const app = new MockApp();
  let lastAbrCfg = null;
  let selectedTrackId = null;
  const shakaHandlers = {};
  let activeTrackId = 10;

  const track4k = { id: 10, height: 2160, width: 3840, bandwidth: 7300000, videoCodec: 'av01.0.12M', get active() { return activeTrackId === 10; } };
  const track720 = { id: 4, height: 720, width: 1280, bandwidth: 1900000, videoCodec: 'av01.0.05M', get active() { return activeTrackId === 4; } };

  class MockShakaPlayer {
    static isBrowserSupported() { return true; }
    constructor(video) { this.video = video; }
    configure(cfg) {
      if (cfg && cfg.abr !== undefined) {
        lastAbrCfg = Object.assign(lastAbrCfg || {}, cfg.abr);
      }
    }
    getNetworkingEngine() { return { registerRequestFilter() {} }; }
    addEventListener(evt, fn) { shakaHandlers[evt] = fn; }
    async load() {}
    getVariantTracks() { return [track720, track4k]; }
    selectVariantTrack(track) {
      selectedTrackId = track.id;
      activeTrackId = track.id;
    }
    destroy() {}
  }

  globalThis.shaka = { Player: MockShakaPlayer };
  win.shaka = globalThis.shaka;

  const player = new VideoPlayer(app);
  try {
    await player.loadAndPlay({
      id: '-777_777',
      title: 'AV1 4K Lock Test',
      streams: {
        dash_webm_av1: 'https://cdn.vk.com/av1_4k.mpd',
        hls: 'https://cdn.vk.com/fallback.m3u8'
      }
    });
    await new Promise(r => setTimeout(r, 20));

    assert.equal(lastAbrCfg.enabled, false, 'Shaka ABR MUST be disabled unconditionally even when 4K was already active on load');
    assert.equal(player.currentLevelIndex, 0);
    assert.equal(player.qualityBadgeEl.textContent, '4K 2160p (AV1)');

    // Simulate unexpected ABR downgrade -> adaptation handler must re-lock 4K
    activeTrackId = 4;
    shakaHandlers.adaptation();
    assert.equal(selectedTrackId, 10, 'Adaptation away from locked 4K must re-select 4K track');
    assert.equal(lastAbrCfg.enabled, false);
  } finally {
    player.close();
    delete globalThis.shaka;
    delete win.shaka;
  }
});

test('VideoPlayer - HLS relocks 4K if hls.js error-controller flips autoLevelEnabled back to true', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  try {
    player.loadAndPlay({
      id: '-888_888',
      title: 'HLS 4K Lock Test',
      streams: { hls: 'https://cdn.vk.com/4k.m3u8' }
    });

    const mockLevels = [
      { height: 720, width: 1280, bitrate: 2000000 },
      { height: 1080, width: 1920, bitrate: 4500000 },
      { height: 2160, width: 3840, bitrate: 8000000 },
      { height: 2160, width: 3840, bitrate: 14000000 }
    ];

    player.hls.trigger('manifestParsed', { levels: mockLevels });
    assert.equal(player.hls.currentLevel, 3, 'Should pick highest-bitrate 2160p level (index 3)');
    assert.equal(player.hls.nextLevel, 3);
    assert.equal(player.hls.loadLevel, 3);
    assert.equal(player.qualityBadgeEl.textContent, '4K 2160p');

    // Simulate hls.js ErrorController flipping autoLevelEnabled = true and switching down to 720p (index 0)
    player.hls.autoLevelEnabled = true;
    player.hls.currentLevel = -1;
    player.hls.loadLevel = -1;
    player.hls.trigger('levelSwitched', { level: 0 });

    assert.equal(player.hls.currentLevel, 3, 'LEVEL_SWITCHED while 4K locked must restore currentLevel to 3');
    assert.equal(player.hls.nextLevel, 3, 'LEVEL_SWITCHED while 4K locked must restore nextLevel to 3');
    assert.equal(player.hls.loadLevel, 3, 'LEVEL_SWITCHED while 4K locked must restore loadLevel to 3');
    assert.equal(player.qualityBadgeEl.textContent, '4K 2160p');
  } finally {
    player.close();
  }
});

test('VideoPlayer - prioritizes VP9 (dash_webm) over AV1 and routes H.264 4K VOD through Direct MP4 instead of MSE HLS', async () => {
  const app = new MockApp();
  let shakaLoadedUrl = null;

  class MockShakaPlayer {
    static isBrowserSupported() { return true; }
    constructor(video) { this.video = video; }
    configure() {}
    getNetworkingEngine() { return { registerRequestFilter() {} }; }
    addEventListener() {}
    async load(url) { shakaLoadedUrl = url; }
    getVariantTracks() {
      return [{ id: 1, height: 2160, width: 3840, bandwidth: 9010000, videoCodec: 'vp09.00.50.08', active: true }];
    }
    selectVariantTrack() {}
    destroy() {}
  }

  globalThis.shaka = { Player: MockShakaPlayer };
  win.shaka = globalThis.shaka;

  const player = new VideoPlayer(app);
  try {
    // Case 1: Both VP9 and AV1 exist -> VP9 (0% drop on LG C1) must win
    await player.loadAndPlay({
      id: '-999_1',
      title: 'VP9 vs AV1 Test',
      streams: {
        dash_webm: 'https://cdn.vk.com/vp9.mpd',
        dash_webm_av1: 'https://cdn.vk.com/av1.mpd',
        hls: 'https://cdn.vk.com/fallback.m3u8',
        mp4_2160: 'https://cdn.vk.com/4k.mp4'
      }
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(shakaLoadedUrl, 'https://cdn.vk.com/vp9.mpd', 'VP9 dash_webm must be preferred over AV1');
    assert.equal(player.qualityBadgeEl.textContent, '4K 2160p (VP9)');

    // Case 2: H.264 4K only (no VP9/AV1) -> Direct MP4 2160p must be chosen over HLS MSE
    await player.loadAndPlay({
      id: '-999_2',
      title: 'H.264 4K Direct MP4 Test',
      streams: {
        hls: 'https://cdn.vk.com/h264.m3u8',
        mp4_2160: 'https://cdn.vk.com/4k.mp4',
        mp4_1440: 'https://cdn.vk.com/1440.mp4',
        mp4_1080: 'https://cdn.vk.com/1080.mp4'
      }
    });
    assert.equal(player.hls, null, 'H.264 4K VOD must NOT use hls.js MSE when mp4_2160 is present');
    assert.equal(player.video.src, 'https://cdn.vk.com/4k.mp4');
    assert.equal(player.qualityBadgeEl.textContent, '4K 2160p');
    assert.equal(player.availableLevels.length, 3, 'Direct MP4 mode must populate availableLevels for Quality Modal');

    // Switching Direct quality to 1440p preserves timestamp & updates src
    player.video.currentTime = 42;
    player.setQuality(1);
    assert.equal(player.video.src, 'https://cdn.vk.com/1440.mp4');
    assert.equal(player.qualityBadgeEl.textContent, '2K 1440p');

    // If Direct MP4 fires video error -> falls back cleanly to HLS
    player.video.dispatchEvent({ type: 'error' });
    assert.ok(player.hls, 'Video element error in Direct MP4 mode must fall back to HLS');
  } finally {
    player.close();
    delete globalThis.shaka;
    delete win.shaka;
  }
});

test('VideoPlayer - black-screen prevention: Direct play() rejection falls back to HLS, watchdog arms on paused startup, and Shaka waits for prior destroy()', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  const origPlay = player.video.play;

  try {
    // 1. Direct MP4 play() rejection (non-AbortError) must fall back to HLS instead of leaving a black screen
    player.video.paused = true;
    let rejectNextPlay = true;
    player.video.play = () => {
      if (rejectNextPlay) {
        rejectNextPlay = false;
        const err = new Error('NotSupportedError');
        err.name = 'NotSupportedError';
        return Promise.reject(err);
      }
      return Promise.resolve();
    };

    player.loadAndPlay({
      id: '-1001_1',
      title: 'Direct Play Reject Test',
      streams: {
        mp4_2160: 'https://cdn.vk.com/broken4k.mp4',
        hls: 'https://cdn.vk.com/recover.m3u8'
      }
    });
    assert.ok(player.stallWatchdogTimer, 'Startup stall watchdog must arm even when video.paused is true initially');
    await new Promise(r => setTimeout(r, 20));
    assert.ok(player.hls, 'Failed Direct MP4 play() must fall back to HLS automatically');
    player.close();

    // 2. Async shaka.destroy() must settle before next new shaka.Player() is created
    const events = [];
    let resolveDestroy = null;
    class AsyncDestroyShaka {
      static isBrowserSupported() { return true; }
      constructor() { events.push('construct'); }
      configure() {}
      getNetworkingEngine() { return { registerRequestFilter() {} }; }
      addEventListener() {}
      async load() { events.push('load'); }
      getVariantTracks() {
        return [{ id: 1, height: 2160, width: 3840, bandwidth: 9000000, videoCodec: 'vp09.00.50.08', active: true }];
      }
      selectVariantTrack() {}
      destroy() {
        events.push('destroy_start');
        return new Promise(res => {
          resolveDestroy = () => {
            events.push('destroy_end');
            res();
          };
        });
      }
    }

    globalThis.shaka = { Player: AsyncDestroyShaka };
    win.shaka = globalThis.shaka;
    player.video.play = () => Promise.resolve();

    await player.loadAndPlay({
      id: '-1001_2',
      title: 'First Shaka Video',
      streams: { dash_webm: 'https://cdn.vk.com/first.mpd' }
    });
    await new Promise(r => setTimeout(r, 10));

    // Start second Shaka video while first destroy() is pending
    const p2 = player.loadAndPlay({
      id: '-1001_3',
      title: 'Second Shaka Video',
      streams: { dash_webm: 'https://cdn.vk.com/second.mpd' }
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(events.filter(e => e === 'construct').length, 1, 'Must wait for prior Shaka destroy() before constructing next Player');
    resolveDestroy();
    await p2;
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(events, ['construct', 'load', 'destroy_start', 'destroy_end', 'construct', 'load']);

    // 3. cancelSeek cancels pending seek timer without jumping video position
    player.video.duration = 1000;
    player.video.currentTime = 200;
    player.seekAccelerated(1);
    assert.equal(player.isSeeking, true);
    assert.ok(player.seekCommitTimer);
    player.cancelSeek();
    assert.equal(player.isSeeking, false);
    assert.equal(player.seekCommitTimer, null);
    await new Promise(r => setTimeout(r, 700));
    assert.equal(player.video.currentTime, 200, 'Cancelled seek must not mutate currentTime');
  } finally {
    player.video.play = origPlay;
    player.close();
    delete globalThis.shaka;
    delete win.shaka;
  }
});

test('VideoPlayer - black-screen hardening: Direct/HLS await Shaka destroy, queued pause/canplay keep watchdog armed, same-session AbortError retries play()', async () => {
  const app = new MockApp();
  const player = new VideoPlayer(app);
  const origPlay = player.video.play;

  try {
    // 1. Queued non-user 'pause' and 'canplay' events must NOT disarm startup stallWatchdog
    player.video.paused = true;
    player.video.play = () => new Promise(() => {}); // hangs intentionally
    player.loadAndPlay({
      id: '-2001_1',
      title: 'Watchdog Survival Test',
      streams: { mp4_2160: 'https://cdn.vk.com/hang.mp4', hls: 'https://cdn.vk.com/hang.m3u8' }
    });
    assert.ok(player.stallWatchdogTimer, 'Watchdog must be armed on Direct startup');
    player.video.dispatchEvent({ type: 'pause' });
    assert.ok(player.stallWatchdogTimer, 'Async non-user pause event (from cleanupEngines) must NOT clear startup watchdog');
    player.video.dispatchEvent({ type: 'canplay' });
    assert.ok(player.stallWatchdogTimer, 'canplay event must NOT clear startup watchdog before actual playback progress');
    player.close();

    // 2. Direct MP4 must wait for prior Shaka async destroy() before assigning video.src
    const seq = [];
    let finishDestroy = null;
    class SlowDestroyShaka {
      static isBrowserSupported() { return true; }
      configure() {}
      getNetworkingEngine() { return { registerRequestFilter() {} }; }
      addEventListener() {}
      async load() {}
      getVariantTracks() {
        return [{ id: 1, height: 2160, width: 3840, bandwidth: 9000000, videoCodec: 'vp09.00.50.08', active: true }];
      }
      selectVariantTrack() {}
      destroy() {
        seq.push('shaka_destroy_start');
        return new Promise(res => {
          finishDestroy = () => {
            seq.push('shaka_destroy_done');
            res();
          };
        });
      }
    }
    globalThis.shaka = { Player: SlowDestroyShaka };
    win.shaka = globalThis.shaka;
    player.video.play = () => Promise.resolve();

    await player.loadAndPlay({
      id: '-2001_2',
      title: 'Shaka Video',
      streams: { dash_webm: 'https://cdn.vk.com/s.mpd' }
    });
    await new Promise(r => setTimeout(r, 10));

    // Close Shaka video (starts async destroy) and immediately launch Direct MP4 video
    player.close();
    player.video.src = '';
    const directPromise = player.loadAndPlay({
      id: '-2001_3',
      title: 'Direct After Shaka',
      streams: { mp4_2160: 'https://cdn.vk.com/after_shaka.mp4' }
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(player.video.src, '', 'Direct playDirect() must wait for Shaka destroy() before setting video.src');
    finishDestroy();
    await directPromise;
    await new Promise(r => setTimeout(r, 15));
    assert.equal(player.video.src, 'https://cdn.vk.com/after_shaka.mp4', 'Direct video.src must be set cleanly after Shaka destroy settles');
    assert.deepEqual(seq, ['shaka_destroy_start', 'shaka_destroy_done']);
    player.close();

    // 3. Same-session AbortError must retry play() once instead of silently stalling on a black screen
    let playAttempts = 0;
    player.video.play = () => {
      playAttempts++;
      if (playAttempts === 1) {
        const err = new Error('The play() request was interrupted');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      return Promise.resolve();
    };
    player.loadAndPlay({
      id: '-2001_4',
      title: 'AbortError Retry Test',
      streams: { mp4_2160: 'https://cdn.vk.com/retry.mp4' }
    });
    await new Promise(r => setTimeout(r, 320));
    assert.equal(playAttempts, 2, 'Same-session AbortError must retry video.play() automatically');
    assert.equal(player.isPlaying, true, 'Player should transition to isPlaying after AbortError retry succeeds');
  } finally {
    player.video.play = origPlay;
    player.close();
    delete globalThis.shaka;
    delete win.shaka;
  }
});
