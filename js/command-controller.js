/**
 * @file command-controller.js
 * Máquina de estados determinista de seguridad para control por voz IA (Práctica 5.3).
 *
 * REGLAS DE SEGURIDAD INQUEBRANTABLES:
 * 1. Inicia SIEMPRE desarmado (`armed = false`) y en modo `LOCAL` (simulación).
 * 2. La IA SOLO PROPONE: ninguna propuesta se ejecuta hasta recibir confirmación explícita humana.
 * 3. Cada propuesta tiene vigencia limitada (`proposalTtlMs = 20000 ms`); si vence, se rechaza.
 * 4. Solo puede existir UN movimiento activo a la vez; las acciones continuas respetan `duracion_ms`
 *    acotada y luego solicitan `DETENER` automáticamente.
 * 5. `DETENER` prioritario (`id_comando = 13`) es DIRECTO y 100 % INDEPENDIENTE de la IA.
 * 6. Ante fallo HTTP, desconexión WSS, error grave o pestaña oculta: desarma inmediatamente,
 *    cancela propuestas/temporizadores y solicita STOP si hay canal disponible.
 * 7. NUNCA encola ni reenvía comandos automáticamente tras reconectar.
 */

import { OFFICIAL_CATALOG, VOICE_LIMITS, getCommandByCode } from "./config.js";

export class VoiceCommandController {
  constructor({
    catalog = OFFICIAL_CATALOG,
    proposalTtlMs = VOICE_LIMITS.PROPOSAL_TTL_MS,
    nowFn = () => Date.now(),
    setTimerFn = (fn, ms) => setTimeout(fn, ms),
    clearTimerFn = (id) => clearTimeout(id),
    onDispatchReal = async () => ({}),
    onStateChange = () => {},
    onLog = () => {},
  } = {}) {
    this.catalog = catalog;
    this.proposalTtlMs = proposalTtlMs;
    this._now = nowFn;
    this._setTimer = setTimerFn;
    this._clearTimer = clearTimerFn;
    this._onDispatchReal = onDispatchReal;
    this._onStateChange = onStateChange;
    this._onLog = onLog;

    this.mode = "LOCAL"; // "LOCAL" | "REAL"
    this.armed = false;
    this.apiOnline = false;
    this.wsOnline = false;
    this.hasSession = false;

    this.pendingProposal = null;
    this.activeCommand = "DETENER";
    this.activeCommandId = 13;
    this.activeUntilTs = null;
    this.inFlight = false;
    this.lastHttpResult = null;
    this.lastDisarmReason = "";

    this._pulseTimer = null;
    this._expiryTimer = null;
  }

  getState() {
    const now = this._now();
    const pendingRemainingMs = this.pendingProposal
      ? Math.max(0, this.pendingProposal.expiresAt - now)
      : 0;
    return {
      mode: this.mode,
      armed: this.armed,
      apiOnline: this.apiOnline,
      wsOnline: this.wsOnline,
      hasSession: this.hasSession,
      canArmReal: this.apiOnline && this.wsOnline && this.hasSession,
      pendingProposal: this.pendingProposal ? { ...this.pendingProposal } : null,
      pendingRemainingMs,
      activeCommand: this.activeCommand,
      activeCommandId: this.activeCommandId,
      activeUntilTs: this.activeUntilTs,
      inFlight: this.inFlight,
      lastHttpResult: this.lastHttpResult ? { ...this.lastHttpResult } : null,
      lastDisarmReason: this.lastDisarmReason,
    };
  }

  setCatalog(catalog) {
    if (Array.isArray(catalog) && catalog.length > 0) {
      this.catalog = catalog;
    }
  }

  updateConnectivity({ apiOnline, wsOnline, hasSession }) {
    const prevWs = this.wsOnline;
    if (typeof apiOnline === "boolean") this.apiOnline = apiOnline;
    if (typeof wsOnline === "boolean") this.wsOnline = wsOnline;
    if (typeof hasSession === "boolean") this.hasSession = hasSession;

    // Si está armado en modo REAL y cae API, WSS o sesión -> desarme inmediato sin reenvío
    if (this.mode === "REAL" && this.armed) {
      if (!this.apiOnline) {
        this.disarm("API principal fuera de línea", false);
        return;
      }
      if (!this.wsOnline && prevWs) {
        this.disarm("Canal WSS desconectado", this.apiOnline);
        return;
      }
      if (!this.hasSession) {
        this.disarm("Sesión cerrada o expirada", false);
        return;
      }
    }
    this._emit();
  }

