/**
 * @file ui.js
 * Capa de presentación DOM segura para Práctica 5.3 — IA Multimodal para IoT.
 *
 * SEGURIDAD DOM:
 * - CERO usos de innerHTML con datos remotos o de usuario: únicamente textContent y createElement.
 * - Consola acotada (máximo 120 entradas) con hora local y latencia.
 * - Trazabilidad diferenciada en 5 capas: Transcripción, Propuesta JSON, Confirmación, HTTP y WSS.
 */

import { OFFICIAL_CATALOG, VOICE_LIMITS } from "./config.js";

function formatClock(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toLocaleTimeString("es-MX", { hour12: false });
}

function setPill(el, text, variant) {
  if (!el) return;
  el.textContent = text;
  el.classList.remove("pill-online", "pill-warn", "pill-offline", "pill-neutral");
  el.classList.add(`pill-${variant}`);
}

export class VoiceUI {
  constructor() {
    this.$ = (id) => document.getElementById(id);

    // Indicadores superiores reales
    this.pillApi = this.$("pill-api");
    this.pillWs = this.$("pill-ws");
    this.pillRds = this.$("pill-rds");
    this.pillAi = this.$("pill-ai");
    this.pillMode = this.$("pill-mode");
    this.pillArmed = this.$("pill-armed");

    // Captura de voz
    this.waveformCanvas = this.$("audio-waveform");
    this.btnRecordToggle = this.$("btn-record-toggle");
    this.btnRecordCancel = this.$("btn-record-cancel");
    this.btnUploadAudio = this.$("btn-upload-audio");
    this.inputAudioFile = this.$("input-audio-file");
    this.micSelect = this.$("select-mic-device");
    this.recordTimer = this.$("record-timer");
    this.recordProgress = this.$("record-progress");
    this.recordRms = this.$("record-rms");
    this.recordMime = this.$("record-mime");
    this.recordStatus = this.$("record-status");
    this.providerSelect = this.$("select-ai-provider");
    this.aiLatencyBadge = this.$("ai-latency-badge");

    // Simulador rápido de frase local
    this.localPhraseInput = this.$("input-local-phrase");
    this.btnLocalInterpret = this.$("btn-local-interpret");
    this.localQuickPills = this.$("local-quick-pills");

    // Capas 1-3: Transcripción, Propuesta JSON y Confirmación
    this.transcriptBox = this.$("voice-transcript");
    this.proposalBadge = this.$("proposal-badge");
    this.proposalCode = this.$("proposal-code");
    this.proposalDuration = this.$("proposal-duration");
    this.proposalReason = this.$("proposal-reason");
    this.proposalTtl = this.$("proposal-ttl");
    this.proposalJsonPre = this.$("proposal-json");
    this.btnConfirm = this.$("btn-confirm-proposal");
    this.btnCancel = this.$("btn-cancel-proposal");

    // Capas 4-5: Aceptación HTTP y Último evento WSS
    this.activeCmdBadge = this.$("active-command-badge");
    this.httpStatus = this.$("layer-http-status");
    this.httpDetail = this.$("layer-http-detail");
    this.httpLatency = this.$("layer-http-latency");
    this.wssEvent = this.$("layer-wss-event");
    this.wssDetail = this.$("layer-wss-detail");
    this.wssTime = this.$("layer-wss-time");

    // Controles de seguridad y modo
    this.btnModeLocal = this.$("btn-mode-local");
    this.btnModeReal = this.$("btn-mode-real");
    this.btnArmToggle = this.$("btn-arm-toggle");
    this.btnEmergencyStop = this.$("btn-emergency-stop");
    this.btnReconnectWs = this.$("btn-reconnect-ws");
    this.btnRefreshHealth = this.$("btn-refresh-health");

    // Sesión y configuración runtime
    this.sessionBanner = this.$("session-banner");
    this.loginForm = this.$("login-form");
    this.inputEmail = this.$("input-email");
    this.inputPassword = this.$("input-password");
    this.btnGuest = this.$("btn-guest-login");
    this.btnLogout = this.$("btn-logout");
    this.inputManualToken = this.$("input-manual-token");
    this.btnApplyManualToken = this.$("btn-apply-manual-token");

    this.configForm = this.$("runtime-config-form");
    this.inputApiUrl = this.$("input-api-url");
    this.inputWsUrl = this.$("input-ws-url");
    this.inputAiUrl = this.$("input-ai-url");
    this.inputVehicleId = this.$("input-vehicle-id");
    this.linkSwaggerApi = this.$("link-swagger-api");
    this.linkSwaggerAi = this.$("link-swagger-ai");

    // Catálogo y consola
    this.catalogTbody = this.$("catalog-table-body");
    this.consoleEl = this.$("event-console");
    this.btnClearConsole = this.$("btn-clear-console");

    this._logEntries = [];
    this.renderCatalogTable(OFFICIAL_CATALOG);
    this.renderProposal(null);
  }

