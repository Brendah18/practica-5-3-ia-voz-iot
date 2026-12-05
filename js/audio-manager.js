/**
 * @file audio-manager.js
 * Captura explícita de voz en navegador con getUserMedia + MediaRecorder en HTTPS,
 * visualización de onda en tiempo real (Web Audio API AnalyserNode),
 * límite estricto de 8 s y 2 MB, detección de silencio RMS y liberación segura de tracks.
 *
 * PRIVACIDAD:
 * - Solo graba cuando el usuario presiona explícitamente "Grabar comando".
 * - Libera micrófono y AudioContext al terminar, cancelar, fallar o cambiar de pestaña.
 */

import { VOICE_LIMITS } from "./config.js";

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
];

export function selectSupportedMimeType() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // continuar con siguiente candidato
    }
  }
  return "";
}

export function extensionFromMime(mimeType) {
  const clean = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
  };
  return map[clean] || "webm";
}

export class AudioManager {
  constructor({
    canvas,
    maxDurationMs = VOICE_LIMITS.MAX_RECORDING_MS,
    maxBytes = VOICE_LIMITS.MAX_AUDIO_BYTES,
    silenceThreshold = VOICE_LIMITS.SILENCE_RMS_THRESHOLD,
    onProgress = () => {},
    onStateChange = () => {},
  } = {}) {
    this.canvas = canvas || null;
    this.maxDurationMs = maxDurationMs;
    this.maxBytes = maxBytes;
    this.silenceThreshold = silenceThreshold;
    this.onProgress = onProgress;
    this.onStateChange = onStateChange;

    this._stream = null;
    this._recorder = null;
    this._audioCtx = null;
    this._analyser = null;
    this._rafId = null;
    this._autoStopTimer = null;

    this._chunks = [];
    this._startedAt = 0;
    this._peakRms = 0;
    this._lastRms = 0;
    this._isRecording = false;
    this._cancelled = false;
    this._resolveStop = null;
    this._rejectStop = null;
    this._activeMime = "";

    this.drawIdleWave();
  }

  get isRecording() {
    return this._isRecording;
  }

  get capabilities() {
    const secure = Boolean(typeof window !== "undefined" && window.isSecureContext);
    const hasMedia = Boolean(
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function"
    );
    const hasRecorder = typeof MediaRecorder !== "undefined";
    return {
      secure,
      hasMedia,
      hasRecorder,
      mimeType: selectSupportedMimeType(),
      supported: secure && hasMedia && hasRecorder,
    };
  }

