/**
 * Аудио-движок хроматического гитарного тюнера (Web Audio API + YIN DSP) — v5
 * - Масштабно-инвариантный YIN с адаптивным порогом шума (слышит даже очень тихие микрофоны до -88 dBFS при autoGainControl: false)
 * - Всегда свежий AudioContext при новом запуске микрофона (устраняет немой буфер Safari после переподключения)
 * - Автоматический фоллбэк с RAW-режима микрофона на стандартный режим ОС ({ audio: true }), если аудиодрайвер отдает нули в RAW
 * - Ручной переключатель режима усиления ОС (RAW без шумодава / Стандартное усиление ОС)
 * - Замыкание графа через zeroGain(0) в audioContext.destination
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

export function midiToFreq(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

export function freqToMidi(freq, a4 = 440) {
  return 69 + 12 * Math.log2(freq / a4);
}

export function calcCents(currentFreq, targetFreq) {
  return 1200 * Math.log2(currentFreq / targetFreq);
}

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
 * Детектор основного тона методом YIN с адаптивным отслеживанием фонового шума.
 * YIN математически инвариантен к громкости сигнала — поэтому мы не режем тихие микрофоны
 * высоким фиксированным порогом RMS, а отсеиваем шум по периодичности (clarity) и адаптивному шумовому полу.
 */
export class YinDetector {
  constructor({ minFreq = 48, maxFreq = 1000, threshold = 0.17 } = {}) {
    this.minFreq = minFreq;
    this.maxFreq = maxFreq;
    this.threshold = threshold;
    this.maxTauCapacity = 2200;
    this.diff = new Float32Array(this.maxTauCapacity);
    this.cmndf = new Float32Array(this.maxTauCapacity);
    this.noiseFloor = 0.00005;
  }

  resetNoiseFloor() {
    this.noiseFloor = 0.00005;
  }

  detect(fullBuffer, sampleRate) {
    const tauMin = Math.max(2, Math.floor(sampleRate / this.maxFreq));
    const tauMax = Math.min(this.maxTauCapacity - 3, Math.ceil(sampleRate / this.minFreq));

    const desiredWindow = Math.min(2560, fullBuffer.length - tauMax - 2);
    if (desiredWindow < 512) {
      return { frequency: null, rms: 0, peak: 0, clarity: 0 };
    }

    const startOffset = fullBuffer.length - (desiredWindow + tauMax + 2);

    // 1. Вычисляем RMS и пик с удалением постоянной составляющей (DC offset)
    let mean = 0;
    const rmsLen = desiredWindow + tauMax;
    for (let i = 0; i < rmsLen; i++) {
      mean += fullBuffer[startOffset + i];
    }
    mean /= rmsLen;

    let sumSquares = 0;
    let peak = 0;
    for (let i = 0; i < rmsLen; i++) {
      const rawSample = fullBuffer[startOffset + i];
      const absRaw = Math.abs(rawSample);
      if (absRaw > peak) peak = absRaw;
      const v = rawSample - mean;
      sumSquares += v * v;
    }
    const rms = Math.sqrt(sumSquares / rmsLen);

    // Отсекаем только абсолютную цифровую тишину (-94 dBFS), чтобы слышать даже самые тихие микрофоны без AGC
    if (rms < 0.00002) {
      this.noiseFloor = Math.max(0.000015, this.noiseFloor * 0.95 + rms * 0.05);
      return { frequency: null, rms, peak, clarity: 0 };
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

    // 3. Абсолютный порог YIN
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

    // Мягкий фоллбэк на затухающей струне или шумной комнате
    if (tauEstimate === -1) {
      let minVal = 0.38;
      for (let tau = tauMin + 1; tau < tauMax; tau++) {
        if (cmndf[tau] < minVal && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] <= cmndf[tau + 1]) {
          minVal = cmndf[tau];
          tauEstimate = tau;
        }
      }
    }

    // Если сигнал апериодический (фоновый шум комнаты), обновляем оценку уровня шума
    if (tauEstimate === -1) {
      this.noiseFloor = Math.min(0.015, this.noiseFloor * 0.92 + rms * 0.08);
      return { frequency: null, rms, peak, clarity: 0 };
    }

    // Защита от ослабленного основного тона басовых струн на микрофоне смартфона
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
          if (cmndf[bestSub] < cmndf[tauEstimate] * 0.45) {
            tauEstimate = bestSub;
            break;
          }
        }
      }
    }

    const clarity = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));

    // Если периодичность слабая, обновляем шумовой пол
    if (clarity < 0.54) {
      this.noiseFloor = Math.min(0.015, this.noiseFloor * 0.94 + rms * 0.06);
      return { frequency: null, rms, peak, clarity };
    }

    // Адаптивный гейт против тихого периодического гула сети 50 Гц / кулера в паузах:
    // чистый тон (clarity >= 0.80) пропускаем от самых малых уровней, менее чистый — если он заметно выше шумового пола
    const dynamicGate = Math.max(0.00003, this.noiseFloor * (clarity >= 0.80 ? 1.15 : 1.55));
    if (rms < dynamicGate) {
      return { frequency: null, rms, peak, clarity: 0 };
    }

    // Медленно опускаем noiseFloor, если сигнал вдруг оказался тише старого порога
    if (rms < this.noiseFloor) {
      this.noiseFloor = rms * 0.8;
    }

    // 4. Параболическая интерполяция по d(tau)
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
      return { frequency: null, rms, peak, clarity: 0 };
    }

    return { frequency, rms, peak, clarity };
  }
}

