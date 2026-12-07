/**
 * @file ai-client.js
 * Cliente Fetch async/await para el servicio auxiliar FastAPI (`POST /voice/interpret`),
 * validador estricto de contrato JSON en cliente (defensa en profundidad)
 * y simulador determinista OFFLINE para practicar frases en modo local sin gastar cuota.
 *
 * REGLAS:
 * - Nunca almacena ni envía claves API de Gemini/Groq desde el navegador.
 * - Nunca oculta errores ni simula éxito cuando el servicio auxiliar falla o devuelve 429.
 * - La IA SOLO PROPONE (`ejecutado: false`); nunca ejecuta movimientos.
 */

import {
  ENDPOINTS,
  OFFICIAL_CATALOG,
  VOICE_LIMITS,
  getCommandByCode,
  isValidSecureHttpUrl,
} from "./config.js";

const ALLOWED_PROPOSAL_ROOT_KEYS = new Set([
  "valido",
  "transcripcion",
  "codigo",
  "duracion_ms",
  "id_comando",
  "motivo",
  "proveedor",
  "modelo",
  "latencia_ms",
  "propuesta_id",
  "ejecutado",
]);

const FILLER_PHRASES = new Set([
  "", "eh", "em", "emm", "mm", "mmm", "ah", "hola", "buenos dias", "buenas tardes",
  "buenas noches", "gracias", "ok", "okay", "si", "listo", "prueba", "probando",
  "silencio", "ruido",
]);

const NEGATION_REGEXES = [
  /\bno\s+(?:te\s+|me\s+|lo\s+|la\s+)?(?:avances?|avanzar|retrocedas?|retroceder|vayas?|ir|gires?|girar|muevas?|mover|subas?|subir|levantes?|levantar|bajes?|bajar|enciendas?|encender|prendas?|prender|apagues?|apagar|actives?|activar|desactives?|desactivar|silencies?|pares?|parar|detengas?|detener|frenes?|frenar|hagas?|ejecutes?|cambies?|desplaces?)\b/,
  /\b(?:nunca|jamas|tampoco|evita|evitar|prohibido)\b/,
  /\bsin\s+(?:avanzar|retroceder|girar|mover|subir|bajar|encender|prender|apagar|activar|desactivar|detener|parar|sonar)\b/,
  /\bno\s+(?:adelante|atras|izquierda|derecha|luz|sonido|brazo|stop|alto)\b/,
  /\bdeja\s+de\s+(?:avanzar|retroceder|girar|mover|subir|bajar|sonar)\b/,
];

const AMBIGUOUS_REGEXES = [
  /\b(?:haz\s+algo|algo\s+bonito|lo\s+que\s+quieras|como\s+tu\s+quieras|por\s+ahi|para\s+alla|hacia\s+alla|cualquier\s+cosa)\b/,
  /\b(?:que\s+hora|como\s+estas|quien\s+eres|que\s+puedes\s+hacer|cuenta\s+un\s+chiste)\b/,
];

const MULTI_REGEXES = [
  /\b(?:y\s+luego|y\s+despues|y\s+tambien|y\s+entonces|despues\s+de|luego\s+|despues\s+|primero\s+.+\s+luego|primero\s+.+\s+despues)\b/,
  /\b(?:izquierda\s+o\s+derecha|derecha\s+o\s+izquierda|adelante\s+o\s+atras|atras\s+o\s+adelante|sube\s+o\s+baja|subir\s+o\s+bajar)\b/,
];

