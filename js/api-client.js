/**
 * @file api-client.js
 * Cliente REST centralizado para las 21 APIs existentes en AWS EC2 (FastAPI + Amazon RDS).
 *
 * REGLAS:
 * - GET solo realiza consultas (salud API `/`, diagnóstico RDS `/api/health/db`, catálogo, estado).
 * - Escritura únicamente según contrato real: `POST /api/control/movimiento`.
 * - Timeout con AbortController, validación estricta de catálogo/JSON, autenticación Bearer real.
 * - Si `/api/health/db` no responde o falla, informa `Sin verificar` / `No disponible` sin simular éxito.
 */

import {
  ENDPOINTS,
  OFFICIAL_CATALOG,
  VOICE_LIMITS,
  getCommandById,
  isValidSecureHttpUrl,
} from "./config.js";

const SESSION_TOKEN_KEY = "voice_ai_5_3_token_v1";
const SESSION_USER_KEY = "voice_ai_5_3_user_v1";

export class IoTApiClient {
  constructor({ apiBaseUrl, vehicleId = 1, timeoutMs = VOICE_LIMITS.REST_TIMEOUT_MS, fetchImpl = null } = {}) {
    this.apiBaseUrl = String(apiBaseUrl || "").replace(/\/+$/, "");
    this.vehicleId = Number(vehicleId) || 1;
    this.timeoutMs = timeoutMs;
    // Evita TypeError: Illegal invocation en navegadores al invocar window.fetch sin contexto Window
    this._fetch = typeof fetchImpl === "function"
      ? (...args) => fetchImpl(...args)
      : (...args) => globalThis.fetch(...args);
    this.token = null;
    this.session = null;
    this.catalog = [...OFFICIAL_CATALOG];
    this._restoreSession();
  }

  _restoreSession() {
    try {
      const savedToken = window.sessionStorage?.getItem(SESSION_TOKEN_KEY);
      const savedUser = window.sessionStorage?.getItem(SESSION_USER_KEY);
      if (savedToken && savedUser) {
        this.token = savedToken;
        this.session = JSON.parse(savedUser);
      }
    } catch {
      // sessionStorage no disponible
    }
  }

  _persistSession() {
    try {
      if (this.token && this.session) {
        window.sessionStorage?.setItem(SESSION_TOKEN_KEY, this.token);
        window.sessionStorage?.setItem(SESSION_USER_KEY, JSON.stringify(this.session));
      } else {
        window.sessionStorage?.removeItem(SESSION_TOKEN_KEY);
        window.sessionStorage?.removeItem(SESSION_USER_KEY);
      }
    } catch {
      // ignorar
    }
  }

  setRuntime({ apiBaseUrl, vehicleId }) {
    if (apiBaseUrl) {
      const clean = String(apiBaseUrl).trim().replace(/\/+$/, "");
      if (!isValidSecureHttpUrl(clean)) {
        throw new Error("La URL de la API debe usar HTTPS (o HTTP solo en localhost).");
      }
      this.apiBaseUrl = clean;
    }
    if (Number.isInteger(Number(vehicleId)) && Number(vehicleId) > 0) {
      this.vehicleId = Number(vehicleId);
    }
  }

  getAuthToken() {
    return this.token;
  }

  getSession() {
    return this.session ? { ...this.session } : null;
  }