  setMode(nextMode) {
    const target = nextMode === "REAL" ? "REAL" : "LOCAL";
    if (target === "REAL" && (!this.apiOnline || !this.wsOnline || !this.hasSession)) {
      throw new Error(
        "No se puede pasar a Control Real sin sesión autenticada, API disponible y WSS conectado."
      );
    }
    if (this.mode !== target) {
      this._clearPulseTimer();
      this.armed = false; // Siempre inicia desarmado al cambiar de modo
      this.mode = target;
      this._log(`Modo cambiado a ${target} (inicia DESARMADO por seguridad).`, "info");
      this._emit();
    }
    return this.getState();
  }

  setArmed(wantArmed) {
    if (!wantArmed) {
      this.disarm("Desarmado manual por el operador", false);
      return this.getState();
    }
    if (this.mode === "REAL") {
      if (!this.hasSession) {
        throw new Error("Inicia sesión con tus credenciales antes de armar envío real.");
      }
      if (!this.apiOnline || !this.wsOnline) {
        throw new Error("No se puede armar control real si la API AWS o el WSS no están en línea.");
      }
    }
    this.armed = true;
    this.lastDisarmReason = "";
    this._log(`Control ${this.mode} ARMADO. Las propuestas seguirán requiriendo confirmación explícita.`, "warn");
    this._emit();
    return this.getState();
  }

  /**
   * Registra una propuesta ya validada. NUNCA la ejecuta automáticamente.
   */
  propose(validatedProposal) {
    this._clearExpiryTimer();

    if (!validatedProposal || validatedProposal.valido !== true) {
      this.pendingProposal = null;
      const reason = validatedProposal?.motivo || "Propuesta inválida rechazada.";
      this._log(`Propuesta rechazada: ${reason}`, "warn");
      this._emit();
      return null;
    }

    const catalogEntry = getCommandByCode(validatedProposal.codigo, this.catalog);
    if (!catalogEntry) {
      this.pendingProposal = null;
      this._log(`Propuesta descartada: código '${validatedProposal.codigo}' no está en el catálogo activo.`, "error");
      this._emit();
      return null;
    }

    const now = this._now();
    this.pendingProposal = {
      ...validatedProposal,
      id_comando: catalogEntry.id_comando,
      etiqueta: catalogEntry.etiqueta,
      discreto: Boolean(catalogEntry.discreto),
      createdAt: now,
      expiresAt: now + this.proposalTtlMs,
    };

    this._expiryTimer = this._setTimer(() => {
      if (this.pendingProposal && this._now() >= this.pendingProposal.expiresAt) {
        const expiredCode = this.pendingProposal.codigo;
        this.pendingProposal = null;
        this._log(`Propuesta '${expiredCode}' venció sin confirmación (${Math.round(this.proposalTtlMs / 1000)} s).`, "warn");
        this._emit();
      }
    }, this.proposalTtlMs + 30);

    this._log(
      `Propuesta vigente lista para confirmar: ${catalogEntry.etiqueta} (${this.pendingProposal.duracion_ms} ms) — NO ejecutada aún.`,
      "info"
    );
    this._emit();
    return { ...this.pendingProposal };
  }

  cancelProposal(reason = "Cancelada por el operador") {
    this._clearExpiryTimer();
    if (!this.pendingProposal) return false;
    const prev = this.pendingProposal.codigo;
    this.pendingProposal = null;
    this._log(`Propuesta '${prev}' descartada (${reason}).`, "info");
    this._emit();
    return true;
  }

