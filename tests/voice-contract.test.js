/**
 * @file voice-contract.test.js
 * Pruebas unitarias del contrato JSON estricto, catálogo oficial 01–13 y guardrails
 * (sinónimos, silencio/ruido, negaciones, órdenes ambiguas, instrucciones múltiples y códigos desconocidos).
 */

import { OFFICIAL_CATALOG } from "../js/config.js";
import { VoiceAIClient, interpretPhraseLocally, validateProposalContract } from "../js/ai-client.js";
import { IoTApiClient } from "../js/api-client.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function runVoiceContractTests() {
  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      results.push({ name, pass: true });
    } catch (err) {
      results.push({ name, pass: false, error: err.message });
    }
  };

  await test("Contrato JSON acepta los 13 comandos reales del catálogo RDS (01–13)", () => {
    for (const cmd of OFFICIAL_CATALOG) {
      const dur = cmd.nombre === "DETENER" ? 0 : 1500;
      const out = validateProposalContract({
        valido: true,
        transcripcion: cmd.ejemplo,
        codigo: cmd.nombre,
        duracion_ms: dur,
        ejecutado: false,
      });
      assert(out.valido === true, `Falló ${cmd.nombre}`);
      assert(out.id_comando === cmd.id_comando, `ID incorrecto para ${cmd.nombre}`);
      assert(out.ejecutado === false, "La IA nunca puede marcar ejecutado=true");
    }
  });

  await test("Rechaza claves extra inyectadas (ruta/url/sql) y ejecutado=true", () => {
    let blockedExtra = false;
    try {
      validateProposalContract({
        valido: true,
        transcripcion: "avanza",
        codigo: "ADELANTE",
        duracion_ms: 1500,
        ruta: "/api/control/movimiento",
      });
    } catch {
      blockedExtra = true;
    }
    assert(blockedExtra, "Debió rechazar clave extra 'ruta'");

    let blockedExec = false;
    try {
      validateProposalContract({
        valido: true,
        transcripcion: "avanza",
        codigo: "ADELANTE",
        duracion_ms: 1500,
        ejecutado: true,
      });
    } catch {
      blockedExec = true;
    }
    assert(blockedExec, "Debió rechazar ejecutado=true");
  });

  await test("Rechaza códigos fuera de catálogo y duraciones fuera de rango (500..5000 ms)", () => {
    let blockedCode = false;
    try {
      validateProposalContract({
        valido: true,
        transcripcion: "salta",
        codigo: "SALTAR",
        duracion_ms: 1500,
      });
    } catch {
      blockedCode = true;
    }
    assert(blockedCode, "Debió rechazar código desconocido SALTAR");

    let blockedDur = false;
    try {
      validateProposalContract({
        valido: true,
        transcripcion: "avanza mucho",
        codigo: "ADELANTE",
        duracion_ms: 12000,
      });
    } catch {
      blockedDur = true;
    }
    assert(blockedDur, "Debió rechazar duración > 5000 ms");
  });

  await test("Sinónimos naturales mapean correctamente al catálogo oficial", () => {
    const cases = [
      ["Avanza hacia adelante dos segundos", "ADELANTE", 1, 2000],
      ["Avanza un poco", "ADELANTE", 1, 1500],
      ["Ve para atrás", "ATRAS", 2, 1500],
      ["Retrocede en reversa", "ATRAS", 2, 1500],
      ["Dobla a la izquierda", "GIRAR_IZQUIERDA", 3, 1500],
      ["Gira para la izquierda", "GIRAR_IZQUIERDA", 3, 1500],
      ["Gira a la derecha tres segundos", "GIRAR_DERECHA", 4, 3000],
      ["Mueve la cabina a la izquierda", "MOVER_IZQUIERDA", 5, 1500],
      ["Mueve la cabina a la derecha", "MOVER_DERECHA", 6, 1500],
      ["Levanta la pala", "SUBIR_BRAZO", 7, 1500],
      ["Baja el brazo", "BAJAR_BRAZO", 8, 1500],
      ["Baja la cuchara", "BAJAR_BRAZO", 8, 1500],
      ["Prende la luz LED", "LUZ_LED", 9, 1500],
      ["Activa el sonido", "ACTIVAR_SONIDO", 10, 1500],
      ["Silencia la bocina", "DESACTIVAR_SONIDO", 11, 1500],
      ["Cambia velocidad en control remoto", "CONTROL_REMOTO", 12, 1500],
      ["Alto detente", "DETENER", 13, 0],
      ["Detén todos los movimientos", "DETENER", 13, 0],
    ];
    for (const [phrase, expectedCode, expectedId, expectedMs] of cases) {
      const res = interpretPhraseLocally(phrase);
      assert(res.valido === true, `Debió aceptar: ${phrase}`);
      assert(res.codigo === expectedCode, `Esperaba ${expectedCode}, obtuvo ${res.codigo} para '${phrase}'`);
      assert(res.id_comando === expectedId, `ID erróneo para '${phrase}'`);
      assert(res.duracion_ms === expectedMs, `Duración errónea (${res.duracion_ms}) para '${phrase}'`);
    }
  });

  await test("Rechaza negaciones explícitas ('no avances', 'nunca gires', 'no te detengas')", () => {
    for (const phrase of ["No avances", "Nunca gires a la izquierda", "No te detengas", "Sin prender la luz"]) {
      const res = interpretPhraseLocally(phrase);
      assert(res.valido === false && res.codigo === null, `Debió rechazar negación: ${phrase}`);
    }
  });

  await test("Rechaza instrucciones múltiples, ambigüedad y silencio/ruido", () => {
    const invalidPhrases = [
      "Avanza y gira a la derecha",
      "Sube el brazo y luego baja el brazo",
      "Adelante o atrás",
      "Haz algo bonito",
      "Gira",
      "Brazo",
      "Sonido",
      "",
      "...",
      "eh",
    ];
    for (const phrase of invalidPhrases) {
      const res = interpretPhraseLocally(phrase);
      assert(res.valido === false && res.codigo === null, `Debió rechazar: '${phrase}'`);
    }
  });

  await test("Acota duraciones excesivas habladas al límite seguro de 5000 ms", () => {
    const res = interpretPhraseLocally("Avanza 10 segundos");
    assert(res.valido === true, "Debió aceptar ADELANTE");
    assert(res.duracion_ms === 5000, `Debió acotar a 5000 ms, obtuvo ${res.duracion_ms}`);
  });

  await test("IoTApiClient y VoiceAIClient invocan native window.fetch sin Illegal invocation", async () => {
    const origin = window.location.origin;
    const api = new IoTApiClient({ apiBaseUrl: origin, timeoutMs: 2500 });
    const ai = new VoiceAIClient({ aiBaseUrl: origin, timeoutMs: 2500 });
    const [rApi, rAi] = await Promise.all([api.checkApiHealth(), ai.checkHealth()]);
    assert(rApi && typeof rApi.online === "boolean", "checkApiHealth no debe lanzar Illegal invocation");
    assert(rAi && typeof rAi.online === "boolean", "checkHealth no debe lanzar Illegal invocation");
    assert(rApi.status !== 0 || !String(rApi.detail || "").includes("Illegal"), "Error de invocación en IoTApiClient");
  });

  return results;
}