/**
 * Сглаживатель показаний (медианный фильтр выбросов + адаптивный EMA).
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
    const alpha = diffCents > 14 ? 0.34 : 0.22;
    this.emaFreq = this.emaFreq + alpha * (median - this.emaFreq);
    return this.emaFreq;
  }

  smoothCents(targetCents) {
    const clamped = Math.max(-50, Math.min(50, targetCents));
    this.emaCents = this.emaCents + 0.26 * (clamped - this.emaCents);
    return this.emaCents;
  }
}

/**
 * Главный контроллер Web Audio API + Wake Lock API + авто-фоллбэк драйвера микрофона.
 */
export class TunerAudioController {
  constructor({ onAnalysis, onStateChange }) {
    this.onAnalysis = onAnalysis;
    this.onStateChange = onStateChange;

    this.audioCtx = null;
    this.stream = null;
    this.source = null;
    this.highpass = null;
    this.lowpass = null;
    this.analyser = null;
    this.zeroGain = null;
    this.floatBuffer = null;
    this.byteBuffer = null;

    this.detector = new YinDetector({ minFreq: 48, maxFreq: 1000, threshold: 0.17 });
    this.tracker = new PitchTracker();

    this.isRunning = false;
    this.isInterrupted = false;
    // useOsAgc = false -> чистый RAW без шумодава Apple; true -> стандартный режим ОС с автоусилением (спасает тихие драйверы ПК/Android)
    this.useOsAgc = false;
    this.selectedDeviceId = '';
    this.activeMicLabel = '';
    this.rafId = null;
    this.wakeLock = null;

    this.zeroFramesCount = 0;
    this.triedAgcFallback = false;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    window.addEventListener('pageshow', this._onVisibilityChange);
  }