  /**
   * Confirmación humana explícita de la propuesta vigente.
   */
  async confirmProposal() {
    if (!this.pendingProposal) {
      throw new Error("No hay ninguna propuesta vigente por confirmar.");
    }

    const now = this._now();
    if (now > this.pendingProposal.expiresAt) {
      this.pendingProposal = null;
      this._clearExpiryTimer();
      this._emit();
      throw new Error("La propuesta expiró por seguridad. Graba una nueva instrucción.");
    }

    if (this.inFlight) {
      throw new Error("Hay un envío en curso. Espera la respuesta o presiona DETENER.");
    }

    if (!this.armed) {
      throw new Error("El sistema está DESARMADO. Habilita el envío antes de confirmar.");
    }

    const proposal = { ...this.pendingProposal };
    this.pendingProposal = null;
    this._clearExpiryTimer();

    // Si la propuesta fue DETENER, delega a la ruta directa prioritaria
    if (proposal.codigo === "DETENER" || proposal.id_comando === 13) {
      return this.triggerEmergencyStop("Confirmación explícita de propuesta DETENER");
    }

    // Garantía de un único movimiento activo
    this._clearPulseTimer();

    if (this.mode === "LOCAL") {
      this.activeCommand = proposal.codigo;
      this.activeCommandId = proposal.id_comando;
      this.activeUntilTs = proposal.discreto ? null : this._now() + proposal.duracion_ms;
      this.lastHttpResult = {
        simulated: true,
        accepted: true,
        status: 200,
        id_comando: proposal.id_comando,
        codigo: proposal.codigo,
        duracion_ms: proposal.duracion_ms,
        timestamp: new Date(this._now()).toISOString(),
        detail: "Simulación local (no se envió tráfico REST a AWS)",
      };
      this._log(
        `[LOCAL] Confirmado: ${proposal.etiqueta} (${proposal.duracion_ms} ms simulados).`,
        "success"
      );
      this._emit();

      if (!proposal.discreto && proposal.duracion_ms > 0) {
        this._pulseTimer = this._setTimer(() => {
          this.activeCommand = "DETENER";
          this.activeCommandId = 13;
          this.activeUntilTs = null;
          this._log(`[LOCAL] Fin de duración (${proposal.duracion_ms} ms) → retorno simulado a DETENER.`, "info");
          this._emit();
        }, proposal.duracion_ms);
      }
      return this.lastHttpResult;
    }

    // MODO REAL: verifica nuevamente precondiciones estrictas
    if (!this.apiOnline || !this.wsOnline || !this.hasSession) {
      this.disarm("Canal real no disponible al confirmar", false);
      throw new Error("Canal API/WSS no disponible. Sistema desarmado; no se reenviará automáticamente.");
    }

    this.inFlight = true;
    this._emit();

    try {
      const response = await this._onDispatchReal({
        id_comando: proposal.id_comando,
        codigo: proposal.codigo,
        origen: VOICE_LIMITS.ORIGIN_TAG,
        duracion_ms: proposal.duracion_ms,
        propuesta_id: proposal.propuesta_id,
      });

      this.activeCommand = proposal.codigo;
      this.activeCommandId = proposal.id_comando;
      this.activeUntilTs = proposal.discreto ? null : this._now() + proposal.duracion_ms;
      this.lastHttpResult = {
        simulated: false,
        accepted: true,
        status: response?.status || 200,
        latencyMs: response?.latencyMs || 0,
        id_comando: proposal.id_comando,
        codigo: proposal.codigo,
        duracion_ms: proposal.duracion_ms,
        timestamp: new Date(this._now()).toISOString(),
        detail: `HTTP ${response?.status || 200} aceptado · origen ${VOICE_LIMITS.ORIGIN_TAG}`,
      };
      this._log(
        `[REAL HTTP ${this.lastHttpResult.status}] Aceptado ${proposal.etiqueta} (${this.lastHttpResult.latencyMs} ms). Esperando confirmación WSS...`,
        "success"
      );

      // Para movimientos continuos (01..08), respeta la duración simulada acotada y luego envía STOP
      if (!proposal.discreto && proposal.duracion_ms > 0) {
        this._pulseTimer = this._setTimer(() => {
          if (this.mode === "REAL" && this.armed && this.apiOnline) {
            this._sendStopQuietly(`Fin de duración acotada (${proposal.duracion_ms} ms)`).catch(() => {});
          }
        }, proposal.duracion_ms);
      }

      return this.lastHttpResult;
    } catch (err) {
      this.lastHttpResult = {
        simulated: false,
        accepted: false,
        status: err?.status || 0,
        id_comando: proposal.id_comando,
        codigo: proposal.codigo,
        timestamp: new Date(this._now()).toISOString(),
        detail: err?.message || "Error HTTP al enviar comando",
      };
      // Ante fallo HTTP: desarmar y solicitar STOP si hay canal disponible, sin reintentar comando original
      this.disarm(`Fallo HTTP (${this.lastHttpResult.detail})`, this.apiOnline);
      throw err;
    } finally {
      this.inFlight = false;
      this._emit();
    }
  }

