/**
 * @file ws-client.js
 * Cliente WebSocket seguro (WSS) conectado al canal real `/ws/{id_vehiculo}` (fallback `/ws`).
 *
 * GARANTÍAS:
 * - Maneja explícitamente open, message, error y close.
 * - Reconexión con espera exponencial creciente y límite máximo de intentos.
 * - Filtra eventos por `id_vehiculo` y valida tipos de evento conocidos.
 * - Correlaciona con `id_comando` / `codigo` y marca de hora del último evento recibido.
 * - NUNCA reenvía comandos pendientes tras reconectar.
 * - Nunca afirma ejecución física de motores a partir del evento WSS.
 */

import { ENDPOINTS, KNOWN_WS_EVENTS, VOICE_LIMITS, isValidSecureWsUrl } from "./config.js";

export class IoTWebSocketClient {
  constructor({
    wsBaseUrl,
    vehicleId = 1,
    onStatusChange = () => {},
    onEvent = () => {},
    onLog = () => {},
  } = {}) {
    this.wsBaseUrl = String(wsBaseUrl || "").replace(/\/+$/, "");
    this.vehicleId = Number(vehicleId) || 1;
    this._onStatusChange = onStatusChange;
    this._onEvent = onEvent;
    this._onLog = onLog;

    this._socket = null;
    this._token = null;
    this._manualClose = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._useFallbackRoute = false;
    this.connected = false;
  }

  setRuntime({ wsBaseUrl, vehicleId }) {
    if (wsBaseUrl) {
      const clean = String(wsBaseUrl).trim().replace(/\/+$/, "");
      if (!isValidSecureWsUrl(clean)) {
        throw new Error("URL WSS inválida. Usa WSS en producción (o WS solo en localhost).");
      }
      this.wsBaseUrl = clean;
    }
    if (Number.isInteger(Number(vehicleId)) && Number(vehicleId) > 0) {
      this.vehicleId = Number(vehicleId);
    }
  }

  setToken(token) {
    this._token = token || null;
  }

  _buildUrl() {
    const route = this._useFallbackRoute
      ? ENDPOINTS.WS_FALLBACK
      : ENDPOINTS.WS_VEHICULO(this.vehicleId);
    const query = this._token ? `?token=${encodeURIComponent(this._token)}` : "";
    return `${this.wsBaseUrl}${route}${query}`;
  }

  connect() {
    if (!isValidSecureWsUrl(this.wsBaseUrl)) {
      this._onStatusChange({ state: "offline", detail: "URL WSS insegura" });
      return;
    }

    this._clearReconnectTimer();
    this._manualClose = false;

    if (this._socket) {
      try {
        this._socket.onclose = null;
        this._socket.close();
      } catch {
        // ignorar
      }
      this._socket = null;
    }

    const url = this._buildUrl();
    this._onStatusChange({ state: "connecting", detail: `Conectando a ${routeSafeLabel(url)}` });

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this._onStatusChange({ state: "offline", detail: err?.message || "Error creando WebSocket" });
      this._scheduleReconnect();
      return;
    }

    this._socket = ws;

    ws.onopen = () => {
      this.connected = true;
      this._reconnectAttempts = 0;
      this._onStatusChange({
        state: "online",
        detail: `En línea (/ws/${this.vehicleId}) · Sin reenvío automático`,
      });
      this._onLog({ message: `WSS conectado a /ws/${this.vehicleId} (escucha en tiempo real).`, level: "success" });
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        this._onLog({ message: "Trama WSS no JSON ignorada por seguridad.", level: "warn" });
        return;
      }

      if (!data || typeof data !== "object") return;

      // Filtrar estrictamente por vehículo si el evento incluye id_vehiculo
      const evVehicle = data.id_vehiculo ?? data.estado?.id_vehiculo;
      if (evVehicle !== undefined && evVehicle !== null && Number(evVehicle) !== this.vehicleId) {
        return;
      }

      const eventType = String(data.evento || "DESCONOCIDO").toUpperCase();
      const known = KNOWN_WS_EVENTS.includes(eventType);

      const normalized = {
        evento: eventType,
        conocido: known,
        id_vehiculo: Number(evVehicle ?? this.vehicleId),
        id_comando: data.id_comando ?? data.estado?.id_comando ?? null,
        codigo: data.codigo || data.comando || data.estado?.comando || null,
        codigo_num: data.codigo_num ?? data.estado?.codigo ?? null,
        origen: data.origen || null,
        guardado_en_historial: data.guardado_en_historial ?? null,
        receivedAt: new Date(),
        raw: data,
      };

      this._onEvent(normalized);
    };

    ws.onerror = () => {
      this._onLog({ message: "Error en canal WSS (posible certificado o red).", level: "error" });
    };

    ws.onclose = (ev) => {
      const wasConnected = this.connected;
      this.connected = false;
      this._socket = null;

      if (this._manualClose) {
        this._onStatusChange({ state: "offline", detail: "Desconectado manualmente" });
        return;
      }

      // Si falló /ws/{id} antes de conectar, probar ruta fallback /ws una vez
      if (!wasConnected && !this._useFallbackRoute) {
        this._useFallbackRoute = true;
      }

      this._onStatusChange({
        state: "offline",
        detail: `Desconectado (código ${ev.code || "cerrado"})`,
      });
      this._onLog({
        message: `WSS cerrado (código ${ev.code || 0}). No se reenviarán comandos al reconectar.`,
        level: "warn",
      });
      this._scheduleReconnect();
    };
  }

  disconnect() {
    this._manualClose = true;
    this._clearReconnectTimer();
    this.connected = false;
    if (this._socket) {
      try {
        this._socket.close(1000, "Cierre normal cliente");
      } catch {
        // ignorar
      }
      this._socket = null;
    }
    this._onStatusChange({ state: "offline", detail: "Desconectado" });
  }

  _scheduleReconnect() {
    if (this._manualClose) return;
    if (this._reconnectAttempts >= VOICE_LIMITS.WS_MAX_RECONNECT_ATTEMPTS) {
      this._onStatusChange({
        state: "offline",
        detail: `Reconexión agotada (${VOICE_LIMITS.WS_MAX_RECONNECT_ATTEMPTS} intentos)`,
      });
      this._onLog({
        message: "Se alcanzó el límite de reconexiones WSS. Pulsa 'Reconectar WSS' manualmente.",
        level: "error",
      });
      return;
    }

    const delayMs = Math.min(
      VOICE_LIMITS.WS_MAX_RECONNECT_MS,
      VOICE_LIMITS.WS_INITIAL_RECONNECT_MS * Math.pow(1.8, this._reconnectAttempts)
    );
    this._reconnectAttempts += 1;

    this._onStatusChange({
      state: "reconnecting",
      detail: `Reintento ${this._reconnectAttempts}/${VOICE_LIMITS.WS_MAX_RECONNECT_ATTEMPTS} en ${(delayMs / 1000).toFixed(1)} s`,
    });

    this._reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      window.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }
}

function routeSafeLabel(url) {
  return String(url).split("?")[0];
}