  _configureAudioSession() {
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'play-and-record';
      } catch (_) {}
    }
  }

  /**
   * Синхронно создает / будит AudioContext внутри клика пользователя (без запуска буфера 22050 Гц до getUserMedia,
   * чтобы не сбивать частоту дискретизации входного аудио-тракта iOS/Windows).
   */
  unlockAudioContextSync(forceFreshContext = false) {
    this._configureAudioSession();

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      const err = new Error('Web Audio API не поддерживается в этом браузере.');
      err.code = 'UNSUPPORTED_AUDIO';
      throw err;
    }

    if (forceFreshContext && this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch (_) {}
      this.audioCtx = null;
    }

    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AudioCtx();
      this.audioCtx.addEventListener('statechange', () => {
        if (!this.isRunning || !this.audioCtx) return;
        if (this.audioCtx.state === 'interrupted' || this.audioCtx.state === 'suspended') {
          this._notifyState('interrupted');
        } else if (this.audioCtx.state === 'running' && this.isStreamHealthy()) {
          this.isInterrupted = false;
          this._notifyState('running');
        }
      });
    }

    return this.audioCtx.resume();
  }

  isStreamHealthy() {
    if (!this.stream || !this.stream.active) return false;
    const tracks = this.stream.getAudioTracks();
    if (!tracks.length) return false;
    return tracks.some((t) => t.readyState === 'live' && t.enabled);
  }

  async getAudioInputDevices() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audioinput');
    } catch (_) {
      return [];
    }
  }

  _notifyState(status, extra = {}) {
    if (status === 'interrupted') {
      this.isInterrupted = true;
    } else if (status === 'running') {
      this.isInterrupted = false;
    }
    if (this.onStateChange) {
      this.onStateChange({
        status,
        micLabel: this.activeMicLabel,
        deviceId: this.selectedDeviceId,
        useOsAgc: this.useOsAgc,
        ...extra,
      });
    }
  }

  _buildConstraints(deviceId, useOsAgc) {
    const audio = useOsAgc
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        }
      : {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
    if (deviceId) {
      audio.deviceId = { exact: deviceId };
    }
    return { audio };
  }

  /**
   * Запуск микрофона и анализатора строго из обработчика клика пользователя.
   * Всегда пересоздает чистый AudioContext (предотвращает залипание Safari после остановки/паузы).
   */
  async startTunerFromGesture(deviceId = this.selectedDeviceId) {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._cleanupStreamOnly();

    // Всегда создаем свежий AudioContext синхронно внутри жеста клика
    const initialResumePromise = this.unlockAudioContextSync(true);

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

    this.selectedDeviceId = deviceId || '';

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(
        this._buildConstraints(this.selectedDeviceId, this.useOsAgc)
      );
    } catch (err) {
      const isConstraintErr =
        err &&
        (err.name === 'OverconstrainedError' ||
          err.name === 'ConstraintNotSatisfiedError' ||
          err.name === 'NotFoundError');
      if (isConstraintErr) {
        this.selectedDeviceId = '';
        try {
          stream = await navigator.mediaDevices.getUserMedia(
            this._buildConstraints('', this.useOsAgc)
          );
        } catch (_) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } else {
        throw err;
      }
    }

    try {
      await initialResumePromise;
    } catch (_) {}
    if (this.audioCtx && this.audioCtx.state !== 'running') {
      try {
        await this.audioCtx.resume();
      } catch (_) {}
    }

    this._buildAudioGraph(stream);

    this.detector.resetNoiseFloor();
    this.tracker.reset();
    this.zeroFramesCount = 0;
    this.triedAgcFallback = false;
    this.isRunning = true;
    this.isInterrupted = false;

    this.requestWakeLock();
    this._notifyState('running');
    this._loop();

    return {
      sampleRate: this.audioCtx.sampleRate,
      fftSize: this.analyser.fftSize,
      micLabel: this.activeMicLabel,
    };
  }

  async setOsAgcMode(enableAgc) {
    this.useOsAgc = Boolean(enableAgc);
    if (this.isRunning) {
      await this.startTunerFromGesture(this.selectedDeviceId);
    }
  }

  _buildAudioGraph(stream) {
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    this.activeMicLabel = track?.label || 'Микрофон по умолчанию';

    if (track) {
      track.addEventListener('ended', () => {
        if (this.isRunning) {
          this._handleInterruptedStream();
        }
      });
      track.addEventListener('mute', () => {
        if (this.isRunning) {
          this._notifyState('interrupted');
        }
      });
      track.addEventListener('unmute', () => {
        if (this.isRunning && this.audioCtx?.state === 'running') {
          this._notifyState('running');
        }
      });
    }

    this.source = this.audioCtx.createMediaStreamSource(stream);

    // Полосовой фильтр гитарного диапазона (40 Гц – 2800 Гц)
    this.highpass = this.audioCtx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 40;
    this.highpass.Q.value = 0.707;

    this.lowpass = this.audioCtx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.lowpass.frequency.value = 2800;
    this.lowpass.Q.value = 0.707;

    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 8192;
    this.analyser.smoothingTimeConstant = 0;

    // Замыкаем граф в destination через нулевой гейн (защита от заморозки AnalyserNode в WebKit)
    this.zeroGain = this.audioCtx.createGain();
    this.zeroGain.gain.value = 0;

    this.source.connect(this.highpass);
    this.highpass.connect(this.lowpass);
    this.lowpass.connect(this.analyser);
    this.analyser.connect(this.zeroGain);
    this.zeroGain.connect(this.audioCtx.destination);

    if (!this.floatBuffer || this.floatBuffer.length !== this.analyser.fftSize) {
      this.floatBuffer = new Float32Array(this.analyser.fftSize);
      this.byteBuffer = new Uint8Array(this.analyser.fftSize);
    }
  }

  stopTuner() {
    this.isRunning = false;
    this.isInterrupted = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._cleanupStreamOnly();
    if (this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch (_) {}
      this.audioCtx = null;
    }
    this.releaseWakeLock();
    this.tracker.reset();
    this._notifyState('stopped');
  }

  _cleanupStreamOnly() {
    for (const nodeName of ['source', 'highpass', 'lowpass', 'analyser', 'zeroGain']) {
      const node = this[nodeName];
      if (node) {
        try {
          node.disconnect();
        } catch (_) {}
        this[nodeName] = null;
      }
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_) {}
      });
      this.stream = null;
    }
  }

  _readTimeDomainData() {
    if (typeof this.analyser.getFloatTimeDomainData === 'function') {
      this.analyser.getFloatTimeDomainData(this.floatBuffer);
    } else {
      this.analyser.getByteTimeDomainData(this.byteBuffer);
      for (let i = 0; i < this.byteBuffer.length; i++) {
        this.floatBuffer[i] = (this.byteBuffer[i] - 128) / 128;
      }
    }
  }

  _loop() {
    if (!this.isRunning || !this.analyser || !this.audioCtx) return;

    if (this.audioCtx.state !== 'running') {
      this.audioCtx.resume().catch(() => {});
    }

    if (!this.isStreamHealthy()) {
      if (!this.isInterrupted) {
        this._handleInterruptedStream();
      }
      this.rafId = requestAnimationFrame(() => this._loop());
      return;
    }

    this._readTimeDomainData();

    const actualSampleRate = this.audioCtx.sampleRate;
    const raw = this.detector.detect(this.floatBuffer, actualSampleRate);

    // Если драйвер аудиокарты в RAW-режиме выдает абсолютные нули дольше 2.2 сек (135 кадров),
    // автоматически переключаемся на стандартный поток ОС ({ audio: true }) с автоусилением!
    if (raw.peak === 0) {
      this.zeroFramesCount += 1;
      if (this.zeroFramesCount === 135 && !this.triedAgcFallback) {
        this.triedAgcFallback = true;
        this._fallbackToStandardOsStream();
      } else if (this.zeroFramesCount >= 240 && !this.isInterrupted) {
        this._notifyState('interrupted', { reason: 'silent_driver' });
      }
    } else {
      if (this.isInterrupted) {
        this.isInterrupted = false;
        this._notifyState('running');
      }
      this.zeroFramesCount = 0;
    }

    let smoothedFreq = null;
    if (raw.frequency !== null) {
      smoothedFreq = this.tracker.updateFrequency(raw.frequency);
    }

    if (this.onAnalysis) {
      this.onAnalysis({
        frequency: smoothedFreq,
        rawFrequency: raw.frequency,
        rms: raw.rms,
        peak: raw.peak,
        clarity: raw.clarity,
        sampleRate: actualSampleRate,
        timestamp: performance.now(),
      });
    }

    this.rafId = requestAnimationFrame(() => this._loop());
  }

  async _fallbackToStandardOsStream() {
    if (!this.isRunning || document.visibilityState !== 'visible') return;
    try {
      if (this.audioCtx && this.audioCtx.state !== 'running') {
        await this.audioCtx.resume();
      }
      const audio = this.selectedDeviceId
        ? { deviceId: { ideal: this.selectedDeviceId } }
        : true;
      const fallbackStream = await navigator.mediaDevices.getUserMedia({ audio });
      if (!this.isRunning) {
        fallbackStream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.useOsAgc = true;
      this._cleanupStreamOnly();
      this._buildAudioGraph(fallbackStream);
      this.detector.resetNoiseFloor();
      this.zeroFramesCount = 0;
      this._notifyState('running', { autoSwitchedToAgc: true });
    } catch (_) {
      this._notifyState('interrupted');
    }
  }

  _handleInterruptedStream() {
    this._notifyState('interrupted');
    if (document.visibilityState === 'visible') {
      this._fallbackToStandardOsStream();
    }
  }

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
      if (!this.isStreamHealthy() || (this.audioCtx && this.audioCtx.state !== 'running')) {
        this._handleInterruptedStream();
      }
    }
  }

  playReferenceString(freq, duration = 2.0) {
    this.unlockAudioContextSync(false);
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