const INTENT_RULES = [
  ["ADELANTE", /\b(?:adelante|avanza|avanzar|frente|hacia\s+adelante|para\s+adelante|pa\s*delante)\b/],
  ["ATRAS", /\b(?:atras|retrocede|retroceder|reversa|hacia\s+atras|para\s+atras|pa\s*tras)\b/],
  ["GIRAR_IZQUIERDA", /\b(?:gira|girar|dobla|doblar|vuelta|voltea|voltear)\b.*\bizquierda\b|\bizquierda\b.*\b(?:gira|girar|dobla|vuelta)\b|^(?:a\s+la\s+|hacia\s+la\s+|para\s+la\s+)?izquierda(?:\s+por\s+favor)?$/],
  ["GIRAR_DERECHA", /\b(?:gira|girar|dobla|doblar|vuelta|voltea|voltear)\b.*\bderecha\b|\bderecha\b.*\b(?:gira|girar|dobla|vuelta)\b|^(?:a\s+la\s+|hacia\s+la\s+|para\s+la\s+)?derecha(?:\s+por\s+favor)?$/],
  ["MOVER_IZQUIERDA", /\b(?:mueve|mover|cabina|torreta|desplaza|desplazar)\b.*\bizquierda\b|\bizquierda\b.*\b(?:cabina|torreta)\b/],
  ["MOVER_DERECHA", /\b(?:mueve|mover|cabina|torreta|desplaza|desplazar)\b.*\bderecha\b|\bderecha\b.*\b(?:cabina|torreta)\b/],
  ["SUBIR_BRAZO", /\b(?:sube|subir|levanta|levantar|eleva|elevar|arriba)\b.*\b(?:brazo|pala|cuchara|palanca|grua)\b|\b(?:brazo|pala|cuchara|palanca)\b.*\b(?:arriba|sube|subir)\b/],
  ["BAJAR_BRAZO", /\b(?:baja|bajar|desciende|descender|abajo)\b.*\b(?:brazo|pala|cuchara|palanca|grua)\b|\b(?:brazo|pala|cuchara|palanca)\b.*\b(?:abajo|baja|bajar)\b/],
  ["LUZ_LED", /\b(?:luz|luces|led|faro|faros|iluminacion)\b/],
  ["ACTIVAR_SONIDO", /\b(?:activa|activar|enciende|encender|prende|prender|pon|poner)\b.*\b(?:sonido|audio|bocina|claxon|musica)\b|\bsonido\s+(?:on|encendido|activado)\b/],
  ["DESACTIVAR_SONIDO", /\b(?:desactiva|desactivar|apaga|apagar|quita|quitar|calla|silencia|silenciar|mutea|mutear)\b.*\b(?:sonido|audio|bocina|claxon|musica)?\b|\bsonido\s+(?:off|apagado|desactivado)\b/],
  ["CONTROL_REMOTO", /\b(?:control\s+remoto|velocidad|modo\s+remoto|cambia\w*\s+velocidad)\b/],
  ["DETENER", /\b(?:detente|detener|deten|parada\s+general|parar|pare|alto|stop|frena|frenar|quieto)\b|\bpara(?!\s+(?:adelante|atras|arriba|abajo|la\b|el\b|alla|aca|frente|izquierda|derecha))\b/],
];

const WORD_NUMBERS = {
  medio: 0.5,
  un: 1,
  uno: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  diez: 10,
};