  setRuntimeInputs(runtime) {
    if (this.inputApiUrl) this.inputApiUrl.value = runtime.API_BASE_URL;
    if (this.inputWsUrl) this.inputWsUrl.value = runtime.WS_BASE_URL;
    if (this.inputAiUrl) this.inputAiUrl.value = runtime.AI_BASE_URL;
    if (this.inputVehicleId) this.inputVehicleId.value = String(runtime.VEHICLE_ID);
    if (this.linkSwaggerApi) this.linkSwaggerApi.href = `${runtime.API_BASE_URL}/docs`;
    if (this.linkSwaggerAi) this.linkSwaggerAi.href = `${runtime.AI_BASE_URL}/docs`;
  }

  updateApiIndicator(health) {
    if (health?.online) {
      setPill(this.pillApi, `API: En línea (${health.latencyMs} ms)`, "online");
    } else {
      setPill(this.pillApi, "API: Fuera de línea", "offline");
    }
  }

  updateRdsIndicator(rds) {
    if (rds?.state === "online") {
      setPill(this.pillRds, `RDS: Disponible (${rds.latencyMs} ms)`, "online");
    } else if (rds?.state === "offline") {
      setPill(this.pillRds, "RDS: No disponible (503)", "offline");
    } else {
      setPill(this.pillRds, "RDS: Sin verificar", "warn");
    }
  }

  updateWsIndicator(status) {
    if (status?.state === "online") {
      setPill(this.pillWs, "WSS: Conectado", "online");
    } else if (status?.state === "connecting" || status?.state === "reconnecting") {
      setPill(this.pillWs, `WSS: ${status.detail}`, "warn");
    } else {
      setPill(this.pillWs, `WSS: ${status?.detail || "Desconectado"}`, "offline");
    }
  }

  updateAiIndicator(aiHealth, selectedProvider = "gemini") {
    if (!aiHealth?.online) {
      setPill(this.pillAi, "IA: Fuera de línea", "offline");
      return;
    }
    const provInfo = aiHealth.providers?.[selectedProvider];
    if (provInfo && provInfo.configurado) {
      setPill(this.pillAi, `IA: ${selectedProvider.toUpperCase()} listo (${aiHealth.latencyMs} ms)`, "online");
    } else {
      setPill(this.pillAi, `IA: ${selectedProvider.toUpperCase()} sin clave .env`, "warn");
    }
  }

  updateSession(session, hasManualToken = false) {
    if (!this.sessionBanner) return;
    if (session) {
      this.sessionBanner.textContent = `Sesión activa: ${session.nombre_completo} · Rol ${session.rol}`;
      this.sessionBanner.className = "small fw-bold text-success";
      if (this.btnLogout) this.btnLogout.disabled = false;
    } else if (hasManualToken) {
      this.sessionBanner.textContent = "Token Bearer auxiliar configurado (válido para POST /voice/interpret).";
      this.sessionBanner.className = "small fw-bold text-primary";
      if (this.btnLogout) this.btnLogout.disabled = false;
    } else {
      this.sessionBanner.textContent = "Sin sesión autenticada (puedes probar Simulación Local o iniciar sesión).";
      this.sessionBanner.className = "small fw-semibold text-muted";
      if (this.btnLogout) this.btnLogout.disabled = true;
    }
  }

