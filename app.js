import {
  TUNING_PRESETS,
  TunerAudioController,
  midiToFreq,
  freqToMidi,
  calcCents,
  midiToNoteParts,
} from './audio-engine.js';

// ==================== СОСТОЯНИЕ ПРИЛОЖЕНИЯ ====================
const state = {
  presetId: 'standard',
  lockedStringNum: null, // null = автоматическое хроматическое определение
  a4: 440,
  playRefTone: true,
  tunedStrings: new Set(), // номера настроенных струн в текущем строе

  // Текущие отображаемые параметры
  hasActivePitch: false,
  lastPitchAt: 0,
  inTuneSince: 0,
  displayCents: 0,
  rawCents: 0,
  zone: 'idle', // 'idle' | 'tuned' | 'warn' | 'danger'
  activeStringNum: null,
};

const HOLD_MS = 1450; // удержание последних показаний после затухания струны

// ==================== DOM-ЭЛЕМЕНТЫ ====================
const startScreen = document.getElementById('startScreen');
const tunerScreen = document.getElementById('tunerScreen');
const startTunerBtn = document.getElementById('startTunerBtn');
const startBtnText = document.getElementById('startBtnText');
const previewModeBtn = document.getElementById('previewModeBtn');

const errorCard = document.getElementById('errorCard');
const errorTitle = document.getElementById('errorTitle');
const errorMessage = document.getElementById('errorMessage');
const errorSteps = document.getElementById('errorSteps');

const toggleMicTopBtn = document.getElementById('toggleMicTopBtn');
const micStateLabel = document.getElementById('micStateLabel');
const inlineAlert = document.getElementById('inlineAlert');

const a4DecBtn = document.getElementById('a4DecBtn');
const a4IncBtn = document.getElementById('a4IncBtn');
const a4ResetBtn = document.getElementById('a4ResetBtn');
const a4HzText = document.getElementById('a4HzText');
const refSoundToggleBtn = document.getElementById('refSoundToggleBtn');

const meterCard = document.getElementById('meterCard');
const arcCanvas = document.getElementById('arcCanvas');
const stringMatchPill = document.getElementById('stringMatchPill');
const noteChar = document.getElementById('noteChar');
const noteSharp = document.getElementById('noteSharp');
const noteOct = document.getElementById('noteOct');

const linearFill = document.getElementById('linearFill');
const linearThumb = document.getElementById('linearThumb');
const tuningHintPill = document.getElementById('tuningHintPill');
const centsReadout = document.getElementById('centsReadout');
const hintAction = document.getElementById('hintAction');

const currentFreqText = document.getElementById('currentFreqText');
const targetFreqText = document.getElementById('targetFreqText');
const rmsFill = document.getElementById('rmsFill');

const autoModeBtn = document.getElementById('autoModeBtn');
const presetTabs = document.getElementById('presetTabs');
const stringsGrid = document.getElementById('stringsGrid');

// ==================== КОНТРОЛЛЕР АУДИО ====================
const audioController = new TunerAudioController({
  onAnalysis: handleAudioFrame,
});

// ==================== ПРОВЕРКА HTTPS И ОШИБОК НА РУССКОМ ЯЗЫКЕ ====================
function isLocalhostOrigin() {
  return (
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === '[::1]'
  );
}

function showRussianError(title, message, steps = []) {
  errorTitle.textContent = title;
  errorMessage.textContent = message;
  errorSteps.innerHTML = '';
  steps.forEach((step) => {
    const li = document.createElement('li');
    li.textContent = step;
    errorSteps.appendChild(li);
  });
  errorCard.classList.remove('hidden');
}

function hideError() {
  errorCard.classList.add('hidden');
}

