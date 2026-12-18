/**
 * Аудио-движок хроматического гитарного тюнера (Web Audio API + YIN DSP)
 * Оптимизировано под iOS Safari (WebKit), PWA на экране «Домой», Android и ПК:
 * - Строго синхронная инициализация AudioContext и audioContext.resume() внутри клика пользователя
 * - Явная конфигурация navigator.audioSession.type = 'play-and-record' (iOS 17+)
 * - Замыкание графа через zeroGain (gain = 0) в audioContext.destination (защита от WebKit GC / заморозки AnalyserNode)
 * - Автоматическое обнаружение и восстановление оборванного микрофона (interrupted / track ended / zero-buffer watchdog)
 * - Полосовая фильтрация (40 Гц – 2600 Гц) + повышенная чувствительность для работы при autoGainControl: false
 * - Алгоритм YIN (48 Гц – 1000 Гц) с параболической интерполяцией и защитой от ошибок на октаву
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
 * Детектор основного тона методом YIN (de Cheveigné & Kawahara).
 */
export class YinDetector {
  constructor({ minFreq = 48, maxFreq = 1000, threshold = 0.16 } = {}) {
    this.minFreq = minFreq;
    this.maxFreq = maxFreq;
    this.threshold = threshold;
    this.maxTauCapacity = 2200;
    this.diff = new Float32Array(this.maxTauCapacity);
    this.cmndf = new Float32Array(this.maxTauCapacity);
  }

  detect(fullBuffer, sampleRate, rmsThreshold = 0.0018) {
    const tauMin = Math.max(2, Math.floor(sampleRate / this.maxFreq));
    const tauMax = Math.min(this.maxTauCapacity - 3, Math.ceil(sampleRate / this.minFreq));

    const desiredWindow = Math.min(3072, fullBuffer.length - tauMax - 2);
    if (desiredWindow < 512) {
      return { frequency: null, rms: 0, peak: 0, clarity: 0 };
    }

    const startOffset = fullBuffer.length - (desiredWindow + tauMax + 2);

    // 1. Вычисляем RMS и пиковую амплитуду сигнала с удалением DC offset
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

    if (rms < rmsThreshold) {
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

    // Мягкий фоллбэк для тихих микрофонов (при autoGainControl: false) и затухающего сустейна
    if (tauEstimate === -1) {
      let minVal = 0.36;
      for (let tau = tauMin + 1; tau < tauMax; tau++) {
        if (cmndf[tau] < minVal && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] <= cmndf[tau + 1]) {
          minVal = cmndf[tau];
          tauEstimate = tau;
        }
      }
    }

    if (tauEstimate === -1) {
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
          if (cmndf[bestSub] < cmndf[tauEstimate] * 0.44) {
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
    const alpha = diffCents > 14 ? 0.32 : 0.2;
    this.emaFreq = this.emaFreq + alpha * (median - this.emaFreq);
    return this.emaFreq;
  }

  smoothCents(targetCents) {
    const clamped = Math.max(-50, Math.min(50, targetCents));
    this.emaCents = this.emaCents + 0.25 * (clamped - this.emaCents);
    return this.emaCents;
  }
}

/**
 * Главный контроллер Web Audio API + Wake Lock API + авто-восстановление потока.
 */
export class TunerAudioController {
  constructor({ onAnalysis, onStateChange }) {
    this.onAnalysis = onAnalysis;
    this.onStateChange = onStateChange;

    this.audioCtx = null;
    this.stream = null;
    this.source = null;
    this.preGain = null;
    this.highpass = null;
    this.lowpass = null;
    this.analyser = null;
    this.zeroGain = null;
    this.floatBuffer = null;
    this.byteBuffer = null;

    this.detector = new YinDetector({ minFreq: 48, maxFreq: 1000, threshold: 0.16 });
    this.tracker = new PitchTracker();

    this.isRunning = false;
    this.isInterrupted = false;
    this.selectedDeviceId = '';
    this.activeMicLabel = '';
    this.rafId = null;
    // Повышенная чувствительность (0.0018 вместо 0.0075), так как autoGainControl отключен
    this.rmsThreshold = 0.0018;
    this.clarityThreshold = 0.56;
    this.wakeLock = null;

    // Watchdog против «немого» буфера нулей в WebKit после сворачивания / переключения аудио
    this.zeroFramesCount = 0;
    this.recoveryAttempted = false;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    window.addEventListener('pageshow', this._onVisibilityChange);
  }

  _configureAudioSession() {
    // iOS 17+ AudioSession API: разрешает одновременный захват микрофона и звук камертона
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'play-and-record';
      } catch (_) {}
    }
  }

