/**
 * @file main.js
 * Orquestador principal de la Práctica 5.3 — IA Multimodal para IoT.
 * Une mediante inyección de dependencias los módulos:
 * config.js, audio-manager.js, ai-client.js, command-controller.js, api-client.js, ws-client.js y ui.js.
 */

import {
  OFFICIAL_CATALOG,
  VOICE_LIMITS,
  loadRuntimeConfig,
  saveRuntimeConfig,
} from "./config.js?v=5.3.4";
import { AudioManager } from "./audio-manager.js?v=5.3.4";
import { VoiceAIClient, interpretPhraseLocally } from "./ai-client.js?v=5.3.4";
import { VoiceCommandController } from "./command-controller.js?v=5.3.4";
import { IoTApiClient } from "./api-client.js?v=5.3.4";
import { IoTWebSocketClient } from "./ws-client.js?v=5.3.4";
import { VoiceUI } from "./ui.js?v=5.3.4";

function bootstrap() {
  const ui = new VoiceUI();
  let runtime = loadRuntimeConfig();
  ui.setRuntimeInputs(runtime);

  let manualVoiceToken = "";
  let lastAiHealth = { online: false, providers: {} };
  let userPickedProvider = false;
  let activeRecordingPromise = null;
  let lastProposalRendered = null;

  const apiClient = new IoTApiClient({
    apiBaseUrl: runtime.API_BASE_URL,
    vehicleId: runtime.VEHICLE_ID,
  });

  const aiClient = new VoiceAIClient({
    aiBaseUrl: runtime.AI_BASE_URL,
  });

  const controller = new VoiceCommandController({
    catalog: OFFICIAL_CATALOG,
    proposalTtlMs: VOICE_LIMITS.PROPOSAL_TTL_MS,
    onDispatchReal: async ({ id_comando, origen }) => {
      return apiClient.sendMovement({ id_comando, origen });
    },
    onStateChange: (state) => {
      ui.updateControllerState(state);
      if (state.pendingProposal) {
        lastProposalRendered = state.pendingProposal;
        ui.renderProposal(state.pendingProposal, state.pendingRemainingMs);
      } else if (lastProposalRendered && lastProposalRendered.valido) {
        lastProposalRendered = null;
        ui.renderProposal(null);
      }
    },
    onLog: ({ message, level, timestamp }) => {
      ui.appendConsole(message, level, null, timestamp);
    },
  });

  const wsClient = new IoTWebSocketClient({
    wsBaseUrl: runtime.WS_BASE_URL,
    vehicleId: runtime.VEHICLE_ID,
    onStatusChange: (status) => {
      ui.updateWsIndicator(status);
      controller.updateConnectivity({ wsOnline: status.state === "online" });
    },
    onEvent: (ev) => {
      ui.updateWsEventLayer(ev);
      ui.appendConsole(
        `[WSS] ${ev.evento}${ev.codigo ? ` · ${ev.codigo}` : ""} (vehículo #${ev.id_vehiculo})`,
        ev.evento === "ERROR_RBAC" ? "error" : "info"
      );
    },
    onLog: ({ message, level }) => ui.appendConsole(message, level),
  });

  const audioManager = new AudioManager({
    canvas: ui.waveformCanvas,
    maxDurationMs: VOICE_LIMITS.MAX_RECORDING_MS,
    maxBytes: VOICE_LIMITS.MAX_AUDIO_BYTES,
    onProgress: (prog) => ui.updateRecordingProgress(prog),
    onStateChange: (recState) => {
      ui.updateRecordingState(recState);
      if (recState.recording) {
        controller.setWorkflowState("GRABANDO");
      }
    },
  });

  const getEffectiveBearerToken = () => apiClient.getAuthToken() || manualVoiceToken || "";

  async function refreshAllHealth() {
    let selectedProvider = ui.providerSelect?.value || "groq";
    const [apiHealth, rdsHealth, aiHealth] = await Promise.all([
      apiClient.checkApiHealth(),
      apiClient.checkRdsHealth(),
      aiClient.checkHealth(),
    ]);

    lastAiHealth = aiHealth;

    // Auto-seleccionar el proveedor configurado en el servidor si el usuario aún no lo cambió manualmente
    if (aiHealth.online && !userPickedProvider && ui.providerSelect) {
      const currentOk = Boolean(aiHealth.providers?.[selectedProvider]?.configurado);
      if (!currentOk) {
        const alt = selectedProvider === "groq" ? "gemini" : "groq";
        if (aiHealth.providers?.[alt]?.configurado) {
          ui.providerSelect.value = alt;
          selectedProvider = alt;
        }
      }
    }

    ui.updateApiIndicator(apiHealth);
    ui.updateRdsIndicator(rdsHealth);
    ui.updateAiIndicator(aiHealth, selectedProvider);

    controller.updateConnectivity({
      apiOnline: apiHealth.online,
      hasSession: Boolean(apiClient.getAuthToken()),
    });

    if (apiHealth.online) {
      try {
        const { catalog } = await apiClient.fetchCatalog(runtime.VEHICLE_ID);
        controller.setCatalog(catalog);
        ui.renderVoiceGuide(catalog);
      } catch {
        // Conserva catálogo oficial verificado si la sincronización remota falla
      }
    }
  }

  async function refreshMicDevices() {
    const inputs = await audioManager.listAudioInputs();
    ui.updateMicDeviceList(inputs);
  }

  async function submitAudioToAI({ blob, filename, mimeType, durationMs }) {
    const provider = ui.providerSelect?.value || "groq";
    const token = getEffectiveBearerToken();
    const kb = (blob.size / 1024).toFixed(1);

    controller.setWorkflowState("INTERPRETANDO");
    ui.appendConsole(
      `Audio listo (${durationMs ? `${(durationMs / 1000).toFixed(1)} s · ` : ""}${kb} KB · ${mimeType || "audio"}). Enviando a POST /voice/interpret...`,
      "info"
    );
    ui.updateRecordingState({
      recording: false,
      mimeType: mimeType || "audio",
      statusText: `Interpretando con ${provider.toUpperCase()}...`,
    });

    if (!token) {
      throw new Error(
        "Se requiere token Bearer para POST /voice/interpret. Inicia sesión a la derecha (o configura tu token auxiliar)."
      );
    }

    const proposal = await aiClient.interpretAudio({
      audioBlob: blob,
      filename,
      durationMs,
      provider,
      authToken: token,
      catalog: apiClient.catalog,
    });

    lastProposalRendered = proposal;
    if (proposal.valido) {
      const registered = controller.propose(proposal);
      ui.renderProposal(registered, VOICE_LIMITS.PROPOSAL_TTL_MS);
      ui.appendConsole(
        `[IA ${proposal.proveedor.toUpperCase()}] Propuesta válida: ${proposal.codigo} (${proposal.duracion_ms} ms) — Confirma para ejecutar.`,
        "success",
        proposal.roundtrip_ms
      );
    } else {
      controller.propose(proposal);
      ui.renderProposal(proposal, 0);
      ui.appendConsole(
        `[IA ${proposal.proveedor.toUpperCase()}] Rechazada: ${proposal.motivo}`,
        "warn",
        proposal.roundtrip_ms
      );
    }
  }

  async function handleRecordToggle() {
    if (audioManager.isRecording) {
      await audioManager.stopRecording();
      return;
    }

    const provider = ui.providerSelect?.value || "groq";
    const selectedDeviceId = ui.micSelect?.value || "";

    ui.appendConsole(`Iniciando captura explícita de voz (máx. 8 s / 2 MB · proveedor ${provider})...`, "info");
    ui.updateRecordingProgress({ elapsedMs: 0, maxDurationMs: VOICE_LIMITS.MAX_RECORDING_MS, rms: 0 });

    try {
      activeRecordingPromise = audioManager.startRecording({ deviceId: selectedDeviceId });
      refreshMicDevices();
      const clip = await activeRecordingPromise;
      activeRecordingPromise = null;

      if (!clip || clip.cancelled) {
        controller.setWorkflowState(controller.getState().armed ? "CONFIRMADO" : "DESARMADO");
        ui.appendConsole("Grabación cancelada. Pistas de micrófono liberadas.", "warn");
        return;
      }

      await submitAudioToAI({
        blob: clip.blob,
        filename: `comando.${clip.extension}`,
        mimeType: clip.mimeType,
        durationMs: clip.durationMs,
      });
    } catch (err) {
      activeRecordingPromise = null;
      const statusTag = err?.status ? ` (HTTP ${err.status})` : "";
      const retryNote = err?.retryAfter ? ` · Reintenta en ~${err.retryAfter} s` : "";
      const msg = `Error de voz/IA${statusTag}: ${err?.message || "Fallo inesperado"}${retryNote}`;
      ui.appendConsole(msg, "error", err?.latencyMs ?? null);
      // Punto 6.2: ante error IA, 429, timeout o JSON inválido -> invalidar propuesta y desarmar
      controller.handleAiError(msg);
      lastProposalRendered = null;
      ui.renderProposal(null);
      if (err?.status === 429) {
        ui.updateAiIndicator({ online: true, providers: {}, latencyMs: err.latencyMs || 0 }, provider);
      }
    } finally {
      ui.updateRecordingState({ recording: false });
    }
  }

  async function handleAudioFileUpload(file) {
    if (!file) return;
    if (file.size > VOICE_LIMITS.MAX_AUDIO_BYTES) {
      ui.appendConsole("Archivo rechazado: supera el límite máximo de 2 MB.", "error");
      controller.handleAiError("Archivo de audio excede 2 MB");
      return;
    }
    try {
      await submitAudioToAI({
        blob: file,
        filename: file.name || "clip.webm",
        mimeType: file.type || "audio/webm",
        durationMs: null,
      });
    } catch (err) {
      const statusTag = err?.status ? ` (HTTP ${err.status})` : "";
      const msg = `Error analizando clip${statusTag}: ${err?.message || "Fallo inesperado"}`;
      ui.appendConsole(msg, "error", err?.latencyMs ?? null);
      controller.handleAiError(msg);
      lastProposalRendered = null;
      ui.renderProposal(null);
    } finally {
      ui.updateRecordingState({ recording: false });
      if (ui.inputAudioFile) ui.inputAudioFile.value = "";
    }
  }

  function handleLocalPhraseTest(rawPhrase) {
    const phrase = String(rawPhrase ?? ui.localPhraseInput?.value ?? "").trim();
    const proposal = interpretPhraseLocally(phrase, apiClient.catalog);
    lastProposalRendered = proposal;
    if (proposal.valido) {
      const registered = controller.propose(proposal);
      ui.renderProposal(registered, VOICE_LIMITS.PROPOSAL_TTL_MS);
    } else {
      controller.propose(proposal);
      ui.renderProposal(proposal, 0);
    }
  }

  async function handleConfirm() {
    try {
      await controller.confirmProposal();
    } catch (err) {
      ui.appendConsole(`Confirmación bloqueada: ${err?.message || err}`, "error");
    }
  }

  async function handleEmergencyStop(reason = "Botón DETENER prioritario (sin IA)") {
    if (audioManager.isRecording) {
      audioManager.cancelRecording();
    }
    await controller.triggerEmergencyStop(reason);
  }

  // --- Eventos de voz y propuestas ---
  ui.btnRecordToggle?.addEventListener("click", () => handleRecordToggle());
  ui.btnRecordCancel?.addEventListener("click", () => {
    audioManager.cancelRecording();
    ui.updateRecordingProgress({ elapsedMs: 0, maxDurationMs: VOICE_LIMITS.MAX_RECORDING_MS, rms: 0 });
  });
  ui.btnUploadAudio?.addEventListener("click", () => ui.inputAudioFile?.click());
  ui.inputAudioFile?.addEventListener("change", (ev) => {
    const file = ev.target?.files?.[0];
    if (file) handleAudioFileUpload(file);
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => refreshMicDevices());

  ui.providerSelect?.addEventListener("change", () => {
    userPickedProvider = true;
    ui.updateAiIndicator(lastAiHealth, ui.providerSelect.value);
    ui.appendConsole(`Proveedor IA seleccionado: ${ui.providerSelect.value.toUpperCase()}.`, "info");
  });

  ui.btnLocalInterpret?.addEventListener("click", () => handleLocalPhraseTest());
  ui.localPhraseInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      handleLocalPhraseTest();
    }
  });
  ui.localQuickPills?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-phrase]");
    if (!btn) return;
    const phrase = btn.getAttribute("data-phrase") || "";
    if (ui.localPhraseInput) ui.localPhraseInput.value = phrase;
    handleLocalPhraseTest(phrase);
  });

  // Clic en cualquier tarjeta de la Guía Visual de los 13 Movimientos
  ui.voiceGuideGrid?.addEventListener("click", (ev) => {
    const tile = ev.target.closest("[data-phrase]");
    if (!tile) return;
    const phrase = tile.getAttribute("data-phrase") || "";
    if (ui.localPhraseInput) ui.localPhraseInput.value = phrase;
    handleLocalPhraseTest(phrase);
  });

  ui.btnConfirm?.addEventListener("click", () => handleConfirm());
  ui.btnCancel?.addEventListener("click", () => {
    controller.cancelProposal("Cancelada con botón");
    lastProposalRendered = null;
    ui.renderProposal(null);
  });
  ui.btnEmergencyStop?.addEventListener("click", () => handleEmergencyStop("Botón DETENER directo (sin IA)"));

  // --- Modo Local / Real y Armado ---
  ui.btnModeLocal?.addEventListener("click", () => {
    controller.setMode("LOCAL");
  });
  ui.btnModeReal?.addEventListener("click", () => {
    try {
      controller.setMode("REAL");
    } catch (err) {
      ui.appendConsole(err.message, "warn");
    }
  });
  ui.btnArmToggle?.addEventListener("click", () => {
    try {
      const next = !controller.getState().armed;
      controller.setArmed(next);
    } catch (err) {
      ui.appendConsole(err.message, "warn");
    }
  });

  // --- Sesión real en backend de 21 APIs ---
  ui.loginForm?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const { session, latencyMs } = await apiClient.login(ui.inputEmail?.value, ui.inputPassword?.value);
      if (ui.inputPassword) ui.inputPassword.value = "";
      wsClient.setToken(apiClient.getAuthToken());
      wsClient.connect();
      controller.updateConnectivity({ hasSession: true });
      ui.updateSession(session, Boolean(manualVoiceToken));
      ui.appendConsole(`Sesión iniciada como ${session.email} (${session.rol}).`, "success", latencyMs);
      refreshAllHealth();
    } catch (err) {
      ui.appendConsole(`Login rechazado: ${err?.message || err}`, "error", err?.latencyMs ?? null);
    }
  });

  ui.btnGuest?.addEventListener("click", async () => {
    try {
      const { session, latencyMs } = await apiClient.requestGuestTrial();
      wsClient.setToken(apiClient.getAuthToken());
      wsClient.connect();
      controller.updateConnectivity({ hasSession: true });
      ui.updateSession(session, Boolean(manualVoiceToken));
      ui.appendConsole("Sesión Invitado (5 min) activada. Solo permite 01, 02 y 13.", "success", latencyMs);
      refreshAllHealth();
    } catch (err) {
      ui.appendConsole(`Error acceso invitado: ${err?.message || err}`, "error", err?.latencyMs ?? null);
    }
  });

  ui.btnLogout?.addEventListener("click", async () => {
    controller.disarm("Cierre de sesión manual", true);
    manualVoiceToken = "";
    if (ui.inputManualToken) ui.inputManualToken.value = "";
    await apiClient.logout();
    wsClient.setToken(null);
    controller.updateConnectivity({ hasSession: false });
    ui.updateSession(null, false);
    ui.appendConsole("Sesión cerrada y sistema desarmado.", "info");
  });

  ui.btnApplyManualToken?.addEventListener("click", () => {
    const val = String(ui.inputManualToken?.value || "").trim();
    manualVoiceToken = val;
    if (ui.inputManualToken) ui.inputManualToken.value = "";
    ui.updateSession(apiClient.getSession(), Boolean(manualVoiceToken));
    ui.appendConsole(
      manualVoiceToken
        ? "Token Bearer auxiliar cargado en memoria (no persiste al cerrar pestaña)."
        : "Token Bearer auxiliar borrado de memoria.",
      "info"
    );
  });

  // --- Configuración de endpoints HTTPS/WSS ---
  ui.configForm?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    try {
      runtime = saveRuntimeConfig({
        API_BASE_URL: ui.inputApiUrl?.value,
        WS_BASE_URL: ui.inputWsUrl?.value,
        AI_BASE_URL: ui.inputAiUrl?.value,
        VEHICLE_ID: ui.inputVehicleId?.value,
      });
      ui.setRuntimeInputs(runtime);
      apiClient.setRuntime({ apiBaseUrl: runtime.API_BASE_URL, vehicleId: runtime.VEHICLE_ID });
      aiClient.setBaseUrl(runtime.AI_BASE_URL);
      wsClient.setRuntime({ wsBaseUrl: runtime.WS_BASE_URL, vehicleId: runtime.VEHICLE_ID });
      controller.disarm("Cambio de configuración de endpoints", false);
      wsClient.connect();
      refreshAllHealth();
      ui.appendConsole("Endpoints HTTPS/WSS actualizados y verificando salud...", "success");
    } catch (err) {
      ui.appendConsole(`Configuración rechazada: ${err?.message || err}`, "error");
    }
  });

  ui.btnReconnectWs?.addEventListener("click", () => {
    ui.appendConsole("Reconectando canal WSS (sin reenviar comandos anteriores)...", "info");
    wsClient.connect();
  });
  ui.btnRefreshHealth?.addEventListener("click", () => {
    ui.appendConsole("Verificando salud real de API, RDS y Servicio Auxiliar IA...", "info");
    refreshAllHealth();
  });
  ui.btnClearConsole?.addEventListener("click", () => ui.clearConsole());

  // --- Seguridad de ciclo de vida: pantalla oculta / cierre de página ---
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (audioManager.isRecording) audioManager.cancelRecording();
      controller.disarm("Pestaña o pantalla oculta (visibilitychange)", true);
    }
  });

  window.addEventListener("beforeunload", () => {
    audioManager.cleanup();
    controller.disarm("Cierre de ventana", false);
    wsClient.disconnect();
  });

  // --- Accesibilidad y atajos de teclado ---
  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target?.tagName || "").toUpperCase();
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

    if (ev.key === "Escape") {
      ev.preventDefault();
      handleEmergencyStop("Tecla Escape — DETENER directo sin IA");
      return;
    }
    if (isTyping) return;

    if (ev.code === "Space") {
      ev.preventDefault();
      handleEmergencyStop("Tecla Espacio — DETENER directo sin IA");
    } else if (ev.key === "m" || ev.key === "M") {
      ev.preventDefault();
      handleRecordToggle();
    } else if (ev.key === "Enter" && controller.getState().pendingProposal) {
      ev.preventDefault();
      handleConfirm();
    } else if ((ev.key === "x" || ev.key === "X") && controller.getState().pendingProposal) {
      ev.preventDefault();
      controller.cancelProposal("Tecla X");
      lastProposalRendered = null;
      ui.renderProposal(null);
    }
  });

  // Reloj de vigencia de propuesta
  window.setInterval(() => {
    const st = controller.getState();
    if (st.pendingProposal) {
      ui.updateControllerState(st);
    }
  }, 500);

  // Restaurar sesión previa de la misma pestaña si existe en sessionStorage
  const restoredSession = apiClient.getSession();
  if (restoredSession && apiClient.getAuthToken()) {
    wsClient.setToken(apiClient.getAuthToken());
    controller.updateConnectivity({ hasSession: true });
  }
  ui.updateSession(restoredSession, false);
  ui.updateControllerState(controller.getState());
  ui.appendConsole(
    "Práctica 5.3 iniciada en SIMULACIÓN LOCAL y DESARMADO. Hardware desconectado; la validación concluye en WSS.",
    "info"
  );

  // Conexión WSS de escucha, lista de micrófonos y sondeo periódico de salud
  refreshMicDevices();
  wsClient.connect();
  refreshAllHealth();
  window.setInterval(() => {
    if (!document.hidden) refreshAllHealth();
  }, VOICE_LIMITS.HEALTH_POLL_INTERVAL_MS);
}

document.addEventListener("DOMContentLoaded", bootstrap);
