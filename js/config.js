/**
 * @file config.js
 * Configuración centralizada y contratos REALES de las 21 APIs AWS EC2 / RDS / WSS
 * y del servicio auxiliar de voz IA (Práctica 5.3 — IA Multimodal para IoT).
 *
 * SEGURIDAD & SOLID (SRP):
 * - CERO claves de Gemini, Groq, AWS, RDS o contraseñas en el frontend.
 * - Solo HTTPS y WSS en producción (HTTP/WS permitido únicamente en localhost / 127.0.0.1).
 * - Conserva intactas las 21 APIs existentes y el catálogo oficial de 13 comandos en RDS.
 */

const RUNTIME_STORAGE_KEY = "voice_ai_lab_5_3_runtime_v1";

/**
 * Contratos reales auditados en vehiculo_iot_api (app/main.py, app/models/schemas.py,
 * app/services/vehiculo_service.py, app/routers/auth.py).
 */
export const DEFAULT_RUNTIME = Object.freeze({
  API_BASE_URL: "https://52.4.170.82:8000",
  WS_BASE_URL: "wss://52.4.170.82:8000",
  AI_BASE_URL: "https://52.4.170.82:8001",
  VEHICLE_ID: 1,
});

export const ENDPOINTS = Object.freeze({
  // Consultas GET (solo lectura) en el backend principal de 21 APIs
  ROOT_HEALTH: "/",
  RDS_HEALTH: "/api/health/db",
  SWAGGER_DOCS: "/docs",
  OPENAPI_JSON: "/openapi.json",
  VEHICULOS: "/api/vehiculos",
  COMANDOS_VEHICULO: (id) => `/api/vehiculos/${encodeURIComponent(id)}/comandos`,
  COMANDOS_QUERY: (id) => `/api/comandos?id_vehiculo=${encodeURIComponent(id)}`,
  ESTADO_VEHICULO: (id) => `/api/vehiculos/${encodeURIComponent(id)}/estado`,
  // Autenticación existente
  AUTH_LOGIN: "/api/auth/login",
  AUTH_LOGOUT: "/api/auth/logout",
  AUTH_ME: "/api/auth/me",
  INVITADO_PRUEBA: "/api/invitado/solicitar-prueba",
  // Escritura real según contrato (EjecutarMovimientoRequest: id_vehiculo, id_comando, origen <= 30)
  CONTROL_MOVIMIENTO: "/api/control/movimiento",
  MOVIMIENTOS_ALIAS: "/api/movimientos",
  // WebSocket real por vehículo y ruta base
  WS_VEHICULO: (id) => `/ws/${encodeURIComponent(id)}`,
  WS_FALLBACK: "/ws",
  // Servicio auxiliar FastAPI independiente (ÚNICO endpoint de acción + salud)
  AI_INTERPRET: "/voice/interpret",
  AI_HEALTH: "/health",
  AI_DOCS: "/docs",
});

/**
 * Catálogo oficial real de 13 comandos verificado en GET /api/vehiculos/1/comandos (Amazon RDS).
 */
