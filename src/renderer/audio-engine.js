/* FnMusicDesktop - Web Audio 引擎：频谱分析 + 10 段均衡器
 * 音频链路：MediaElementSource -> 10×BiquadFilter(EQ) -> Analyser -> Gain -> Destination
 * EQ 关闭时把所有频段 gain 归零（peaking/lowshelf/highshelf 在 gain=0 时透明），不损伤音质。
 */
(function (global) {
  'use strict';

  const BAND_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const ZERO = BAND_FREQS.map(() => 0);
  // 每段取值 -12 ~ +12 dB
  const PRESETS = {
    bass: [9, 8, 6, 4, 2, 0, -1, -2, -2, -3],
    surround: [4, 3, 1, -2, -4, -4, -2, 1, 4, 6],
    vocal: [-3, -2, -1, 2, 5, 6, 5, 3, 1, -1]
  };

  let ctx = null, source = null, analyser = null, output = null;
  let filters = [], freqData = null;
  let eqEnabled = false;
  let userBands = ZERO.slice();   // 用户当前 EQ 设置（含自定义/预设）
  let failed = false;

  function applyBands(bands) {
    filters.forEach((f, i) => { try { f.gain.value = bands[i] || 0; } catch (_) {} });
  }

  /* 惰性初始化：必须在用户手势（播放）后调用，避免浏览器 autoplay 策略 */
  function ensure(audioEl) {
    if (ctx || failed) return !!ctx;
    try {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC || !audioEl) { failed = true; return false; }
      ctx = new AC();
      source = ctx.createMediaElementSource(audioEl);
      let node = source;
      BAND_FREQS.forEach((freq, i) => {
        const bq = ctx.createBiquadFilter();
        bq.type = i === 0 ? 'lowshelf' : i === BAND_FREQS.length - 1 ? 'highshelf' : 'peaking';
        bq.frequency.value = freq;
        bq.Q.value = 1.0;
        bq.gain.value = 0;
        node.connect(bq);
        node = bq;
        filters.push(bq);
      });
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      // 动态范围：上限抬高到 -10dB，避免强低音把 bin 打满导致左侧常顶格；
      // 下限 -88dB 让弱高频仍可见；平滑略增使各柱错落而非剧烈跳动。
      analyser.minDecibels = -88;
      analyser.maxDecibels = -10;
      analyser.smoothingTimeConstant = 0.76;
      node.connect(analyser);
      output = ctx.createGain();
      output.gain.value = 1;
      analyser.connect(output);
      output.connect(ctx.destination);
      freqData = new Uint8Array(analyser.frequencyBinCount);
      audioEl.addEventListener('play', resume);
      if (eqEnabled) applyBands(userBands);
      return true;
    } catch (e) {
      console.warn('[FnAudioEngine] 初始化失败，频谱/音效不可用:', e);
      failed = true;
      return false;
    }
  }

  function resume() {
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  /* 设置 EQ 数值数组（10 段 dB）；仅启用时生效，但始终保存以便下次启用恢复 */
  function setEQ(bands) {
    if (!Array.isArray(bands)) return;
    userBands = bands.slice(0, BAND_FREQS.length).map(v => Number(v) || 0);
    while (userBands.length < BAND_FREQS.length) userBands.push(0);
    if (eqEnabled) applyBands(userBands);
  }

  function setEQEnabled(on) {
    eqEnabled = !!on;
    applyBands(eqEnabled ? userBands : ZERO);
  }

  function getFreqData() {
    if (!analyser || !freqData) return null;
    analyser.getByteFrequencyData(freqData);
    return freqData;
  }

  global.FnAudioEngine = {
    BAND_FREQS: BAND_FREQS.slice(),
    PRESETS,
    ensure,
    resume,
    setEQ,
    setEQEnabled,
    getFreqData,
    isReady: () => !!ctx,
    get eqEnabled() { return eqEnabled; },
    get bands() { return userBands.slice(); }
  };
})(window);