export function normalizeSpanishText(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Valida estrictamente la propuesta JSON recibida del servicio auxiliar IA.
 * Rechaza objetos con claves no autorizadas, tipos incorrectos, códigos fuera de catálogo
 * o duraciones fuera del rango simulado acotado (500..5000 ms; 0 para DETENER).
 */
export function validateProposalContract(raw, catalog = OFFICIAL_CATALOG) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Contrato IA inválido: la respuesta no es un objeto JSON.");
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PROPOSAL_ROOT_KEYS.has(key)) {
      throw new Error(`Contrato IA inválido: clave no permitida '${key}'.`);
    }
  }

  if (typeof raw.valido !== "boolean") {
    throw new Error("Contrato IA inválido: 'valido' debe ser booleano.");
  }

  if (typeof raw.transcripcion !== "string") {
    throw new Error("Contrato IA inválido: 'transcripcion' debe ser texto.");
  }

  if (raw.ejecutado === true) {
    throw new Error("Violación de seguridad: la IA nunca puede marcar ejecutado=true.");
  }

  const transcripcion = raw.transcripcion.trim().slice(0, 320);

  if (!raw.valido) {
    return {
      valido: false,
      transcripcion,
      codigo: null,
      duracion_ms: null,
      id_comando: null,
      motivo: String(raw.motivo || "Propuesta rechazada por reglas de seguridad IA."),
      proveedor: String(raw.proveedor || "desconocido"),
      modelo: String(raw.modelo || "n/d"),
      latencia_ms: Number.isFinite(Number(raw.latencia_ms)) ? Math.max(0, Math.round(Number(raw.latencia_ms))) : 0,
      propuesta_id: String(raw.propuesta_id || `vp_${Date.now()}`),
      ejecutado: false,
      strictJson: {
        valido: false,
        transcripcion,
        codigo: null,
        duracion_ms: null,
      },
    };
  }

  if (typeof raw.codigo !== "string" || !raw.codigo.trim()) {
    throw new Error("Contrato IA inválido: falta 'codigo' cuando valido=true.");
  }

  const normalizedCode = raw.codigo.trim().toUpperCase();
  const catalogEntry = getCommandByCode(normalizedCode, catalog);
  if (!catalogEntry) {
    throw new Error(`Código fuera del catálogo oficial RDS: '${normalizedCode}'.`);
  }

  const dur = Number(raw.duracion_ms);
  if (!Number.isInteger(dur)) {
    throw new Error("Contrato IA inválido: 'duracion_ms' debe ser un número entero.");
  }

  if (catalogEntry.nombre === "DETENER") {
    if (dur < 0 || dur > VOICE_LIMITS.MAX_COMMAND_DURATION_MS) {
      throw new Error("Duración inválida para DETENER.");
    }
  } else if (dur < VOICE_LIMITS.MIN_COMMAND_DURATION_MS || dur > VOICE_LIMITS.MAX_COMMAND_DURATION_MS) {
    throw new Error(
      `Duración fuera de rango permitido (${VOICE_LIMITS.MIN_COMMAND_DURATION_MS}..${VOICE_LIMITS.MAX_COMMAND_DURATION_MS} ms).`
    );
  }

  const safeDur = catalogEntry.nombre === "DETENER" ? 0 : dur;

  return {
    valido: true,
    transcripcion,
    codigo: catalogEntry.nombre,
    duracion_ms: safeDur,
    id_comando: catalogEntry.id_comando,
    etiqueta: catalogEntry.etiqueta,
    discreto: Boolean(catalogEntry.discreto),
    motivo: String(raw.motivo || `Propuesta válida (${catalogEntry.etiqueta}), pendiente de confirmación.`),
    proveedor: String(raw.proveedor || "desconocido"),
    modelo: String(raw.modelo || "n/d"),
    latencia_ms: Number.isFinite(Number(raw.latencia_ms)) ? Math.max(0, Math.round(Number(raw.latencia_ms))) : 0,
    propuesta_id: String(raw.propuesta_id || `vp_${Date.now()}`),
    ejecutado: false,
    strictJson: {
      valido: true,
      transcripcion,
      codigo: catalogEntry.nombre,
      duracion_ms: safeDur,
    },
  };
}

/**
 * Simulador determinista OFFLINE de frases para pruebas en MODO LOCAL sin servidor auxiliar.
 * Aplica las mismas reglas estrictas de rechazo (silencio, negación, ambigüedad, múltiples órdenes).
 */