  async listAudioInputs() {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== "function"
    ) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices
        .filter((d) => d.kind === "audioinput")
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || `Micrófono ${idx + 1}`,
        }));
    } catch {
      return [];
    }
  }

  async startRecording({ deviceId = "" } = {}) {
    if (this._isRecording) {
      throw new Error("Ya hay una grabación de voz en curso.");
    }

    const cap = this.capabilities;
    if (!cap.secure) {
      throw new Error("El micrófono requiere contexto seguro HTTPS (o localhost).");
    }
    if (!cap.hasMedia || !cap.hasRecorder) {
      throw new Error("Este navegador no soporta getUserMedia o MediaRecorder.");
    }

    const preferredAudio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    };

    let stream = null;
    let lastErr = null;

    // Intento 1: restricciones suaves (sin channelCount fijo que falla en drivers Realtek/Windows)
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: preferredAudio, video: false });
    } catch (err) {
      lastErr = err;
      const name = err?.name || "";
      // Intento 2 (fallback universal): audio: true sin restricciones de procesamiento ni deviceId estricto
      if (
        name === "OverconstrainedError" ||
        name === "NotFoundError" ||
        name === "DevicesNotFoundError" ||
        name === "AbortError"
      ) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: deviceId ? { deviceId: { ideal: deviceId } } : true,
            video: false,
          });
          lastErr = null;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }
    }

    if (!stream) {
      const err = lastErr;
      const name = err?.name || "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        throw new Error(
          "Permiso de micrófono denegado. Actívalo en el candado de la barra de direcciones (y en Windows → Privacidad → Micrófono)."
        );
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        const inputs = await this.listAudioInputs();
        if (inputs.length === 0) {
          throw new Error(
            "Windows/navegador reporta 0 micrófonos activos. Conecta/habilita un micrófono en Configuración → Sonido → Entrada, abre la página en tu celular (HTTPS) o usa 'Subir audio'."
          );
        }
        throw new Error(
          "No se pudo abrir el micrófono seleccionado. Elige otro micrófono en el selector o verifica el permiso en Windows."
        );
      }
      if (name === "NotReadableError") {
        throw new Error("El micrófono está ocupado por otra aplicación (Zoom, Teams, etc.).");
      }
      throw new Error(`No se pudo iniciar el micrófono: ${err?.message || "error desconocido"}`);
    }

    const mimeType = selectSupportedMimeType();
    this._stream = stream;
    this._chunks = [];
    this._peakRms = 0;
    this._lastRms = 0;
    this._cancelled = false;
    this._activeMime = mimeType;

    try {
      const options = mimeType ? { mimeType } : {};
      this._recorder = new MediaRecorder(stream, options);
    } catch (err) {
      this._releaseResources();
      throw new Error(`No se pudo inicializar MediaRecorder (${mimeType || "auto"}): ${err?.message || err}`);
    }

    this._setupAudioAnalyser(stream);

    this._recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this._chunks.push(event.data);
      }
    };

    this._recorder.onerror = (event) => {
      const detail = event?.error?.message || "Error interno de MediaRecorder.";
      this._finishWithError(new Error(detail));
    };

    this._recorder.onstop = () => {
      const elapsedMs = Math.max(0, Math.round(performance.now() - this._startedAt));
      const peakRms = this._peakRms;
      const wasCancelled = this._cancelled;
      const recordedMime = this._recorder?.mimeType || this._activeMime || "audio/webm";
      const chunks = this._chunks.slice();

      this._releaseResources();

      if (wasCancelled) {
        this._resolvePending({ cancelled: true, durationMs: elapsedMs });
        return;
      }

      const blob = new Blob(chunks, { type: recordedMime });

      if (elapsedMs < VOICE_LIMITS.MIN_RECORDING_MS) {
        this._rejectPending(new Error("Grabación demasiado corta (< 0.3 s). Habla claramente y vuelve a intentar."));
        return;
      }

      if (blob.size < VOICE_LIMITS.MIN_AUDIO_BYTES) {
        this._rejectPending(new Error("El clip de audio quedó vacío. Verifica tu micrófono."));
        return;
      }

      if (blob.size > this.maxBytes) {
        const mb = (blob.size / (1024 * 1024)).toFixed(2);
        this._rejectPending(
          new Error(`El audio pesa ${mb} MB y supera el límite máximo permitido de 2 MB.`)
        );
        return;
      }

      if (peakRms < this.silenceThreshold) {
        this._rejectPending(
          new Error("Se detectó silencio o volumen demasiado bajo. Acércate al micrófono e intenta de nuevo.")
        );
        return;
      }

      this._resolvePending({
        cancelled: false,
        blob,
        mimeType: recordedMime,
        extension: extensionFromMime(recordedMime),
        sizeBytes: blob.size,
        durationMs: Math.min(elapsedMs, this.maxDurationMs),
        peakRms: Number(peakRms.toFixed(4)),
      });
    };

    this._startedAt = performance.now();
    this._isRecording = true;
    this.onStateChange({ recording: true, mimeType: this._recorder.mimeType || mimeType || "audio/webm" });

    // Captura en bloques cada 200 ms para respuesta fluida al detener o cancelar
    this._recorder.start(200);
    this._startWaveLoop();

    // Auto-detención estricta a los 8 segundos (requisito del Prompt Maestro)
    this._autoStopTimer = window.setTimeout(() => {
      if (this._isRecording) {
        this.stopRecording().catch(() => {});
      }
    }, this.maxDurationMs);

    return new Promise((resolve, reject) => {
      this._resolveStop = resolve;
      this._rejectStop = reject;
    });
  }

  async stopRecording() {
    if (!this._isRecording || !this._recorder) return;
    if (this._recorder.state !== "inactive") {
      this._recorder.stop();
    }
  }

  cancelRecording() {
    if (!this._isRecording) {
      this._releaseResources();
      return;
    }
    this._cancelled = true;
    if (this._recorder && this._recorder.state !== "inactive") {
      try {
        this._recorder.stop();
      } catch {
        this._releaseResources();
        this._resolvePending({ cancelled: true, durationMs: 0 });
      }
    } else {
      this._releaseResources();
      this._resolvePending({ cancelled: true, durationMs: 0 });
    }
  }

  cleanup() {
    this.cancelRecording();
  }

  _setupAudioAnalyser(stream) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this._audioCtx = new AudioCtx();
      if (this._audioCtx.state === "suspended") {
        this._audioCtx.resume().catch(() => {});
      }
      const source = this._audioCtx.createMediaStreamSource(stream);
      this._analyser = this._audioCtx.createAnalyser();
      this._analyser.fftSize = 512;
      this._analyser.smoothingTimeConstant = 0.8;
      source.connect(this._analyser);
    } catch {
      this._analyser = null;
    }
  }

  _startWaveLoop() {
    const step = () => {
      if (!this._isRecording) return;
      const elapsedMs = Math.min(this.maxDurationMs, Math.round(performance.now() - this._startedAt));
      let rms = 0;

      if (this._analyser) {
        const buffer = new Uint8Array(this._analyser.fftSize);
        this._analyser.getByteTimeDomainData(buffer);
        let sumSq = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const norm = (buffer[i] - 128) / 128;
          sumSq += norm * norm;
        }
        rms = Math.sqrt(sumSq / buffer.length);
        this._lastRms = rms;
        if (rms > this._peakRms) this._peakRms = rms;
        this._drawActiveWave(buffer, rms);
      } else {
        this._peakRms = Math.max(this._peakRms, 0.05);
        this.drawIdleWave(true);
      }

      this.onProgress({
        elapsedMs,
        maxDurationMs: this.maxDurationMs,
        rms: Number(rms.toFixed(4)),
        peakRms: Number(this._peakRms.toFixed(4)),
      });

      this._rafId = window.requestAnimationFrame(step);
    };
    this._rafId = window.requestAnimationFrame(step);
  }

  _drawActiveWave(buffer, rms) {
    if (!this.canvas) return;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;

    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Fondo sutil
    const bg = ctx.createLinearGradient(0, 0, w, 0);
    bg.addColorStop(0, "#fdf2f8");
    bg.addColorStop(0.5, "#f5f3ff");
    bg.addColorStop(1, "#eff6ff");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Línea guía central
    ctx.strokeStyle = "rgba(168, 85, 247, 0.2)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Onda en vivo
    const strokeGrad = ctx.createLinearGradient(0, 0, w, 0);
    strokeGrad.addColorStop(0, "#ec4899");
    strokeGrad.addColorStop(0.5, "#9333ea");
    strokeGrad.addColorStop(1, "#0284c7");

    ctx.lineWidth = rms > this.silenceThreshold ? 2.8 : 1.8;
    ctx.strokeStyle = strokeGrad;
    ctx.beginPath();

    const sliceWidth = w / buffer.length;
    let x = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const v = (buffer[i] - 128) / 128;
      const y = h / 2 + v * (h * 0.44);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += sliceWidth;
    }
    ctx.stroke();
  }

  drawIdleWave(pulse = false) {
    if (!this.canvas) return;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;

    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#faf5ff";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = pulse ? "#ec4899" : "rgba(168, 85, 247, 0.35)";
    ctx.lineWidth = 2;
    ctx.setLineDash(pulse ? [] : [6, 5]);
    ctx.beginPath();
    ctx.moveTo(12, h / 2);
    ctx.lineTo(w - 12, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  _releaseResources() {
    this._isRecording = false;

    if (this._autoStopTimer !== null) {
      window.clearTimeout(this._autoStopTimer);
      this._autoStopTimer = null;
    }
    if (this._rafId !== null) {
      window.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._stream) {
      for (const track of this._stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignorar
        }
      }
      this._stream = null;
    }
    if (this._audioCtx) {
      try {
        this._audioCtx.close().catch(() => {});
      } catch {
        // ignorar
      }
      this._audioCtx = null;
    }
    this._analyser = null;
    this._recorder = null;
    this._chunks = [];

    this.drawIdleWave(false);
    this.onStateChange({ recording: false });
  }

  _resolvePending(result) {
    const fn = this._resolveStop;
    this._resolveStop = null;
    this._rejectStop = null;
    if (fn) fn(result);
  }

  _rejectPending(err) {
    const fn = this._rejectStop;
    this._resolveStop = null;
    this._rejectStop = null;
    if (fn) fn(err);
  }

  _finishWithError(err) {
    this._releaseResources();
    this._rejectPending(err);
  }
}