  /**
   * КРИТИЧНО ДЛЯ iOS SAFARI:
   * Вызывается СТРОГО СИНХРОННО в первой строке обработчика клика до любых await / getUserMedia.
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

    const resumePromise = this.audioCtx.resume();

    try {
      const silent = this.audioCtx.createBuffer(1, 1, 22050);
      const src = this.audioCtx.createBufferSource();
      src.buffer = silent;
      src.connect(this.audioCtx.destination);
      src.start(0);
    } catch (_) {}

    return resumePromise;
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
        ...extra,
      });
    }
  }

  /**
   * Полный запуск микрофона и анализатора (вызывается из обработчика клика по кнопке).
   */
  async startTunerFromGesture(deviceId = this.selectedDeviceId, forceFreshContext = false) {
    // Шаг 1: Синхронная разблокировка AudioContext ДО любых await!
    const initialResumePromise = this.unlockAudioContextSync(forceFreshContext);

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

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._cleanupStreamOnly();

    this.selectedDeviceId = deviceId || '';

    const baseAudioConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    if (this.selectedDeviceId) {
      baseAudioConstraints.deviceId = { exact: this.selectedDeviceId };
    }

    // Шаг 2: Запрос микрофона с каскадным фоллбэком констрейнтов
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints });
    } catch (err) {
      const isConstraintErr =
        err &&
        (err.name === 'OverconstrainedError' ||
          err.name === 'ConstraintNotSatisfiedError' ||
          err.name === 'NotFoundError');
      if (isConstraintErr) {
        this.selectedDeviceId = '';
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          });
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
    if (this.audioCtx.state !== 'running') {
      try {
        await this.audioCtx.resume();
      } catch (_) {}
    }

    this._buildAudioGraph(stream);

    this.tracker.reset();
    this.zeroFramesCount = 0;
    this.recoveryAttempted = false;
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

    // Программное предусиление x2.2 компенсирует тихий вход при отключенном autoGainControl,
    // не искажая форму волны и периодичность для YIN
    this.preGain = this.audioCtx.createGain();
    this.preGain.gain.value = 2.2;

    // Полосовой фильтр гитарного диапазона:
    // Highpass 40 Гц (убирает гул рук/стола, сохраняя Drop C = 65.4 Гц)
    this.highpass = this.audioCtx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 40;
    this.highpass.Q.value = 0.707;

    // Lowpass 2600 Гц (отсекает высокочастотный шип комнаты/микрофона, резко повышая точность YIN)
    this.lowpass = this.audioCtx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.lowpass.frequency.value = 2600;
    this.lowpass.Q.value = 0.707;

    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 8192;
    this.analyser.smoothingTimeConstant = 0;

    // КРИТИЧНО ДЛЯ WEBKIT / iOS SAFARI:
    // Замыкаем AnalyserNode через нулевой GainNode в audioCtx.destination!
    // Без этого WebKit может перестать прокачивать сэмплы через граф (буфер из одних нулей)
    // без какого-либо звука в динамиках (gain = 0).
    this.zeroGain = this.audioCtx.createGain();
    this.zeroGain.gain.value = 0;

    this.source.connect(this.preGain);
    this.preGain.connect(this.highpass);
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
    this.releaseWakeLock();
    this.tracker.reset();
    this._notifyState('stopped');
  }

  _cleanupStreamOnly() {
    for (const nodeName of ['source', 'preGain', 'highpass', 'lowpass', 'analyser', 'zeroGain']) {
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

    // В iOS WebKit статус бывает 'interrupted' (не только 'suspended'!)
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
    const raw = this.detector.detect(this.floatBuffer, actualSampleRate, this.rmsThreshold);

    // Watchdog: у реального живого микрофона peak никогда не равен строго 0.0 более 90 кадров подряд
    if (raw.peak === 0) {
      this.zeroFramesCount += 1;
      if (this.zeroFramesCount === 100 && !this.recoveryAttempted) {
        this.recoveryAttempted = true;
        this._attemptSilentRecovery();
      } else if (this.zeroFramesCount >= 180 && !this.isInterrupted) {
        this._notifyState('interrupted', { reason: 'silent_stream' });
      }
    } else {
      if (this.zeroFramesCount >= 100 || this.isInterrupted) {
        this.isInterrupted = false;
        this._notifyState('running');
      }
      this.zeroFramesCount = 0;
      this.recoveryAttempted = false;
    }

    let smoothedFreq = null;
    if (raw.frequency !== null && raw.clarity >= this.clarityThreshold) {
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

  async _attemptSilentRecovery() {
    if (!this.isRunning || document.visibilityState !== 'visible') return;
    try {
      if (this.audioCtx && this.audioCtx.state !== 'running') {
        await this.audioCtx.resume();
      }
      if (!this.isStreamHealthy() || this.zeroFramesCount >= 100) {
        const constraints = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
        if (this.selectedDeviceId) {
          constraints.deviceId = { ideal: this.selectedDeviceId };
        }
        const freshStream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
        if (!this.isRunning) {
          freshStream.getTracks().forEach((t) => t.stop());
          return;
        }
        this._cleanupStreamOnly();
        this._buildAudioGraph(freshStream);
        this.zeroFramesCount = 0;
        if (this.audioCtx.state === 'running') {
          this._notifyState('running');
        }
      }
    } catch (_) {
      this._notifyState('interrupted');
    }
  }

  _handleInterruptedStream() {
    this._notifyState('interrupted');
    if (document.visibilityState === 'visible') {
      this._attemptSilentRecovery();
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
      this._attemptSilentRecovery();
    }
  }

  /**
   * Воспроизведение эталонного тембра гитарной струны при клике на струну в пресете.
   */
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