  updateMicDeviceList(devices = []) {
    if (!this.micSelect) return;
    const prev = this.micSelect.value;
    this.micSelect.textContent = "";

    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = devices.length > 0
      ? `Automático (${devices.length} micrófono${devices.length === 1 ? "" : "s"} detectado${devices.length === 1 ? "" : "s"})`
      : "Automático (sin micrófonos detectados aún)";
    this.micSelect.appendChild(autoOpt);

    for (const dev of devices) {
      if (!dev.deviceId) continue;
      const opt = document.createElement("option");
      opt.value = dev.deviceId;
      opt.textContent = dev.label;
      this.micSelect.appendChild(opt);
    }

    if (prev && devices.some((d) => d.deviceId === prev)) {
      this.micSelect.value = prev;
    }
  }

  updateRecordingState({ recording, mimeType = "", statusText = "" }) {
    if (this.btnRecordToggle) {
      this.btnRecordToggle.textContent = recording
        ? "Detener y analizar (M)"
        : "Grabar comando de voz (M)";
      this.btnRecordToggle.classList.toggle("btn-recording-live", recording);
      this.btnRecordToggle.setAttribute("aria-pressed", recording ? "true" : "false");
    }
    if (this.btnRecordCancel) {
      this.btnRecordCancel.disabled = !recording;
    }
    if (mimeType && this.recordMime) {
      this.recordMime.textContent = mimeType;
    }
    if (statusText && this.recordStatus) {
      this.recordStatus.textContent = statusText;
    } else if (this.recordStatus) {
      this.recordStatus.textContent = recording
        ? "Grabando micrófono en vivo (máximo 8 s / 2 MB)..."
        : "Micrófono inactivo (pistas liberadas).";
    }
  }

  updateRecordingProgress({ elapsedMs, maxDurationMs, rms }) {
    const sec = (elapsedMs / 1000).toFixed(1);
    const maxSec = (maxDurationMs / 1000).toFixed(1);
    if (this.recordTimer) this.recordTimer.textContent = `${sec} s / ${maxSec} s`;
    if (this.recordProgress) {
      const pct = Math.min(100, Math.round((elapsedMs / maxDurationMs) * 100));
      this.recordProgress.style.width = `${pct}%`;
      this.recordProgress.setAttribute("aria-valuenow", String(pct));
    }
    if (this.recordRms) {
      this.recordRms.textContent = `RMS ${rms.toFixed(3)}`;
    }
  }

