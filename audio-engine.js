/**
 * Аудио-движок хроматического гитарного тюнера (Web Audio API + YIN DSP)
 * Оптимизировано под iOS Safari (WebKit) и мобильные устройства:
 * - Строго синхронная инициализация AudioContext и audioContext.resume() внутри клика пользователя
 * - Отключение голосовых фильтров Apple (echoCancellation, noiseSuppression, autoGainControl = false)
 * - AnalyserNode с fftSize = 8192 и динамическим audioContext.sampleRate
 * - Алгоритм YIN (60 Гц – 1000 Гц) с параболической интерполяцией и защитой от ошибок на октаву
 * - Медианная фильтрация + EMA сглаживание частоты и отклонения в центах
 * - Screen Wake Lock API с авто-восстановлением при возврате на вкладку
 */

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const TUNING_PRESETS = {
  standard: {
    id: 'standard',
    name: 'Standard E',
    shortNotes: 'E2 A2 D3 G3 B3 E4',
    strings: [
      { num: 6, name: 'E2', midi: 40 },
      { num: 5, name: 'A2', midi: 45 },
      { num: 4, name: 'D3', midi: 50 },
      { num: 3, name: 'G3', midi: 55 },
      { num: 2, name: 'B3', midi: 59 },
      { num: 1, name: 'E4', midi: 64 },
    ],
  },
  dropD: {
    id: 'dropD',
    name: 'Drop D',
    shortNotes: 'D2 A2 D3 G3 B3 E4',
    strings: [
      { num: 6, name: 'D2', midi: 38 },
      { num: 5, name: 'A2', midi: 45 },
      { num: 4, name: 'D3', midi: 50 },
      { num: 3, name: 'G3', midi: 55 },
      { num: 2, name: 'B3', midi: 59 },
      { num: 1, name: 'E4', midi: 64 },
    ],
  },
  ebStandard: {
    id: 'ebStandard',
    name: 'Eb Standard',
    shortNotes: 'D#2 G#2 C#3 F#3 A#3 D#4',
    strings: [
      { num: 6, name: 'D#2', midi: 39 },
      { num: 5, name: 'G#2', midi: 44 },
      { num: 4, name: 'C#3', midi: 49 },
      { num: 3, name: 'F#3', midi: 54 },
      { num: 2, name: 'A#3', midi: 58 },
      { num: 1, name: 'D#4', midi: 63 },
    ],
  },
  dropCSharp: {
    id: 'dropCSharp',
    name: 'Drop C#',
    shortNotes: 'C#2 G#2 C#3 F#3 A#3 D#4',
    strings: [
      { num: 6, name: 'C#2', midi: 37 },
      { num: 5, name: 'G#2', midi: 44 },
      { num: 4, name: 'C#3', midi: 49 },
      { num: 3, name: 'F#3', midi: 54 },
      { num: 2, name: 'A#3', midi: 58 },
      { num: 1, name: 'D#4', midi: 63 },
    ],
  },
  dropC: {
    id: 'dropC',
    name: 'Drop C',
    shortNotes: 'C2 G2 C3 F3 A3 D4',
    strings: [
      { num: 6, name: 'C2', midi: 36 },
      { num: 5, name: 'G2', midi: 43 },
      { num: 4, name: 'C3', midi: 48 },
      { num: 3, name: 'F3', midi: 53 },
      { num: 2, name: 'A3', midi: 57 },
      { num: 1, name: 'D4', midi: 62 },
    ],
  },
  openG: {
    id: 'openG',
    name: 'Open G',
    shortNotes: 'D2 G2 D3 G3 B3 D4',
    strings: [
      { num: 6, name: 'D2', midi: 38 },
      { num: 5, name: 'G2', midi: 43 },
      { num: 4, name: 'D3', midi: 50 },
      { num: 3, name: 'G3', midi: 55 },
      { num: 2, name: 'B3', midi: 59 },
      { num: 1, name: 'D4', midi: 62 },
    ],
  },
};

/**
 * Перевод MIDI-номера ноты в частоту (Гц) относительно эталона A4 (по умолчанию 440 Гц).
 */