function explainMicrophoneError(err) {
  const code = err?.code || err?.name || '';

  if (code === 'INSECURE_CONTEXT' || (!window.isSecureContext && !isLocalhostOrigin())) {
    showRussianError(
      'Требуется защищенное соединение HTTPS',
      'Браузеры (особенно iOS Safari и Chrome) блокируют доступ к микрофону на страницах, открытых по обычному HTTP.',
      [
        'Откройте приложение по защищенному адресу https://... (например, через задеплоенный хостинг, Cloudflare Tunnel или ngrok).',
        'При локальной разработке на компьютере открывайте именно http://localhost (не локальный IP-адрес).',
      ]
    );
    return;
  }

  if (code === 'NotAllowedError' || code === 'PermissionDeniedError' || code === 'SecurityError') {
    showRussianError(
      'Доступ к микрофону запрещен',
      'Разрешите использование микрофона, чтобы тюнер мог слышать струны гитары:',
      [
        'На iPhone (Safari): нажмите значок «АА» или иконку настроек слева в адресной строке → «Настройки веб-сайта» → «Микрофон» → «Разрешить».',
        'Либо откройте Настройки iOS → Приложения → Safari → Микрофон → выберите «Разрешить» или «Спрашивать».',
        'На Android / ПК: нажмите на значок замка слева от адреса сайта → включите «Микрофон» и нажмите «Включить тюнер» снова.',
      ]
    );
    return;
  }

  if (code === 'NotFoundError' || code === 'DevicesNotFoundError') {
    showRussianError(
      'Микрофон не найден',
      'На устройстве не обнаружено подключенного аудиовхода.',
      [
        'Проверьте подключение микрофона или гарнитуры и разрешите его использование в настройках системы.',
        'Вы также можете открыть режим камертона ниже, чтобы настроить гитару на слух.',
      ]
    );
    return;
  }

  if (code === 'NotReadableError' || code === 'TrackStartError') {
    showRussianError(
      'Микрофон занят другим приложением',
      'Аудиовход сейчас монопольно используется другой программой или звонком.',
      [
        'Закройте другие приложения записи звука или видеозвонков и попробуйте снова.',
      ]
    );
    return;
  }

  showRussianError(
    'Не удалось запустить микрофон',
    err?.message || 'Произошла неизвестная ошибка при инициализации аудио.',
    [
      'Убедитесь, что сайт открыт в современном браузере (Safari 15+, Chrome, Edge) по протоколу HTTPS или localhost.',
      'Обновите страницу и нажмите «Включить тюнер» еще раз.',
    ]
  );
}

// Проверяем HTTPS сразу при загрузке стартового экрана
if (!window.isSecureContext && !isLocalhostOrigin()) {
  explainMicrophoneError({ code: 'INSECURE_CONTEXT' });
}

// ==================== ОТРИСОВКА ПРЕСЕТОВ И СТРУН ====================
function renderPresets() {
  presetTabs.innerHTML = '';
  Object.values(TUNING_PRESETS).forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    btn.ariaSelected = String(preset.id === state.presetId);
    btn.className = `preset-tab ${preset.id === state.presetId ? 'active' : ''}`;
    btn.innerHTML = `
      <span class="p-name">${preset.name}</span>
      <span class="p-notes">${preset.shortNotes}</span>
    `;
    btn.addEventListener('click', () => {
      state.presetId = preset.id;
      state.lockedStringNum = null;
      state.tunedStrings.clear();
      renderPresets();
      renderStrings();
      updateStringModeUI();
    });
    presetTabs.appendChild(btn);
  });
}

function renderStrings() {
  const preset = TUNING_PRESETS[state.presetId];
  stringsGrid.innerHTML = '';

  preset.strings.forEach((str) => {
    const hz = midiToFreq(str.midi, state.a4);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.num = String(str.num);

    const classes = ['string-btn'];
    if (state.lockedStringNum === str.num) classes.push('locked');
    if (state.activeStringNum === str.num && state.hasActivePitch) {
      classes.push('sounding');
      if (state.zone === 'tuned') classes.push('in-tune');
    }
    if (state.tunedStrings.has(str.num)) classes.push('tuned-done');

    btn.className = classes.join(' ');
    btn.innerHTML = `
      <span class="s-num">${str.num}-я</span>
      <span class="s-note">${str.name}</span>
      <span class="s-hz">${hz.toFixed(1)}</span>
    `;

    btn.addEventListener('click', () => {
      // При клике можно услышать эталонную ноту и зафиксировать струну (повторный клик снимает фиксацию)
      if (state.playRefTone) {
        try {
          audioController.playReferenceString(hz);
        } catch (_) {}
      }

      if (state.lockedStringNum === str.num) {
        state.lockedStringNum = null;
      } else {
        state.lockedStringNum = str.num;
      }

      updateStringModeUI();
      renderStrings();
    });

    stringsGrid.appendChild(btn);
  });
}