  renderProposal(proposal, remainingMs = 0) {
    if (!proposal) {
      if (this.transcriptBox) this.transcriptBox.textContent = "Sin transcripción todavía. Graba una frase o prueba una en simulación local.";
      if (this.proposalBadge) setPill(this.proposalBadge, "Sin propuesta", "neutral");
      if (this.proposalCode) this.proposalCode.textContent = "—";
      if (this.proposalDuration) this.proposalDuration.textContent = "—";
      if (this.proposalReason) this.proposalReason.textContent = "La IA propone un JSON estricto; ningún comando se ejecuta sin tu confirmación.";
      if (this.proposalTtl) this.proposalTtl.textContent = "—";
      if (this.proposalJsonPre) {
        this.proposalJsonPre.textContent = JSON.stringify(
          { valido: false, transcripcion: "", codigo: null, duracion_ms: null },
          null,
          2
        );
      }
      if (this.btnConfirm) this.btnConfirm.disabled = true;
      if (this.btnCancel) this.btnCancel.disabled = true;
      return;
    }

    if (this.transcriptBox) {
      this.transcriptBox.textContent = proposal.transcripcion
        ? `“${proposal.transcripcion}”`
        : "(vacío / silencio)";
    }

    if (this.aiLatencyBadge) {
      const ms = proposal.roundtrip_ms ?? proposal.latencia_ms ?? 0;
      this.aiLatencyBadge.textContent = `${proposal.proveedor} · ${ms} ms`;
    }

    if (this.proposalJsonPre) {
      const strictObj = proposal.strictJson || {
        valido: Boolean(proposal.valido),
        transcripcion: proposal.transcripcion || "",
        codigo: proposal.codigo || null,
        duracion_ms: proposal.duracion_ms ?? null,
      };
      this.proposalJsonPre.textContent = JSON.stringify(strictObj, null, 2);
    }

    if (proposal.valido) {
      setPill(this.proposalBadge, `Propuesta VÁLIDA (${proposal.proveedor})`, "online");
      if (this.proposalCode) {
        this.proposalCode.textContent = proposal.etiqueta || `${proposal.id_comando} · ${proposal.codigo}`;
      }
      if (this.proposalDuration) {
        this.proposalDuration.textContent = proposal.codigo === "DETENER" ? "0 ms (paro inmediato)" : `${proposal.duracion_ms} ms`;
      }
      if (this.proposalReason) this.proposalReason.textContent = proposal.motivo || "Pendiente de confirmación explícita.";
      if (this.proposalTtl) {
        this.proposalTtl.textContent = remainingMs > 0
          ? `Vigente ${(remainingMs / 1000).toFixed(0)} s`
          : "Expirada";
      }
    } else {
      setPill(this.proposalBadge, "RECHAZADA por seguridad", "offline");
      if (this.proposalCode) this.proposalCode.textContent = "null (bloqueada)";
      if (this.proposalDuration) this.proposalDuration.textContent = "null";
      if (this.proposalReason) this.proposalReason.textContent = proposal.motivo || "Orden rechazada.";
      if (this.proposalTtl) this.proposalTtl.textContent = "No ejecutable";
    }
  }

  updateControllerState(state) {
    setPill(
      this.pillMode,
      state.mode === "REAL" ? "MODO: CONTROL REAL (AWS)" : "MODO: SIMULACIÓN LOCAL",
      state.mode === "REAL" ? "warn" : "neutral"
    );
    setPill(
      this.pillArmed,
      state.armed ? "ESTADO: ARMADO" : "ESTADO: DESARMADO",
      state.armed ? "online" : "offline"
    );

    if (this.btnModeLocal) {
      this.btnModeLocal.classList.toggle("active", state.mode === "LOCAL");
      this.btnModeLocal.setAttribute("aria-pressed", state.mode === "LOCAL" ? "true" : "false");
    }
    if (this.btnModeReal) {
      this.btnModeReal.classList.toggle("active", state.mode === "REAL");
      this.btnModeReal.setAttribute("aria-pressed", state.mode === "REAL" ? "true" : "false");
      this.btnModeReal.disabled = !state.canArmReal;
    }

    if (this.btnArmToggle) {
      this.btnArmToggle.textContent = state.armed ? "Desarmar envío" : "Habilitar envío (Armar)";
      this.btnArmToggle.classList.toggle("btn-success", !state.armed);
      this.btnArmToggle.classList.toggle("btn-outline-danger", state.armed);
      this.btnArmToggle.disabled = state.mode === "REAL" && !state.canArmReal && !state.armed;
    }

    const hasValidPending = Boolean(state.pendingProposal && state.pendingProposal.valido && state.pendingRemainingMs > 0);
    if (this.btnConfirm) {
      this.btnConfirm.disabled = !hasValidPending || !state.armed || state.inFlight;
    }
    if (this.btnCancel) {
      this.btnCancel.disabled = !state.pendingProposal || state.inFlight;
    }
    if (this.proposalTtl && state.pendingProposal) {
      this.proposalTtl.textContent = state.pendingRemainingMs > 0
        ? `Vigente ${Math.ceil(state.pendingRemainingMs / 1000)} s`
        : "Expirada";
    }

    if (this.activeCmdBadge) {
      const label = `${String(state.activeCommandId).padStart(2, "0")} · ${state.activeCommand}`;
      setPill(this.activeCmdBadge, label, state.activeCommand === "DETENER" ? "neutral" : "online");
    }

    // Capa 4: Aceptación HTTP
    if (state.lastHttpResult) {
      const r = state.lastHttpResult;
      if (this.httpStatus) {
        const txt = r.simulated
          ? `LOCAL (${r.codigo})`
          : r.accepted
            ? `HTTP ${r.status} ACEPTADO (${r.codigo})`
            : `HTTP ERROR (${r.status || "RED"})`;
        setPill(this.httpStatus, txt, r.accepted ? (r.simulated ? "neutral" : "online") : "offline");
      }
      if (this.httpDetail) this.httpDetail.textContent = r.detail || "—";
      if (this.httpLatency) {
        this.httpLatency.textContent = r.simulated ? "Simulación local" : `${r.latencyMs ?? 0} ms`;
      }
    }
  }