export const OFFICIAL_CATALOG = Object.freeze([
  Object.freeze({ id_comando: 1,  codigo: 1,  nombre: "ADELANTE",          etiqueta: "01 · ADELANTE",          icono: "⬆️", categoria: "ORUGAS",    discreto: false, ejemplo: "Avanza hacia adelante dos segundos", decir: "«Avanza» · «Adelante 2 s»" }),
  Object.freeze({ id_comando: 2,  codigo: 2,  nombre: "ATRAS",             etiqueta: "02 · ATRÁS",             icono: "⬇️", categoria: "ORUGAS",    discreto: false, ejemplo: "Retrocede en reversa",               decir: "«Atrás» · «Reversa»" }),
  Object.freeze({ id_comando: 3,  codigo: 3,  nombre: "GIRAR_IZQUIERDA",   etiqueta: "03 · GIRAR IZQUIERDA",   icono: "↖️", categoria: "ORUGAS",    discreto: false, ejemplo: "Gira a la izquierda",                decir: "«Gira a la izquierda»" }),
  Object.freeze({ id_comando: 4,  codigo: 4,  nombre: "GIRAR_DERECHA",     etiqueta: "04 · GIRAR DERECHA",     icono: "↗️", categoria: "ORUGAS",    discreto: false, ejemplo: "Gira a la derecha",                  decir: "«Gira a la derecha»" }),
  Object.freeze({ id_comando: 5,  codigo: 5,  nombre: "MOVER_IZQUIERDA",   etiqueta: "05 · CABINA IZQUIERDA",  icono: "↩️", categoria: "CABINA",    discreto: false, ejemplo: "Mueve la cabina a la izquierda",     decir: "«Cabina a la izquierda»" }),
  Object.freeze({ id_comando: 6,  codigo: 6,  nombre: "MOVER_DERECHA",     etiqueta: "06 · CABINA DERECHA",    icono: "↪️", categoria: "CABINA",    discreto: false, ejemplo: "Mueve la cabina a la derecha",       decir: "«Cabina a la derecha»" }),
  Object.freeze({ id_comando: 7,  codigo: 7,  nombre: "SUBIR_BRAZO",       etiqueta: "07 · SUBIR BRAZO",       icono: "🦾", categoria: "BRAZO",     discreto: false, ejemplo: "Sube el brazo",                      decir: "«Sube el brazo / pala»" }),
  Object.freeze({ id_comando: 8,  codigo: 8,  nombre: "BAJAR_BRAZO",       etiqueta: "08 · BAJAR BRAZO",       icono: "⬇️", categoria: "BRAZO",     discreto: false, ejemplo: "Baja la cuchara",                    decir: "«Baja el brazo / cuchara»" }),
  Object.freeze({ id_comando: 9,  codigo: 9,  nombre: "LUZ_LED",           etiqueta: "09 · LUZ / LED",         icono: "💡", categoria: "AUXILIAR",  discreto: true,  ejemplo: "Enciende la luz LED",                decir: "«Enciende / apaga la luz»" }),
  Object.freeze({ id_comando: 10, codigo: 10, nombre: "ACTIVAR_SONIDO",    etiqueta: "10 · ACTIVAR SONIDO",    icono: "🔊", categoria: "AUXILIAR",  discreto: true,  ejemplo: "Activa el sonido",                   decir: "«Activa el sonido»" }),
  Object.freeze({ id_comando: 11, codigo: 11, nombre: "DESACTIVAR_SONIDO", etiqueta: "11 · DESACTIVAR SONIDO", icono: "🔇", categoria: "AUXILIAR",  discreto: true,  ejemplo: "Silencia el sonido",                 decir: "«Desactiva / silencia sonido»" }),
  Object.freeze({ id_comando: 12, codigo: 12, nombre: "CONTROL_REMOTO",    etiqueta: "12 · CONTROL REMOTO",    icono: "⚡", categoria: "AUXILIAR",  discreto: true,  ejemplo: "Cambia la velocidad",                decir: "«Control remoto / velocidad»" }),
  Object.freeze({ id_comando: 13, codigo: 13, nombre: "DETENER",           etiqueta: "13 · DETENER (STOP)",    icono: "🛑", categoria: "SEGURIDAD", discreto: true,  ejemplo: "Detente ahora",                      decir: "«Detente» · «Alto» · «Stop» · «Para todo»" }),
]);

export const KNOWN_WS_EVENTS = Object.freeze([
  "CONEXION_ESTABLECIDA",
  "MOVIMIENTO_INDIVIDUAL",
  "ESTADO_ACTUALIZADO",
  "DEMO_INICIADA",
  "DEMO_PASO",
  "DEMO_PAUSA",
  "DEMO_FINALIZADA",
  "CLAXON",
  "VOLUMEN_ACTUALIZADO",
  "VELOCIDAD_ACTUALIZADA",
  "PING",
  "ERROR_RBAC",
]);

/**
 * Límites de audio, propuesta IA, seguridad y red.
 * Nota: `origen` en EjecutarMovimientoRequest tiene max_length = 30 en app/models/schemas.py.
 */