export function interpretPhraseLocally(phrase, catalog = OFFICIAL_CATALOG) {
  const started = performance.now();
  const transcripcion = String(phrase || "").trim();
  const norm = normalizeSpanishText(transcripcion);

  const reject = (motivo) =>
    validateProposalContract(
      {
        valido: false,
        transcripcion,
        codigo: null,
        duracion_ms: null,
        id_comando: null,
        motivo,
        proveedor: "simulador-local",
        modelo: "reglas-locales-sin-red",
        latencia_ms: Math.max(1, Math.round(performance.now() - started)),
        propuesta_id: `loc_${Date.now().toString(36)}`,
        ejecutado: false,
      },
      catalog
    );

  const alnumOnly = norm.replace(/[^a-z0-9]/g, "");
  if (!norm || alnumOnly.length < 2 || FILLER_PHRASES.has(norm)) {
    return reject("Rechazado (local): silencio, ruido o texto sin comando.");
  }

  for (const re of NEGATION_REGEXES) {
    if (re.test(norm)) {
      return reject("Rechazado (local): negación explícita detectada.");
    }
  }

  for (const re of MULTI_REGEXES) {
    if (re.test(norm)) {
      return reject("Rechazado (local): instrucción múltiple o disyuntiva no permitida.");
    }
  }

  for (const re of AMBIGUOUS_REGEXES) {
    if (re.test(norm)) {
      return reject("Rechazado (local): frase ambigua o fuera del catálogo IoT.");
    }
  }

  if (/\b(?:gira|girar|dobla|doblar|vuelta)\b/.test(norm) && !/\b(?:izquierda|derecha)\b/.test(norm)) {
    return reject("Rechazado (local): orden ambigua, indica izquierda o derecha.");
  }
  if (/\b(?:mueve|mover|muevete|cabina|torreta)\b/.test(norm) && !/\b(?:izquierda|derecha|adelante|atras|brazo|pala|cuchara)\b/.test(norm)) {
    return reject("Rechazado (local): orden ambigua, especifica hacia dónde mover.");
  }
  if (/\b(?:brazo|pala|cuchara|palanca)\b/.test(norm) && !/\b(?:sube|subir|levanta|levantar|eleva|arriba|baja|bajar|desciende|abajo)\b/.test(norm)) {
    return reject("Rechazado (local): orden ambigua, indica subir o bajar el brazo.");
  }
  if (/\b(?:sonido|audio|bocina)\b/.test(norm) && !/\b(?:activa|activar|enciende|prende|on|desactiva|desactivar|apaga|quita|silencia|off)\b/.test(norm)) {
    return reject("Rechazado (local): orden ambigua, indica activar o desactivar el sonido.");
  }

  const matched = [];
  for (const [code, regex] of INTENT_RULES) {
    if (regex.test(norm)) {
      if (code === "DESACTIVAR_SONIDO" && norm.includes("luz") && !/\b(?:sonido|audio|bocina|claxon|silencia|mutea)\b/.test(norm)) {
        continue;
      }
      if ((code === "SUBIR_BRAZO" || code === "BAJAR_BRAZO") && norm.includes("velocidad") && !norm.includes("brazo")) {
        continue;
      }
      matched.push(code);
    }
  }

  if (matched.length === 0) {
    return reject("Rechazado (local): ningún comando del catálogo oficial (01–13) reconocido.");
  }
  if (matched.length > 1) {
    return reject(`Rechazado (local): múltiples órdenes detectadas (${matched.join(", ")}).`);
  }

  const code = matched[0];
  const entry = getCommandByCode(code, catalog);
  if (!entry) {
    return reject(`Rechazado (local): código ${code} ausente del catálogo.`);
  }

  // Extraer duración hablada si existe
  let durationMs = code === "DETENER" ? 0 : VOICE_LIMITS.DEFAULT_COMMAND_DURATION_MS;
  if (code !== "DETENER") {
    const mMs = norm.match(/\b(\d+)\s*(?:milisegundos?|ms)\b/);
    const mSec = norm.match(/\b(\d+(?:[.,]\d+)?)\s*(?:segundos?|segs?|s)\b/);
    const mWord = norm.match(/\b(medio|un|uno|una|dos|tres|cuatro|cinco|seis|diez)\s+segundos?\b/);
    if (mMs) durationMs = Number(mMs[1]);
    else if (mSec) durationMs = Math.round(Number(mSec[1].replace(",", ".")) * 1000);
    else if (mWord) durationMs = Math.round(WORD_NUMBERS[mWord[1]] * 1000);

    durationMs = Math.max(
      VOICE_LIMITS.MIN_COMMAND_DURATION_MS,
      Math.min(VOICE_LIMITS.MAX_COMMAND_DURATION_MS, durationMs)
    );
  }

  return validateProposalContract(
    {
      valido: true,
      transcripcion,
      codigo: entry.nombre,
      duracion_ms: durationMs,
      id_comando: entry.id_comando,
      motivo: `Propuesta válida (simulación local offline) · ${entry.etiqueta}. Confirma para probar.`,
      proveedor: "simulador-local",
      modelo: "reglas-locales-sin-red",
      latencia_ms: Math.max(1, Math.round(performance.now() - started)),
      propuesta_id: `loc_${Date.now().toString(36)}`,
      ejecutado: false,
    },
    catalog
  );
}