  /**
   * STOP DIRECTO PRIORITARIO — 100 % INDEPENDIENTE DE LA IA.
   * Funciona incluso si Gemini/Groq/servicio auxiliar están caídos o en 429.
   */
  async triggerEmergencyStop(reason = "Botón DETENER prioritario (sin IA)") {
    this._clearPulseTimer();
    this._clearExpiryTimer();
    this.pendingProposal = null;
    this.activeCommand = "DETENER";
    this.activeCommandId = 13;
    this.activeUntilTs = null;

    if (this.mode === "LOCAL") {
      this.lastHttpResult = {
        simulated: true,
        accepted: true,
        status: 200,
        id_comando: 13,
        codigo: "DETENER",
        duracion_ms: 0,
        timestamp: new Date(this._now()).toISOString(),
        detail: `STOP local directo sin IA (${reason})`,
      };
      this._log(`[STOP DIRECTO LOCAL] ${reason}`, "danger");
      this._emit();
      return this.lastHttpResult;
    }

    if (!this.apiOnline) {
      this.armed = false;
      this.lastDisarmReason = `STOP sin canal API (${reason})`;
      this._log(`[STOP] API fuera de línea: sistema desarmado. (Sin watchdog físico en hardware).`, "danger");
      this._emit();
      return { accepted: false, id_comando: 13, codigo: "DETENER", detail: "API fuera de línea" };
    }

    return this._sendStopQuietly(reason);
  }

  async _sendStopQuietly(reason) {
    try {
      const response = await this._onDispatchReal({
        id_comando: 13,
        codigo: "DETENER",
        origen: VOICE_LIMITS.ORIGIN_STOP_TAG,
        duracion_ms: 0,
        propuesta_id: "stop_directo",
      });
      this.activeCommand = "DETENER";
      this.activeCommandId = 13;
      this.activeUntilTs = null;
      this.lastHttpResult = {
        simulated: false,
        accepted: true,
        status: response?.status || 200,
        latencyMs: response?.latencyMs || 0,
        id_comando: 13,
        codigo: "DETENER",
        duracion_ms: 0,
        timestamp: new Date(this._now()).toISOString(),
        detail: `STOP directo HTTP ${response?.status || 200} sin IA (${reason})`,
      };
      this._log(`[STOP DIRECTO HTTP ${this.lastHttpResult.status}] ${reason} (${this.lastHttpResult.latencyMs} ms)`, "danger");
      this._emit();
      return this.lastHttpResult;
    } catch (err) {
      this.armed = false;
      this.lastDisarmReason = `Error enviando STOP: ${err?.message || "desconocido"}`;
      this._log(`[ERROR STOP] ${this.lastDisarmReason} — sistema desarmado.`, "danger");
      this._emit();
      return { accepted: false, id_comando: 13, codigo: "DETENER", detail: this.lastDisarmReason };
    }
  }

  /**
   * Desarme automático por seguridad (fallo, desconexión, pestaña oculta o cierre).
   * Nunca guarda ni reenvía comandos pendientes tras reconectar.
   */
  disarm(reason, requestStopIfChannelAvailable = true) {
    const wasArmed = this.armed;
    const wasMoving = this.activeCommand !== "DETENER";
    this._clearPulseTimer();
    this._clearExpiryTimer();
    this.pendingProposal = null;
    this.armed = false;
    this.activeCommand = "DETENER";
    this.activeCommandId = 13;
    this.activeUntilTs = null;
    this.lastDisarmReason = reason;

    if (wasArmed || wasMoving) {
      this._log(`[DESARMADO] ${reason}. Cola de reenvío: VACÍA (0 comandos reenviados).`, "warn");
    }

    if (requestStopIfChannelAvailable && this.mode === "REAL" && this.apiOnline && (wasArmed || wasMoving)) {
      this._sendStopQuietly(`Desarme seguro: ${reason}`).catch(() => {});
    } else {
      this._emit();
    }
  }

  _clearPulseTimer() {
    if (this._pulseTimer !== null) {
      this._clearTimer(this._pulseTimer);
      this._pulseTimer = null;
    }
  }

  _clearExpiryTimer() {
    if (this._expiryTimer !== null) {
      this._clearTimer(this._expiryTimer);
      this._expiryTimer = null;
    }
  }

  _emit() {
    this._onStateChange(this.getState());
  }

  _log(message, level = "info") {
    this._onLog({ message, level, timestamp: new Date(this._now()) });
  }
}