function updateStringButtonHighlights() {
  const buttons = stringsGrid.querySelectorAll('.string-btn');
  buttons.forEach((btn) => {
    const num = Number(btn.dataset.num);
    btn.classList.toggle('locked', state.lockedStringNum === num);
    const isSounding = state.activeStringNum === num && state.hasActivePitch;
    btn.classList.toggle('sounding', isSounding);
    btn.classList.toggle('in-tune', isSounding && state.zone === 'tuned');
    btn.classList.toggle('tuned-done', state.tunedStrings.has(num));
  });
}

function updateStringModeUI() {
  const isAuto = state.lockedStringNum === null;
  autoModeBtn.classList.toggle('active', isAuto);
  autoModeBtn.textContent = isAuto ? 'Авто-выбор струны' : 'Сбросить в Авто';

  if (!state.hasActivePitch) {
    if (isAuto) {
      stringMatchPill.textContent = audioController.isRunning
        ? 'Сыграйте любую струну'
        : 'Нажмите на струну ниже для камертона';
    } else {
      const preset = TUNING_PRESETS[state.presetId];
      const locked = preset.strings.find((s) => s.num === state.lockedStringNum);
      if (locked) {
        const hz = midiToFreq(locked.midi, state.a4);
        const parts = midiToNoteParts(locked.midi);
        stringMatchPill.textContent = `Выбрана ${locked.num}-я струна · ${locked.name}`;
        noteChar.textContent = parts.letter;
        noteSharp.textContent = parts.sharp;
        noteOct.textContent = String(parts.octave);
        targetFreqText.textContent = `${hz.toFixed(2)} Гц`;
      }
    }
  }
}

// ==================== ОБРАБОТКА ПОТОКА ЧАСТОТЫ (DSP -> UI) ====================
function handleAudioFrame({ frequency, rms, timestamp }) {
  // Индикатор громкости входного сигнала микрофона
  const rmsPercent = Math.min(100, Math.max(0, (rms / 0.12) * 100));
  rmsFill.style.width = `${rmsPercent.toFixed(1)}%`;

  if (frequency !== null) {
    state.hasActivePitch = true;
    state.lastPitchAt = timestamp;
    meterCard.classList.remove('fading');

    const preset = TUNING_PRESETS[state.presetId];
    const midiFloat = freqToMidi(frequency, state.a4);

    let targetMidi;
    let matchedString = null;

    if (state.lockedStringNum !== null) {
      // Ручной выбор конкретной струны из пресета
      matchedString = preset.strings.find((s) => s.num === state.lockedStringNum) || null;
      targetMidi = matchedString ? matchedString.midi : Math.round(midiFloat);
    } else {
      // Хроматическое определение ближайшей полутоновой ноты + подсветка ближайшей струны строя
      targetMidi = Math.round(midiFloat);

      let minSemitoneDist = Infinity;
      for (const s of preset.strings) {
        const dist = Math.abs(midiFloat - s.midi);
        if (dist < minSemitoneDist) {
          minSemitoneDist = dist;
          matchedString = s;
        }
      }
    }

    const targetFreq = midiToFreq(targetMidi, state.a4);
    const rawCents = calcCents(frequency, targetFreq);
    const smoothedCents = audioController.tracker.smoothCents(rawCents);

    state.rawCents = rawCents;
    state.displayCents = smoothedCents;

    // Цветовая зона с точностью ±3 cents по спецификации
    const absCents = Math.abs(rawCents);
    let zone = 'danger';
    if (absCents <= 3) {
      zone = 'tuned';
    } else if (absCents <= 12) {
      zone = 'warn';
    }
    state.zone = zone;

    const noteInfo = midiToNoteParts(targetMidi);
    noteChar.textContent = noteInfo.letter;
    noteSharp.textContent = noteInfo.sharp;
    noteOct.textContent = String(noteInfo.octave);

    currentFreqText.textContent = `${frequency.toFixed(1)} Гц`;
    targetFreqText.textContent = `${targetFreq.toFixed(2)} Гц`;

    // Подпись струны в верхней пилюле
    if (state.lockedStringNum !== null && matchedString) {
      state.activeStringNum = matchedString.num;
      stringMatchPill.textContent = `Фиксация: ${matchedString.num}-я струна (${matchedString.name})`;
    } else if (matchedString && Math.abs(midiFloat - matchedString.midi) <= 2.2) {
      state.activeStringNum = matchedString.num;
      if (targetMidi === matchedString.midi) {
        stringMatchPill.textContent = `Звучит ${matchedString.num}-я струна · ${matchedString.name}`;
      } else {
        stringMatchPill.textContent = `Нота ${noteInfo.fullName} · ближ. ${matchedString.num}-я (${matchedString.name})`;
      }
    } else {
      state.activeStringNum = null;
      stringMatchPill.textContent = `Хроматический режим · ${noteInfo.fullName}`;
    }

    // Отметка струны как настроенной при удержании в пределах ±3 cents >= 420 мс
    if (
      zone === 'tuned' &&
      matchedString &&
      targetMidi === matchedString.midi
    ) {
      if (state.inTuneSince === 0) {
        state.inTuneSince = timestamp;
      } else if (timestamp - state.inTuneSince >= 420) {
        state.tunedStrings.add(matchedString.num);
      }
    } else {
      state.inTuneSince = 0;
    }

    // Текст подсказки и центов
    const sign = rawCents > 0.05 ? '+' : '';
    const clampedTextCents = Math.max(-99, Math.min(99, rawCents));
    centsReadout.textContent = `${sign}${clampedTextCents.toFixed(1)} cents`;

    if (zone === 'tuned') {
      hintAction.textContent = 'Точно в строй · Настроено ✓';
    } else if (rawCents < 0) {
      hintAction.textContent = 'Ниже · Подтяни струну ▲';
    } else {
      hintAction.textContent = 'Выше · Опусти струну ▼';
    }

    meterCard.dataset.zone = zone;
    tuningHintPill.dataset.zone = zone;
    updateLinearBar(smoothedCents);
    updateStringButtonHighlights();
    drawArcGauge(smoothedCents, zone, true);
    return;
  }

  // Обработка тишины / плавного затухания после щипка струны
  const elapsed = timestamp - state.lastPitchAt;
  if (state.hasActivePitch && elapsed < HOLD_MS) {
    meterCard.classList.add('fading');
    drawArcGauge(state.displayCents, state.zone, true);
  } else if (state.hasActivePitch && elapsed >= HOLD_MS) {
    resetMeterToIdle();
  } else {
    // Мягкий возврат стрелки к 0 в режиме ожидания
    state.displayCents *= 0.85;
    if (Math.abs(state.displayCents) < 0.1) state.displayCents = 0;
    drawArcGauge(state.displayCents, 'idle', false);
  }
}