  async _request(path, { method = "GET", body = null, auth = true, timeoutMs = this.timeoutMs } = {}) {
    if (!isValidSecureHttpUrl(this.apiBaseUrl)) {
      throw new Error("API_BASE_URL insegura o inválida.");
    }

    const headers = { Accept: "application/json" };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = performance.now();

    let resp;
    try {
      const fetchFn = this._fetch;
      resp = await fetchFn(`${this.apiBaseUrl}${path}`, {
        method,
        mode: "cors",
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new Error(`Timeout REST (${Math.round(timeoutMs / 1000)} s) en ${method} ${path}`);
      }
      throw new Error(`Error de red/CORS al consultar ${method} ${path}`);
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }

    if (!resp.ok) {
      const err = new Error(data?.detail || `Error HTTP ${resp.status} en ${method} ${path}`);
      err.status = resp.status;
      err.latencyMs = latencyMs;
      throw err;
    }

    return { status: resp.status, latencyMs, data };
  }

  /** GET / — Salud real de las 21 APIs */
  async checkApiHealth() {
    try {
      const res = await this._request(ENDPOINTS.ROOT_HEALTH, { method: "GET", auth: false, timeoutMs: 5000 });
      return {
        online: res.data?.status === "online",
        status: res.status,
        latencyMs: res.latencyMs,
        totalSp: res.data?.total_sp_soportados ?? 21,
      };
    } catch (err) {
      return { online: false, status: err?.status || 0, latencyMs: err?.latencyMs || 0, detail: err?.message };
    }
  }

  /** GET /api/health/db — Diagnóstico real RDS (muestra 'Sin verificar' si no existe/no responde) */
  async checkRdsHealth() {
    try {
      const res = await this._request(ENDPOINTS.RDS_HEALTH, { method: "GET", auth: false, timeoutMs: 5000 });
      if (res.data?.rds_status === "online") {
        return {
          state: "online",
          label: "Disponible",
          latencyMs: res.latencyMs,
          vehiculos: res.data?.vehiculos_registrados ?? null,
        };
      }
      return { state: "unverified", label: "Sin verificar", latencyMs: res.latencyMs };
    } catch (err) {
      if (err?.status === 503) {
        return { state: "offline", label: "RDS no disponible (503)", latencyMs: err?.latencyMs || 0 };
      }
      return { state: "unverified", label: "Sin verificar", latencyMs: err?.latencyMs || 0 };
    }
  }

  /** GET /api/vehiculos/{id}/comandos — Sincroniza catálogo real de Amazon RDS */
  async fetchCatalog(vehicleId = this.vehicleId) {
    const res = await this._request(ENDPOINTS.COMANDOS_VEHICULO(vehicleId), {
      method: "GET",
      auth: true,
    });
    if (!Array.isArray(res.data) || res.data.length === 0) {
      throw new Error("El catálogo devuelto por la API está vacío o tiene formato inválido.");
    }

    const merged = res.data
      .filter((item) => Number.isInteger(Number(item.id_comando)) && typeof item.nombre === "string")
      .map((item) => {
        const ref = getCommandById(Number(item.id_comando), OFFICIAL_CATALOG);
        const nombre = String(item.nombre).trim().toUpperCase();
        return Object.freeze({
          id_comando: Number(item.id_comando),
          codigo: Number(item.codigo ?? item.id_comando),
          nombre,
          etiqueta: ref?.etiqueta || `${String(item.id_comando).padStart(2, "0")} · ${nombre}`,
          icono: ref?.icono || "🎛️",
          categoria: ref?.categoria || "CATALOGO",
          discreto: ref ? Boolean(ref.discreto) : [9, 10, 11, 12, 13].includes(Number(item.id_comando)),
          ejemplo: ref?.ejemplo || String(item.descripcion || nombre),
          decir: ref?.decir || ref?.ejemplo || nombre,
        });
      });

    if (merged.length === 0) {
      throw new Error("No se encontraron comandos válidos en el catálogo remoto.");
    }

    this.catalog = merged;
    return { catalog: merged, latencyMs: res.latencyMs };
  }

  /** GET /api/vehiculos/{id}/estado — Consulta estado actual del vehículo */
  async fetchVehicleState(vehicleId = this.vehicleId) {
    return this._request(ENDPOINTS.ESTADO_VEHICULO(vehicleId), { method: "GET", auth: true });
  }

  /** POST /api/auth/login — Autenticación real contra Amazon RDS */
  async login(email, password) {
    const cleanEmail = String(email || "").trim();
    const rawPwd = String(password || "");
    if (!cleanEmail || !rawPwd) {
      throw new Error("Ingresa correo y contraseña válidos.");
    }
    const res = await this._request(ENDPOINTS.AUTH_LOGIN, {
      method: "POST",
      auth: false,
      body: { email: cleanEmail, password: rawPwd },
    });
    if (!res.data?.token) {
      throw new Error("Respuesta de login inválida: falta token Bearer.");
    }
    this.token = res.data.token;
    this.session = {
      email: res.data.email || cleanEmail,
      nombre_completo: res.data.nombre_completo || cleanEmail,
      rol: String(res.data.rol || "USUARIO").toUpperCase(),
      vehiculos_asignados: res.data.vehiculos_asignados || [this.vehicleId],
      expira_en_segundos: res.data.expira_en_segundos || 28800,
    };
    this._persistSession();
    return { session: this.getSession(), latencyMs: res.latencyMs };
  }

  /** POST /api/invitado/solicitar-prueba — Sesión temporal exclusiva (5 min) */
  async requestGuestTrial(email = "invitado@iot.com") {
    const res = await this._request(ENDPOINTS.INVITADO_PRUEBA, {
      method: "POST",
      auth: false,
      body: { id_vehiculo: this.vehicleId, email_invitado: email },
    });
    if (!res.data?.token_sesion) {
      throw new Error("No se recibió token de invitado.");
    }
    this.token = res.data.token_sesion;
    this.session = {
      email,
      nombre_completo: "Invitado (Prueba 5 min)",
      rol: "INVITADO",
      vehiculos_asignados: [this.vehicleId],
      expira_en_segundos: 300,
    };
    this._persistSession();
    return { session: this.getSession(), latencyMs: res.latencyMs };
  }

  /** POST /api/auth/logout */
  async logout() {
    try {
      if (this.token) {
        await this._request(ENDPOINTS.AUTH_LOGOUT, { method: "POST", auth: true, timeoutMs: 4000 });
      }
    } catch {
      // siempre limpiamos estado local
    } finally {
      this.token = null;
      this.session = null;
      this._persistSession();
    }
  }

  /**
   * POST /api/control/movimiento — Escritura real validada contra catálogo oficial.
   * Contrato: { id_vehiculo: int, id_comando: int, origen: str (<= 30) }
   */
  async sendMovement({ id_comando, origen = VOICE_LIMITS.ORIGIN_TAG }) {
    const cmdId = Number(id_comando);
    const entry = getCommandById(cmdId, this.catalog) || getCommandById(cmdId, OFFICIAL_CATALOG);
    if (!entry) {
      throw new Error(`Comando #${id_comando} rechazado: no existe en el catálogo oficial.`);
    }

    const safeOrigin = String(origen || VOICE_LIMITS.ORIGIN_TAG).trim().slice(0, 30);
    const payload = {
      id_vehiculo: this.vehicleId,
      id_comando: entry.id_comando,
      origen: safeOrigin,
    };

    return this._request(ENDPOINTS.CONTROL_MOVIMIENTO, {
      method: "POST",
      auth: true,
      body: payload,
    });
  }
}
