/**
 * @file command-controller.test.js
 * Pruebas unitarias de la máquina de estados segura (VoiceCommandController):
 * - Inicia DESARMADO y en modo LOCAL.
 * - Propuesta NO se ejecuta sin confirmación explícita.
 * - Vigencia de propuesta (expiración bloquea confirmación).
 * - STOP directo 100 % independiente de IA.
 * - Desarme ante fallo HTTP o caída WSS y CERO reenvío tras reconectar.
 */

import { VoiceCommandController } from "../js/command-controller.js";
import { interpretPhraseLocally } from "../js/ai-client.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function runCommandControllerTests() {
  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      results.push({ name, pass: true });
    } catch (err) {
      results.push({ name, pass: false, error: err.message });
    }
  };

  await test("Inicia DESARMADO en modo LOCAL y bloquea confirmación mientras esté desarmado", async () => {
    let dispatched = 0;
    const ctrl = new VoiceCommandController({
      onDispatchReal: async () => {
        dispatched += 1;
        return { status: 200 };
      },
    });
    const st = ctrl.getState();
    assert(st.mode === "LOCAL", "Debe iniciar en modo LOCAL");
    assert(st.armed === false, "Debe iniciar DESARMADO");

    ctrl.propose(interpretPhraseLocally("Avanza dos segundos"));
    assert(ctrl.getState().activeCommand === "DETENER", "Proponer NUNCA debe ejecutar automáticamente");

    let blocked = false;
    try {
      await ctrl.confirmProposal();
    } catch {
      blocked = true;
    }
    assert(blocked && dispatched === 0, "Debió bloquear confirmación mientras está desarmado");
  });

  await test("Bloquea Control Real si faltan sesión, API o WSS", () => {
    const ctrl = new VoiceCommandController();
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: false, hasSession: true });
    let blocked = false;
    try {
      ctrl.setMode("REAL");
    } catch {
      blocked = true;
    }
    assert(blocked, "No debe permitir modo REAL con WSS caído");
  });

  await test("Propuesta expirada por TTL no puede confirmarse", async () => {
    let fakeNow = 10000;
    const ctrl = new VoiceCommandController({
      proposalTtlMs: 5000,
      nowFn: () => fakeNow,
      setTimerFn: () => 1,
      clearTimerFn: () => {},
    });
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Sube el brazo"));
    fakeNow += 6000; // expiró

    let rejected = false;
    try {
      await ctrl.confirmProposal();
    } catch {
      rejected = true;
    }
    assert(rejected, "Debió rechazar propuesta vencida");
  });

  await test("Confirmación explícita en modo REAL envía POST /api/control/movimiento con origen VOZ-IA", async () => {
    const calls = [];
    const ctrl = new VoiceCommandController({
      setTimerFn: () => 1,
      clearTimerFn: () => {},
      onDispatchReal: async (req) => {
        calls.push(req);
        return { status: 200, latencyMs: 42 };
      },
    });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setMode("REAL");
    ctrl.setArmed(true);

    ctrl.propose(interpretPhraseLocally("Gira a la izquierda dos segundos"));
    assert(calls.length === 0, "No debe enviar HTTP antes de confirmar");

    const res = await ctrl.confirmProposal();
    assert(res.accepted === true && calls.length === 1, "Debe enviar exactamente 1 comando al confirmar");
    assert(calls[0].id_comando === 3 && calls[0].origen === "VOZ-IA", "Contrato REST incorrecto");
  });

  await test("STOP directo funciona SIN IA y cancela propuesta pendiente", async () => {
    const calls = [];
    const ctrl = new VoiceCommandController({
      setTimerFn: () => 1,
      clearTimerFn: () => {},
      onDispatchReal: async (req) => {
        calls.push(req);
        return { status: 200, latencyMs: 18 };
      },
    });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setMode("REAL");
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Avanza dos segundos"));

    await ctrl.triggerEmergencyStop("Prueba STOP directo");
    assert(ctrl.getState().pendingProposal === null, "STOP debe limpiar propuesta pendiente");
    assert(calls.length === 1 && calls[0].id_comando === 13 && calls[0].origen === "PRIORIDAD-DETENER", "STOP debe enviar id_comando=13");
  });

  await test("Desarma al perder WSS y NO reenvía comandos al reconectar", async () => {
    const calls = [];
    const ctrl = new VoiceCommandController({
      setTimerFn: () => 1,
      clearTimerFn: () => {},
      onDispatchReal: async (req) => {
        calls.push(req);
        return { status: 200, latencyMs: 25 };
      },
    });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setMode("REAL");
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Avanza dos segundos"));

    // Se cae WSS
    ctrl.updateConnectivity({ wsOnline: false });
    assert(ctrl.getState().armed === false, "Debe desarmar inmediatamente al caer WSS");
    assert(ctrl.getState().pendingProposal === null, "Debe descartar propuesta al desarmar");
    const callsAfterDrop = calls.length;

    // Reconecta WSS: CERO reenvíos automáticos
    ctrl.updateConnectivity({ wsOnline: true });
    assert(ctrl.getState().armed === false, "Debe permanecer desarmado al reconectar");
    assert(calls.length === callsAfterDrop, "NUNCA debe reenviar comandos tras reconectar");
  });

  await test("Ante error HTTP desarma inmediatamente y no reintenta el comando fallido", async () => {
    let attempts = 0;
    const ctrl = new VoiceCommandController({
      setTimerFn: () => 1,
      clearTimerFn: () => {},
      onDispatchReal: async (req) => {
        attempts += 1;
        if (req.id_comando !== 13) {
          const err = new Error("500 Error simulado");
          err.status = 500;
          throw err;
        }
        return { status: 200, latencyMs: 12 };
      },
    });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setMode("REAL");
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Baja el brazo"));

    let failed = false;
    try {
      await ctrl.confirmProposal();
    } catch {
      failed = true;
    }
    assert(failed, "Debe propagar error HTTP sin ocultarlo");
    assert(ctrl.getState().armed === false, "Debe quedar DESARMADO tras fallo HTTP");
    assert(attempts >= 1 && ctrl.getState().activeCommand === "DETENER", "Debe retornar a estado seguro DETENER");
  });

  await test("Punto 6.2 y 6.3: error IA desarma en estado ERROR y cambiar de modo cancela propuesta pendiente", () => {
    const ctrl = new VoiceCommandController({ setTimerFn: () => 1, clearTimerFn: () => {} });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Avanza un poco"));
    assert(ctrl.getState().workflowState === "PROPUESTA", "Debe pasar a estado PROPUESTA");

    // Cambiar de modo cancela propuesta pendiente
    ctrl.setMode("REAL");
    assert(ctrl.getState().pendingProposal === null, "Cambiar de modo debe cancelar propuesta pendiente");
    assert(ctrl.getState().armed === false && ctrl.getState().workflowState === "DESARMADO", "Debe quedar DESARMADO");

    // Error IA / 429 invalida propuesta, desarma y pasa a ERROR
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Baja la cuchara"));
    ctrl.handleAiError("HTTP 429 Cuota agotada");
    assert(ctrl.getState().armed === false, "Error IA debe desarmar");
    assert(ctrl.getState().pendingProposal === null, "Error IA debe invalidar propuesta");
    assert(ctrl.getState().workflowState === "ERROR", "Debe pasar a estado ERROR");
  });

  await test("Punto 7.5: tras STOP ignora respuestas HTTP tardías en vuelo", async () => {
    let resolveSlowFetch = null;
    const ctrl = new VoiceCommandController({
      setTimerFn: () => 1,
      clearTimerFn: () => {},
      onDispatchReal: (req) => {
        if (req.id_comando === 13) return Promise.resolve({ status: 200, latencyMs: 10 });
        return new Promise((resolve) => {
          resolveSlowFetch = () => resolve({ status: 200, latencyMs: 900 });
        });
      },
    });
    ctrl.updateConnectivity({ apiOnline: true, wsOnline: true, hasSession: true });
    ctrl.setMode("REAL");
    ctrl.setArmed(true);
    ctrl.propose(interpretPhraseLocally("Avanza dos segundos"));

    const confirmPromise = ctrl.confirmProposal();
    await ctrl.triggerEmergencyStop("STOP mientras petición sigue en vuelo");
    resolveSlowFetch();
    const res = await confirmPromise;

    assert(res.ignoredAfterStop === true, "Debió marcar respuesta tardía como ignorada tras STOP");
    assert(ctrl.getState().activeCommand === "DETENER", "Respuesta tardía NO debe sobreescribir DETENER");
  });

  return results;
}