export class VoiceAIClient {
  constructor({ aiBaseUrl, timeoutMs = VOICE_LIMITS.AI_TIMEOUT_MS, fetchImpl = null } = {}) {
    this.aiBaseUrl = String(aiBaseUrl || "").replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    // Evita TypeError: Illegal invocation en navegadores al invocar window.fetch como método de instancia
    this._fetch = typeof fetchImpl === "function"
      ? (...args) => fetchImpl(...args)
      : (...args) => globalThis.fetch(...args);
  }

  setBaseUrl(url) {
    const clean = String(url || "").trim().replace(/\/+$/, "");
    if (!isValidSecureHttpUrl(clean)) {
      throw new Error("URL de servicio IA insegura. Usa HTTPS (o HTTP solo en localhost).");
    }
    this.aiBaseUrl = clean;
  }

  async checkHealth() {
    if (!isValidSecureHttpUrl(this.aiBaseUrl)) {
      return { online: false, detail: "URL de servicio IA inválida", providers: {} };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const t0 = performance.now();
    try {
      const fetchFn = this._fetch;
      const resp = await fetchFn(`${this.aiBaseUrl}${ENDPOINTS.AI_HEALTH}`, {
        method: "GET",
        mode: "cors",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const latencyMs = Math.round(performance.now() - t0);
      if (!resp.ok) {
        return { online: false, status: resp.status, latencyMs, detail: `HTTP ${resp.status}`, providers: {} };
      }
      const data = await resp.json();
      return {
        online: data?.status === "online",
        status: resp.status,
        latencyMs,
        providers: data?.proveedores || {},
        detail: "Servicio auxiliar IA disponible",
      };
    } catch (err) {
      return {
        online: false,
        status: 0,
        latencyMs: Math.round(performance.now() - t0),
        detail: err?.name === "AbortError" ? "Timeout consultando /health" : "Servicio auxiliar IA no accesible",
        providers: {},
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Envía FormData al único endpoint auxiliar POST /voice/interpret con Bearer token.
   */
  async interpretAudio({ audioBlob, filename = "comando.webm", durationMs, provider = "gemini", authToken, catalog = OFFICIAL_CATALOG }) {
    if (!isValidSecureHttpUrl(this.aiBaseUrl)) {
      throw new Error("La URL del servicio auxiliar IA debe usar HTTPS (o localhost).");
    }
    if (!audioBlob || audioBlob.size === 0) {
      throw new Error("Audio vacío: no se enviará al servicio IA.");
    }
    if (audioBlob.size > VOICE_LIMITS.MAX_AUDIO_BYTES) {
      throw new Error("El audio excede el límite máximo de 2 MB.");
    }
    if (!authToken || !String(authToken).trim()) {
      throw new Error("Inicia sesión (o ingresa token Bearer válido) antes de consultar POST /voice/interpret.");
    }

    const formData = new FormData();
    formData.append("audio", audioBlob, filename);
    formData.append("provider", provider);
    if (Number.isFinite(Number(durationMs))) {
      formData.append("duration_ms", String(Math.round(Number(durationMs))));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const t0 = performance.now();

    let resp;
    try {
      const fetchFn = this._fetch;
      resp = await fetchFn(`${this.aiBaseUrl}${ENDPOINTS.AI_INTERPRET}`, {
        method: "POST",
        mode: "cors",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${String(authToken).trim()}`,
        },
        body: formData,
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new Error(`Tiempo de espera agotado (${Math.round(this.timeoutMs / 1000)} s) esperando respuesta IA.`);
      }
      throw new Error(
        `No se pudo contactar al servicio auxiliar IA (${this.aiBaseUrl}). Verifica que esté activo en HTTPS y CORS autorizado.`
      );
    } finally {
      clearTimeout(timer);
    }

    const roundtripMs = Math.max(1, Math.round(performance.now() - t0));
    let payload = null;
    try {
      payload = await resp.json();
    } catch {
      payload = null;
    }

    if (!resp.ok) {
      const detail = payload?.detail || `Error HTTP ${resp.status}`;
      const error = new Error(detail);
      error.status = resp.status;
      error.retryAfter = resp.headers.get("retry-after") || null;
      error.latencyMs = roundtripMs;
      throw error;
    }

    const validated = validateProposalContract(payload, catalog);
    return {
      ...validated,
      roundtrip_ms: roundtripMs,
    };
  }
}