export function midiToFreq(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Перевод частоты (Гц) в дробный MIDI-номер.
 */
export function freqToMidi(freq, a4 = 440) {
  return 69 + 12 * Math.log2(freq / a4);
}

/**
 * Отклонение в центах от целевой частоты:
 * < 0 — ниже (нужно подтянуть), > 0 — выше (нужно опустить).
 */
export function calcCents(currentFreq, targetFreq) {
  return 1200 * Math.log2(currentFreq / targetFreq);
}

/**
 * Информация о ноте по целому MIDI-номеру.
 */
export function midiToNoteParts(midiInt) {
  const index = ((midiInt % 12) + 12) % 12;
  const raw = NOTE_NAMES[index];
  const letter = raw[0];
  const sharp = raw.length > 1 ? '#' : '';
  const octave = Math.floor(midiInt / 12) - 1;
  return {
    letter,
    sharp,
    octave,
    fullName: `${raw}${octave}`,
    midi: midiInt,
  };
}

/**
 * Детектор основного тона методом YIN (de Cheveigné & Kawahara).
 * Устойчив к громким гармоникам гитарных струн (не ошибается на октаву).
 */
export class YinDetector {
  constructor({ minFreq = 60, maxFreq = 1000, threshold = 0.14 } = {}) {
    this.minFreq = minFreq;
    this.maxFreq = maxFreq;
    this.threshold = threshold;
    // Рабочие буферы без лишних аллокаций в основном цикле (под sampleRate до 96 кГц)
    this.maxTauCapacity = 2048;
    this.diff = new Float32Array(this.maxTauCapacity);
    this.cmndf = new Float32Array(this.maxTauCapacity);
  }

  /**
   * @param {Float32Array} fullBuffer Буфер из AnalyserNode (fftSize = 8192)
   * @param {number} sampleRate Реальный audioContext.sampleRate
   * @param {number} rmsThreshold Порог громкости (RMS) для отсечения тишины и шума
   */
  detect(fullBuffer, sampleRate, rmsThreshold = 0.007) {
    const tauMin = Math.max(2, Math.floor(sampleRate / this.maxFreq));
    const tauMax = Math.min(this.maxTauCapacity - 3, Math.ceil(sampleRate / this.minFreq));

    // Окно интегрирования: покрывает минимум 3.2 полных периода на 60 Гц при 48 кГц
    const desiredWindow = Math.min(3072, fullBuffer.length - tauMax - 2);
    if (desiredWindow < 512) {
      return { frequency: null, rms: 0, clarity: 0 };
    }

    // Берем самую свежую часть буфера из 8192 отсчетов для минимальной задержки отклика
    const startOffset = fullBuffer.length - (desiredWindow + tauMax + 2);

    // 1. Вычисляем RMS сигнала с удалением постоянной составляющей (DC offset)
    let mean = 0;
    const rmsLen = desiredWindow + tauMax;
    for (let i = 0; i < rmsLen; i++) {
      mean += fullBuffer[startOffset + i];
    }
    mean /= rmsLen;

    let sumSquares = 0;
    for (let i = 0; i < rmsLen; i++) {
      const v = fullBuffer[startOffset + i] - mean;
      sumSquares += v * v;
    }
    const rms = Math.sqrt(sumSquares / rmsLen);

    if (rms < rmsThreshold) {
      return { frequency: null, rms, clarity: 0 };
    }

    const diff = this.diff;
    const cmndf = this.cmndf;
    diff[0] = 0;
    cmndf[0] = 1;

    // 2. Разностная функция d(tau) и кумулятивно-нормированная функция d'(tau)
    let runningSum = 0;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      let d = 0;
      const baseB = startOffset + tau;
      for (let j = 0; j < desiredWindow; j++) {
        const delta = fullBuffer[startOffset + j] - fullBuffer[baseB + j];
        d += delta * delta;
      }
      diff[tau] = d;
      runningSum += d;
      cmndf[tau] = runningSum > 0 ? (d * tau) / runningSum : 1;
    }

    // 3. Абсолютный порог: первый локальный минимум ниже порога
    let tauEstimate = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmndf[tau] < this.threshold) {
        while (tau + 1 <= tauMax && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    // Мягкий фоллбэк на затухающем сустейне струны
    if (tauEstimate === -1) {
      let minVal = 0.26;
      for (let tau = tauMin + 1; tau < tauMax; tau++) {
        if (cmndf[tau] < minVal && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] <= cmndf[tau + 1]) {
          minVal = cmndf[tau];
          tauEstimate = tau;
        }
      }
    }

    if (tauEstimate === -1) {
      return { frequency: null, rms, clarity: 0 };
    }

    // Защита от ослабленного основного тона басовых струн на микрофоне телефона:
    // если на 2*tau или 3*tau минимум значительно глубже, значит tau был обертоном
    if (cmndf[tauEstimate] > 0.025) {
      for (const mult of [2, 3]) {
        const subCenter = tauEstimate * mult;
        if (subCenter + 2 <= tauMax) {
          let bestSub = subCenter;
          const lo = Math.max(tauMin, subCenter - 3);
          const hi = Math.min(tauMax, subCenter + 3);
          for (let t = lo; t <= hi; t++) {
            if (cmndf[t] < cmndf[bestSub]) bestSub = t;
          }
          if (cmndf[bestSub] < cmndf[tauEstimate] * 0.42) {
            tauEstimate = bestSub;
            break;
          }
        }
      }
    }

    const clarity = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));

    // 4. Параболическая интерполяция по симметричной разностной функции d(tau)
    let refinedTau = tauEstimate;
    if (tauEstimate > 1 && tauEstimate < tauMax) {
      const y0 = diff[tauEstimate - 1];
      const y1 = diff[tauEstimate];
      const y2 = diff[tauEstimate + 1];
      const denom = 2 * (y0 - 2 * y1 + y2);
      if (Math.abs(denom) > 1e-12) {
        const shift = (y0 - y2) / denom;
        if (Math.abs(shift) < 1) {
          refinedTau = tauEstimate + shift;
        }
      }
    }

    const frequency = sampleRate / refinedTau;
    if (!Number.isFinite(frequency) || frequency < this.minFreq || frequency > this.maxFreq) {
      return { frequency: null, rms, clarity: 0 };
    }

    return { frequency, rms, clarity };
  }
}