  updateWsEventLayer(ev) {
    if (!ev) return;
    if (this.wssEvent) {
      const tag = ev.codigo ? `${ev.evento} · ${ev.codigo}` : ev.evento;
      setPill(this.wssEvent, tag, ev.evento === "ERROR_RBAC" ? "offline" : "online");
    }
    if (this.wssDetail) {
      const parts = [
        `Vehículo #${ev.id_vehiculo}`,
        ev.id_comando !== null ? `id_comando=${ev.id_comando}` : null,
        ev.origen ? `origen=${ev.origen}` : null,
        ev.guardado_en_historial === true ? "historial=Sí" : null,
      ].filter(Boolean);
      this.wssDetail.textContent = `${parts.join(" · ")} — Evento de red (no equivale a ejecución física sin hardware).`;
    }
    if (this.wssTime) {
      this.wssTime.textContent = formatClock(ev.receivedAt);
    }
  }

  renderCatalogTable(catalog) {
    if (!this.catalogTbody) return;
    this.catalogTbody.textContent = "";

    for (const item of catalog) {
      const tr = document.createElement("tr");
      if (item.id_comando === 13) tr.className = "table-danger";

      const tdId = document.createElement("td");
      const codeId = document.createElement("code");
      codeId.textContent = String(item.id_comando).padStart(2, "0");
      tdId.appendChild(codeId);

      const tdName = document.createElement("td");
      const codeName = document.createElement("code");
      codeName.textContent = item.nombre;
      tdName.appendChild(codeName);

      const tdCat = document.createElement("td");
      tdCat.textContent = item.categoria || "RDS";

      const tdExample = document.createElement("td");
      tdExample.textContent = item.ejemplo || item.nombre;

      tr.append(tdId, tdName, tdCat, tdExample);
      this.catalogTbody.appendChild(tr);
    }
  }

  appendConsole(message, level = "info", latencyMs = null, timestamp = new Date()) {
    const timeStr = formatClock(timestamp);
    const hasLatency = latencyMs !== null && latencyMs !== undefined && Number.isFinite(Number(latencyMs));
    const latStr = hasLatency ? ` [${Math.round(Number(latencyMs))} ms]` : "";
    const line = `[${timeStr}]${latStr} ${message}`;

    this._logEntries.unshift({ line, level });
    if (this._logEntries.length > VOICE_LIMITS.MAX_CONSOLE_LOGS) {
      this._logEntries.length = VOICE_LIMITS.MAX_CONSOLE_LOGS;
    }

    if (!this.consoleEl) return;
    this.consoleEl.textContent = "";
    const frag = document.createDocumentFragment();
    for (const entry of this._logEntries) {
      const div = document.createElement("div");
      div.className = `console-line console-${entry.level}`;
      div.textContent = entry.line;
      frag.appendChild(div);
    }
    this.consoleEl.appendChild(frag);
  }

  clearConsole() {
    this._logEntries = [];
    if (this.consoleEl) this.consoleEl.textContent = "";
    this.appendConsole("Consola limpiada.", "info");
  }
}