export const VOICE_LIMITS = Object.freeze({
  ORIGIN_TAG: "VOZ-IA",
  ORIGIN_STOP_TAG: "PRIORIDAD-DETENER",
  MAX_RECORDING_MS: 8000,
  MIN_RECORDING_MS: 300,
  MAX_AUDIO_BYTES: 2 * 1024 * 1024, // 2 MB
  MIN_AUDIO_BYTES: 256,
  SILENCE_RMS_THRESHOLD: 0.002,
  PROPOSAL_TTL_MS: 20000,
  MIN_COMMAND_DURATION_MS: 500,
  MAX_COMMAND_DURATION_MS: 5000,
  DEFAULT_COMMAND_DURATION_MS: 1500,
  REST_TIMEOUT_MS: 8000,
  AI_TIMEOUT_MS: 22000,
  HEALTH_POLL_INTERVAL_MS: 14000,
  WS_INITIAL_RECONNECT_MS: 1500,
  WS_MAX_RECONNECT_MS: 18000,
  WS_MAX_RECONNECT_ATTEMPTS: 6,
  MAX_CONSOLE_LOGS: 120,
});

export function getCommandByCode(codeName, catalog = OFFICIAL_CATALOG) {
  const clean = String(codeName || "").trim().toUpperCase();
  return catalog.find((item) => String(item.nombre || "").toUpperCase() === clean) || null;
}

export function getCommandById(idComando, catalog = OFFICIAL_CATALOG) {
  const num = Number(idComando);
  if (!Number.isInteger(num)) return null;
  return catalog.find((item) => Number(item.id_comando) === num) || null;
}

export function isValidSecureHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isValidSecureWsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol === "wss:") return true;
    if (u.protocol === "ws:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function loadRuntimeConfig() {
  try {
    const raw = localStorage.getItem(RUNTIME_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_RUNTIME };
    const parsed = JSON.parse(raw);
    const apiBase = isValidSecureHttpUrl(parsed.API_BASE_URL)
      ? parsed.API_BASE_URL.replace(/\/+$/, "")
      : DEFAULT_RUNTIME.API_BASE_URL;
    const wsBase = isValidSecureWsUrl(parsed.WS_BASE_URL)
      ? parsed.WS_BASE_URL.replace(/\/+$/, "")
      : DEFAULT_RUNTIME.WS_BASE_URL;
    const aiBase = isValidSecureHttpUrl(parsed.AI_BASE_URL)
      ? parsed.AI_BASE_URL.replace(/\/+$/, "")
      : DEFAULT_RUNTIME.AI_BASE_URL;
    const vehicleId =
      Number.isInteger(Number(parsed.VEHICLE_ID)) && Number(parsed.VEHICLE_ID) > 0
        ? Number(parsed.VEHICLE_ID)
        : DEFAULT_RUNTIME.VEHICLE_ID;

    return {
      API_BASE_URL: apiBase,
      WS_BASE_URL: wsBase,
      AI_BASE_URL: aiBase,
      VEHICLE_ID: vehicleId,
    };
  } catch {
    return { ...DEFAULT_RUNTIME };
  }
}

export function saveRuntimeConfig({ API_BASE_URL, WS_BASE_URL, AI_BASE_URL, VEHICLE_ID }) {
  const cleanApi = String(API_BASE_URL || "").trim().replace(/\/+$/, "");
  const cleanWs = String(WS_BASE_URL || "").trim().replace(/\/+$/, "");
  const cleanAi = String(AI_BASE_URL || "").trim().replace(/\/+$/, "");
  const vehicleId = Number(VEHICLE_ID);

  if (!isValidSecureHttpUrl(cleanApi)) {
    throw new Error("La URL de API principal debe usar HTTPS (o HTTP solo en localhost).");
  }
  if (!isValidSecureWsUrl(cleanWs)) {
    throw new Error("La URL WebSocket debe usar WSS (o WS solo en localhost).");
  }
  if (!isValidSecureHttpUrl(cleanAi)) {
    throw new Error("La URL del servicio auxiliar IA debe usar HTTPS (o HTTP solo en localhost).");
  }
  if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
    throw new Error("El ID del vehículo debe ser un entero positivo.");
  }

  const next = {
    API_BASE_URL: cleanApi,
    WS_BASE_URL: cleanWs,
    AI_BASE_URL: cleanAi,
    VEHICLE_ID: vehicleId,
  };
  localStorage.setItem(RUNTIME_STORAGE_KEY, JSON.stringify(next));
  return next;
}