/**
 * Сглаживатель показаний (медианный фильтр выбросов + адаптивный EMA для частоты и стрелки).
 */
export class PitchTracker {
  constructor() {
    this.window = [];
    this.windowSize = 5;
    this.emaFreq = null;
    this.emaCents = 0;
    this.jumpCount = 0;
  }

  reset() {
    this.window.length = 0;
    this.emaFreq = null;
    this.emaCents = 0;
    this.jumpCount = 0;
  }

  updateFrequency(rawFreq) {
    this.window.push(rawFreq);
    if (this.window.length > this.windowSize) {
      this.window.shift();
    }

    const sorted = [...this.window].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];

    if (this.emaFreq === null) {
      this.emaFreq = median;
      return this.emaFreq;
    }

    const diffCents = Math.abs(calcCents(median, this.emaFreq));

    // Быстрый переход при смене струны (> 85 центов два кадра подряд)
    if (diffCents > 85) {
      this.jumpCount += 1;
      if (this.jumpCount >= 2) {
        this.emaFreq = median;
        this.window = [median];
        this.jumpCount = 0;
      }
      return this.emaFreq;
    }

    this.jumpCount = 0;
    // Плавный EMA: мягкое демпфирование около нуля, отзывчивое при вращении колка
    const alpha = diffCents > 14 ? 0.30 : 0.18;
    this.emaFreq = this.emaFreq + alpha * (median - this.emaFreq);
    return this.emaFreq;
  }

  smoothCents(targetCents) {
    const clamped = Math.max(-50, Math.min(50, targetCents));
    this.emaCents = this.emaCents + 0.24 * (clamped - this.emaCents);
    return this.emaCents;
  }
}

/**
 * Главный контроллер Web Audio API + Wake Lock API.
 */