function updateLinearBar(cents) {
  const clamped = Math.max(-50, Math.min(50, cents));
  const pct = 50 + clamped; // 0..100%
  linearThumb.style.left = `${pct}%`;

  if (clamped >= 0) {
    linearFill.style.left = '50%';
    linearFill.style.width = `${clamped}%`;
  } else {
    linearFill.style.left = `${50 + clamped}%`;
    linearFill.style.width = `${-clamped}%`;
  }
}

function resetMeterToIdle() {
  state.hasActivePitch = false;
  state.inTuneSince = 0;
  state.zone = 'idle';
  state.activeStringNum = null;

  meterCard.classList.remove('fading');
  meterCard.dataset.zone = 'idle';
  tuningHintPill.dataset.zone = 'idle';

  centsReadout.textContent = '0.0 cents';
  hintAction.textContent = audioController.isRunning
    ? 'Ожидание звука струны…'
    : 'Микрофон остановлен';
  currentFreqText.textContent = '— Гц';

  if (state.lockedStringNum === null) {
    noteChar.textContent = '—';
    noteSharp.textContent = '';
    noteOct.textContent = '';
    targetFreqText.textContent = '— Гц';
  }

  updateLinearBar(0);
  updateStringModeUI();
  updateStringButtonHighlights();
  drawArcGauge(0, 'idle', false);
}

// ==================== ДУГОВАЯ ШКАЛА НА CANVAS (RETINA / HIGH-DPI) ====================
function getZoneHex(zone) {
  if (zone === 'tuned') return '#22c55e';
  if (zone === 'warn') return '#facc15';
  if (zone === 'danger') return '#ef4444';
  return '#64748b';
}