export class TunerAudioController {
  constructor({ onAnalysis }) {
    this.onAnalysis = onAnalysis;
    this.audioCtx = null;
    this.stream = null;
    this.source = null;
    this.highpass = null;
    this.analyser = null;
    this.floatBuffer = null;
    this.byteBuffer = null;

    this.detector = new YinDetector({ minFreq: 48, maxFreq: 1000, threshold: 0.14 });
    this.tracker = new PitchTracker();

    this.isRunning = false;
    this.rafId = null;
    this.rmsThreshold = 0.0075;
    this.wakeLock = null;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  /**
   * КРИТИЧНО ДЛЯ iOS SAFARI:
   * Вызывается СТРОГО СИНХРОННО в первой строке обработчика клика до любых await / getUserMedia.
   */
  unlockAudioContextSync() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      const err = new Error('Web Audio API не поддерживается в этом браузере.');
      err.code = 'UNSUPPORTED_AUDIO';
      throw err;
    }

    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AudioCtx();
    }

    // Синхронный вызов resume() непосредственно внутри пользовательского жеста
    const resumePromise = this.audioCtx.resume();

    // Дополнительная разблокировка аудио-тракта iOS WebKit пустым 1-семпловым буфером
    try {
      const silent = this.audioCtx.createBuffer(1, 1, 22050);
      const src = this.audioCtx.createBufferSource();
      src.buffer = silent;
      src.connect(this.audioCtx.destination);
      src.start(0);
    } catch (_) {
      // Игнорируем, если буфер уже активен
    }

    return resumePromise;
  }

  /**
   * Полный запуск микрофона и анализатора (вызывается из обработчика клика по кнопке).
   */
  async startTunerFromGesture() {
    // Шаг 1: Синхронная разблокировка AudioContext ДО любых асинхронных вызовов!
    const initialResumePromise = this.unlockAudioContextSync();

    // Проверка безопасного контекста (HTTPS или localhost)
    const isLocalhost =
      location.hostname === 'localhost' ||
      location.hostname === '127.0.0.1' ||
      location.hostname === '[::1]';

    if (!window.isSecureContext && !isLocalhost) {
      const err = new Error('Требуется защищенное соединение HTTPS.');
      err.code = 'INSECURE_CONTEXT';
      throw err;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const err = new Error('Доступ к микрофону недоступен в этом браузере.');
      err.code = 'NO_MEDIA_DEVICES';
      throw err;
    }

    this._cleanupStreamOnly();

    // Шаг 2: Запрос микрофона с обязательным отключением голосовых фильтров Apple
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err) {
      // Если специфичное устройство не приняло строгие констрейнты (OverconstrainedError), пробуем базовый запрос
      if (err && (err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError')) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        throw err;
      }
    }

    // Дожидаемся разблокировки и повторно будим AudioContext, если системный диалог iOS приостановил его
    try {
      await initialResumePromise;
    } catch (_) {}
    if (this.audioCtx.state !== 'running') {
      await this.audioCtx.resume();
    }

    this.stream = stream;
    this.source = this.audioCtx.createMediaStreamSource(stream);

    // Мягкий фильтр инфранизких частот (38 Гц) убирает гул рук/стола, не затрагивая пониженные строи (Drop C / C2 = 65.4 Гц)
    this.highpass = this.audioCtx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 38;
    this.highpass.Q.value = 0.707;

    // AnalyserNode с fftSize = 8192 для максимальной точности на басовых струнах
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 8192;
    this.analyser.smoothingTimeConstant = 0;

    this.source.connect(this.highpass);
    this.highpass.connect(this.analyser);

    this.floatBuffer = new Float32Array(this.analyser.fftSize);
    this.byteBuffer = new Uint8Array(this.analyser.fftSize);
    this.tracker.reset();
    this.isRunning = true;

    // Запрашиваем блокировку погасания экрана (Screen Wake Lock API)
    this.requestWakeLock();

    this._loop();

    return {
      sampleRate: this.audioCtx.sampleRate,
      fftSize: this.analyser.fftSize,
    };
  }

  stopTuner() {
    this.isRunning = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._cleanupStreamOnly();
    this.releaseWakeLock();
    this.tracker.reset();
  }

  _cleanupStreamOnly() {
    if (this.source) {
      try {
        this.source.disconnect();
      } catch (_) {}
      this.source = null;
    }
    if (this.highpass) {
      try {
        this.highpass.disconnect();
      } catch (_) {}
      this.highpass = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
  }

  _readTimeDomainData() {
    if (typeof this.analyser.getFloatTimeDomainData === 'function') {
      this.analyser.getFloatTimeDomainData(this.floatBuffer);
    } else {
      // Фоллбэк для старых версий WebKit
      this.analyser.getByteTimeDomainData(this.byteBuffer);
      for (let i = 0; i < this.byteBuffer.length; i++) {
        this.floatBuffer[i] = (this.byteBuffer[i] - 128) / 128;
      }
    }
  }

  _loop() {
    if (!this.isRunning || !this.analyser || !this.audioCtx) return;

    // Если iOS временно перевела AudioContext в interrupted/suspended после звонка/уведомления
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }

    this._readTimeDomainData();

    // Всегда используем реальный динамический sampleRate из AudioContext (48000 Гц на iPhone и т.д.)
    const actualSampleRate = this.audioCtx.sampleRate;
    const raw = this.detector.detect(this.floatBuffer, actualSampleRate, this.rmsThreshold);

    let smoothedFreq = null;
    if (raw.frequency !== null && raw.clarity >= 0.65) {
      smoothedFreq = this.tracker.updateFrequency(raw.frequency);
    }

    if (this.onAnalysis) {
      this.onAnalysis({
        frequency: smoothedFreq,
        rawFrequency: raw.frequency,
        rms: raw.rms,
        clarity: raw.clarity,
        sampleRate: actualSampleRate,
        timestamp: performance.now(),
      });
    }

    this.rafId = requestAnimationFrame(() => this._loop());
  }

  /**
   * Screen Wake Lock API с безопасной обработкой ошибок
   */
  async requestWakeLock() {
    if (!('wakeLock' in navigator) || !navigator.wakeLock?.request) {
      return false;
    }
    try {
      if (this.wakeLock) return true;
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
      return true;
    } catch (_) {
      // Например, режим энергосбережения iOS или вкладка неактивна — безопасно игнорируем
      this.wakeLock = null;
      return false;
    }
  }

  async releaseWakeLock() {
    if (!this.wakeLock) return;
    try {
      await this.wakeLock.release();
    } catch (_) {}
    this.wakeLock = null;
  }

  _handleVisibilityChange() {
    if (document.visibilityState === 'visible' && this.isRunning) {
      this.requestWakeLock();
      if (this.audioCtx && this.audioCtx.state !== 'running') {
        this.audioCtx.resume().catch(() => {});
      }
    }
  }

  /**
   * Воспроизведение эталонного тембра гитарной струны при клике на струну в пресете.
   */
  playReferenceString(freq, duration = 2.0) {
    this.unlockAudioContextSync();
    const ctx = this.audioCtx;
    const sr = ctx.sampleRate;
    const length = Math.floor(sr * duration);
    const buffer = ctx.createBuffer(1, length, sr);
    const ch = buffer.getChannelData(0);

    const pluckPos = 0.18;
    const maxHarm = Math.min(16, Math.floor((sr * 0.44) / freq));
    const twoPiF = (2 * Math.PI * freq) / sr;
    const attack = Math.floor(0.004 * sr);

    for (let k = 1; k <= maxHarm; k++) {
      const comb = Math.abs(Math.sin(Math.PI * k * pluckPos));
      // Усиление 2-4 гармоник делает басовые ноты (D2-A2) хорошо слышимыми на динамике iPhone
      const boost = freq < 130 && k >= 2 && k <= 4 ? 1.4 : 1.0;
      let env = (comb / Math.pow(k, 1.12)) * boost;
      const tau = duration / (1.1 + 0.55 * k);
      const decayMul = Math.exp(-1 / (tau * sr));
      const step = twoPiF * k;
      let phase = 0;

      for (let i = 0; i < length; i++) {
        ch[i] += Math.sin(phase) * env;
        phase += step;
        env *= decayMul;
      }
    }

    let peak = 0;
    for (let i = 0; i < length; i++) {
      if (i < attack) ch[i] *= i / attack;
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    const scale = peak > 0 ? 0.45 / peak : 0.4;
    for (let i = 0; i < length; i++) {
      ch[i] *= scale;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start();
  }
}