function drawArcGauge(cents, zone, active) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const cssWidth = arcCanvas.clientWidth || 400;
  const cssHeight = Math.round(cssWidth * 0.48);

  if (arcCanvas.width !== Math.round(cssWidth * dpr) || arcCanvas.height !== Math.round(cssHeight * dpr)) {
    arcCanvas.width = Math.round(cssWidth * dpr);
    arcCanvas.height = Math.round(cssHeight * dpr);
  }

  const ctx = arcCanvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const cx = cssWidth / 2;
  const cy = cssHeight - 10;
  const radius = Math.min(cssWidth * 0.38, cssHeight - 38);

  // Углы дуги: от -65° до +65° относительно вертикали (-90° = строго вверх = 0 cents)
  const maxAngleDeg = 64;
  const degToRad = (deg) => ((deg - 90) * Math.PI) / 180;

  // 1. Фоновая базовая дуга
  ctx.beginPath();
  ctx.arc(cx, cy, radius, degToRad(-maxAngleDeg), degToRad(maxAngleDeg));
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 10;
  ctx.lineCap = 'round';
  ctx.stroke();

  // 2. Зеленый сектор точной настройки (±3 cents)
  const sweetDeg = (3 / 50) * maxAngleDeg;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, degToRad(-sweetDeg), degToRad(sweetDeg));
  ctx.strokeStyle = zone === 'tuned' ? '#22c55e' : 'rgba(34, 197, 94, 0.48)';
  ctx.lineWidth = zone === 'tuned' ? 13 : 10;
  ctx.lineCap = 'butt';
  ctx.stroke();

  // 3. Активный шлейф отклонения от 0 до текущего значения cents
  const clamped = Math.max(-50, Math.min(50, cents));
  const currentDeg = (clamped / 50) * maxAngleDeg;
  const activeColor = getZoneHex(zone);

  if (active && Math.abs(clamped) > 0.4) {
    ctx.beginPath();
    if (currentDeg >= 0) {
      ctx.arc(cx, cy, radius, degToRad(0), degToRad(currentDeg));
    } else {
      ctx.arc(cx, cy, radius, degToRad(currentDeg), degToRad(0));
    }
    ctx.strokeStyle = activeColor;
    ctx.lineWidth = 10;
    ctx.stroke();
  }

  // 4. Деления шкалы каждые 5 центов и подписи (-50, -25, 0, +25, +50)
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';

  for (let c = -50; c <= 50; c += 5) {
    const deg = (c / 50) * maxAngleDeg;
    const rad = degToRad(deg);
    const isMajor = c % 25 === 0;
    const isZero = c === 0;

    const innerR = radius - (isZero ? 18 : isMajor ? 14 : 9);
    const outerR = radius - 4;

    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(rad) * innerR, cy + Math.sin(rad) * innerR);
    ctx.lineTo(cx + Math.cos(rad) * outerR, cy + Math.sin(rad) * outerR);
    ctx.strokeStyle = isZero
      ? '#22c55e'
      : isMajor
      ? 'rgba(226, 232, 240, 0.65)'
      : 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = isZero ? 2.8 : isMajor ? 2 : 1.2;
    ctx.stroke();

    if (isMajor) {
      const labelR = radius + 16;
      const lx = cx + Math.cos(rad) * labelR;
      const ly = cy + Math.sin(rad) * labelR;
      ctx.fillStyle = isZero ? '#4ade80' : '#94a3b8';
      const label = c > 0 ? `+${c}` : `${c}`;
      ctx.fillText(label, lx, ly);
    }
  }

  // 5. Плавная стрелка-индикатор на дуге
  const needleRad = degToRad(currentDeg);
  const tipR = radius - 2;
  const baseR = radius * 0.44;

  if (active) {
    ctx.shadowColor = activeColor;
    ctx.shadowBlur = 14;
  }

  ctx.beginPath();
  ctx.moveTo(cx + Math.cos(needleRad) * baseR, cy + Math.sin(needleRad) * baseR);
  ctx.lineTo(cx + Math.cos(needleRad) * tipR, cy + Math.sin(needleRad) * tipR);
  ctx.strokeStyle = active ? activeColor : 'rgba(148, 163, 184, 0.4)';
  ctx.lineWidth = 3.5;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Светящаяся точка на конце стрелки
  ctx.beginPath();
  ctx.arc(cx + Math.cos(needleRad) * radius, cy + Math.sin(needleRad) * radius, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = active ? '#ffffff' : '#64748b';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = active ? activeColor : '#334155';
  ctx.stroke();

  ctx.restore();
}

// ==================== ОБРАБОТЧИКИ СОБЫТИЙ И iOS SAFARI GESTURE UNLOCK ====================

// КРИТИЧНО ДЛЯ iOS: startTunerFromGesture() вызывает unlockAudioContextSync() синхронно в первой строке!
startTunerBtn.addEventListener('click', async () => {
  hideError();
  startTunerBtn.disabled = true;
  startBtnText.textContent = 'Подключение микрофона…';

  try {
    await audioController.startTunerFromGesture();
    startScreen.classList.add('hidden');
    tunerScreen.classList.remove('hidden');
    inlineAlert.classList.add('hidden');
    syncMicTopButton();
    resetMeterToIdle();
    // Перерисовать шкалу после появления контейнера в DOM
    requestAnimationFrame(() => drawArcGauge(0, 'idle', false));
  } catch (err) {
    explainMicrophoneError(err);
  } finally {
    startTunerBtn.disabled = false;
    startBtnText.textContent = 'Включить тюнер';
  }
});

// Режим камертона без микрофона (также синхронно разблокирует AudioContext для звука на iPhone)
previewModeBtn.addEventListener('click', () => {
  try {
    audioController.unlockAudioContextSync();
  } catch (_) {}
  startScreen.classList.add('hidden');
  tunerScreen.classList.remove('hidden');
  syncMicTopButton();
  inlineAlert.textContent =
    'Микрофон выключен. Нажмите «Включить микр.» сверху для автонастройки или нажимайте на струны для настройки на слух.';
  inlineAlert.classList.remove('hidden');
  resetMeterToIdle();
  requestAnimationFrame(() => drawArcGauge(0, 'idle', false));
});

// Кнопка включения / остановки микрофона в шапке главного экрана
toggleMicTopBtn.addEventListener('click', async () => {
  if (audioController.isRunning) {
    audioController.stopTuner();
    rmsFill.style.width = '0%';
    syncMicTopButton();
    resetMeterToIdle();
    return;
  }

  // Повторный запуск микрофона — также синхронно разблокируем AudioContext в жесте клика
  try {
    await audioController.startTunerFromGesture();
    inlineAlert.classList.add('hidden');
    syncMicTopButton();
    resetMeterToIdle();
  } catch (err) {
    // Возвращаем на стартовый экран с подробной инструкцией на русском
    tunerScreen.classList.add('hidden');
    startScreen.classList.remove('hidden');
    explainMicrophoneError(err);
  }
});

function syncMicTopButton() {
  if (audioController.isRunning) {
    toggleMicTopBtn.classList.add('active');
    toggleMicTopBtn.classList.remove('stopped');
    micStateLabel.textContent = 'Слушаю';
  } else {
    toggleMicTopBtn.classList.remove('active');
    toggleMicTopBtn.classList.add('stopped');
    micStateLabel.textContent = 'Включить микр.';
  }
}

// Калибровка эталона A4 (432..448 Гц)
function setA4(nextVal) {
  state.a4 = Math.max(430, Math.min(450, nextVal));
  a4HzText.textContent = String(state.a4);
  renderStrings();
  updateStringModeUI();
}

a4DecBtn.addEventListener('click', () => setA4(state.a4 - 1));
a4IncBtn.addEventListener('click', () => setA4(state.a4 + 1));
a4ResetBtn.addEventListener('click', () => setA4(440));

// Переключатель эталонного звука струн
refSoundToggleBtn.addEventListener('click', () => {
  state.playRefTone = !state.playRefTone;
  refSoundToggleBtn.ariaPressed = String(state.playRefTone);
  refSoundToggleBtn.classList.toggle('muted', !state.playRefTone);
  refSoundToggleBtn.textContent = state.playRefTone ? '🔊 Тон' : '🔇 Тон';
});

// Возврат к автоматическому выбору струны
autoModeBtn.addEventListener('click', () => {
  state.lockedStringNum = null;
  updateStringModeUI();
  renderStrings();
});

window.addEventListener('resize', () => {
  if (!tunerScreen.classList.contains('hidden')) {
    drawArcGauge(state.displayCents, state.zone, state.hasActivePitch);
  }
});

// ==================== ИНИЦИАЛИЗАЦИЯ И SERVICE WORKER ====================
renderPresets();
renderStrings();
updateStringModeUI();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Безопасно игнорируем, если открыто не по HTTP(S)
    });
  });
}
