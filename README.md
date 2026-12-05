# Práctica 5.3 — IA Multimodal por Voz para IoT

Aplicación web independiente, modular, responsiva y segura (HTML5 + CSS3 + Bootstrap 5 + JavaScript ES6+ sin frameworks adicionales) junto con un **servicio auxiliar FastAPI independiente** (`voice_service/`) que interpreta comandos de voz usando **Google Gemini (`google-genai`)** o **Groq (`groq` Whisper + LLM JSON)** en plan gratuito sin facturación.

> **Alcance y límites estrictos:**
> - **NO** modifica la aplicación previa `CONTROL` (4.1), Visión CV (5.1), Sensores (5.2), las **21 APIs existentes en AWS EC2** ni la base de datos **Amazon RDS**.
> - **NO** conecta hardware físico (ESP8266/ESP32 ni motores). La validación concluye en **REST + WSS** (navegador + cliente externo independiente como Postman).
> - La IA **únicamente propone** un JSON estricto (`ejecutado: false`); **nunca ejecuta comandos ni genera rutas**.

---

## 1. Arquitectura y Flujo del Sistema

```mermaid
flowchart LR
    MIC["audio-manager.js<br/>(getUserMedia + MediaRecorder<br/>HTTPS · <=8 s · <=2 MB · RMS)"] -->|FormData + Bearer| AIC["ai-client.js<br/>(Fetch timeout + validación JSON)"]
    AIC -->|POST /voice/interpret| VS["Servicio Auxiliar FastAPI<br/>(voice_service/ · puerto 8001)<br/>Auth Bearer · Rate Limit · CORS"]
    VS -->|Adaptador seleccionable| GEM["GeminiVoiceProvider<br/>(google-genai · Part.from_bytes<br/>generate_content · JSON)"]
    VS -->|Adaptador seleccionable| GRQ["GroqVoiceProvider<br/>(groq · Whisper + LLM JSON)"]
    GEM --> VAL["schemas.py + validator.py<br/>(Pydantic extra=forbid + guardrails)"]
    GRQ --> VAL
    VAL -->|Propuesta JSON ejecutado=false| UI["ui.js<br/>(Capa 1 Transcripción · Capa 2 JSON<br/>Capa 3 Confirmación explícita)"]
    UI -->|Confirmación humana| CC["command-controller.js<br/>(FSM: LOCAL/DESARMADO inicio,<br/>TTL 20 s, 1 mov. activo, STOP directo)"]
    STOP["Botón DETENER / Espacio / Esc<br/>(100 % SIN IA)"] --> CC
    CC -->|Modo LOCAL| SIM["Simulación Local<br/>(sin red)"]
    CC -->|Modo REAL armado| API["api-client.js<br/>(POST /api/control/movimiento)"]
    API --> EC2["Backend Existente 21 APIs<br/>AWS EC2 FastAPI + RDS"]
    EC2 -->|WSS /ws/1| WS["ws-client.js (Navegador)<br/>+ Cliente Externo Postman"]
```

### Separación de responsabilidades (SOLID)
- **`js/config.js` (SRP):** contratos reales auditados de las 21 APIs, catálogo oficial `01–13`, límites de audio (`8 s`, `2 MB`), validación HTTPS/WSS y cero secretos.
- **`js/audio-manager.js` (SRP):** captura explícita de voz con `getUserMedia` + `MediaRecorder`, selección automática de MIME compatible (Chrome/Android/iOS), onda en vivo (`AnalyserNode`), detección de silencio RMS y liberación segura de pistas.
- **`js/ai-client.js` (DIP):** envío `FormData` autenticado con `AbortController` a `POST /voice/interpret`, validador estricto en cliente y simulador offline para probar guardrails en modo local.
- **`js/command-controller.js` (SRP):** máquina de estados determinista: inicia **DESARMADO** y en **SIMULACIÓN LOCAL**, vigencia acotada de propuesta (`20 s`), confirmación explícita por comando, `DETENER` directo sin IA, desarme inmediato ante fallo/desconexión/pantalla oculta y **cero reenvío tras reconectar**.
- **`js/api-client.js`:** cliente REST centralizado para las 21 APIs existentes (`GET` solo lectura, `POST /api/control/movimiento` para escritura real, `POST /api/auth/login` e invitado, diagnóstico real de API `/` y RDS `/api/health/db`).
- **`js/ws-client.js`:** sesión WSS real `/ws/{id_vehiculo}` (fallback `/ws`), reconexión exponencial con tope, filtrado por vehículo y evento, correlación por `id_comando`/`codigo` y hora; jamás atribuye movimiento físico al evento de red.
- **`js/ui.js`:** renderizado 100 % seguro con `textContent` / `createElement` (**cero `innerHTML` con datos remotos**), 5 capas diferenciadas y consola acotada (120 entradas) con hora y latencia.
- **`voice_service/`:** microservicio FastAPI independiente con adaptadores `providers/gemini_provider.py` y `providers/groq_provider.py` (OCP/DIP), esquemas Pydantic estrictos (`schemas.py`), guardrails deterministas (`validator.py`) y controles HTTP (`security.py`).

---

## 2. Árbol de Archivos

```text
practica-5-3-ia-voz-iot/
├── index.html                           # Interfaz responsiva móvil/desktop (Bootstrap 5 + WCAG AA)
├── favicon.svg                          # Favicon SVG (micrófono + onda IA)
├── .gitignore                           # Protege .env, .venv, claves, certificados y audios
├── README.md                            # Documentación integral y tutoriales
├── css/
│   └── styles.css                       # Estilos pastel accesibles, táctiles y responsivos
├── js/
│   ├── config.js                        # Contratos reales 21 APIs, catálogo 01–13 y límites
│   ├── audio-manager.js                 # MediaRecorder + Web Audio API + 8 s / 2 MB + RMS
│   ├── ai-client.js                     # Cliente POST /voice/interpret + validador + simulador local
│   ├── command-controller.js            # FSM segura + confirmación explícita + STOP sin IA
│   ├── api-client.js                    # Cliente REST de las 21 APIs (GET consulta / POST control)
│   ├── ws-client.js                     # Cliente WSS real con reconexión limitada y filtrado
│   ├── ui.js                            # DOM puro sin innerHTML + 5 capas + consola con latencia
│   └── main.js                          # Orquestador + visibilidad + atajos de teclado
├── tests/
│   ├── test-runner.html                 # Ejecutor visual de pruebas JS en navegador
│   ├── voice-contract.test.js           # Pruebas de contrato JSON, catálogo y guardrails
│   └── command-controller.test.js       # Pruebas de FSM, STOP sin IA, desarme y sin reenvío
└── voice_service/                       # Servicio auxiliar FastAPI INDEPENDIENTE (EC2 / local)
    ├── __init__.py
    ├── main.py                          # Únicamente POST /voice/interpret (+ GET /health)
    ├── config.py                        # Variables .env servidor + catálogo oficial 01–13
    ├── schemas.py                       # Pydantic estricto (extra="forbid")
    ├── validator.py                     # Guardrails: negaciones, ambigüedad, múltiples, silencio
    ├── security.py                      # Bearer auth, rate limiter sliding-window, MIME/2 MB/8 s
    ├── requirements.txt                 # Dependencias Python (google-genai, groq, fastapi, pytest)
    ├── .env.example                     # Plantilla sin secretos reales
    ├── nginx-voice-proxy.conf.example   # Proxy inverso HTTPS Nginx recomendado en EC2
    ├── providers/
    │   ├── __init__.py
    │   ├── base.py                      # Interfaz VoiceAIProvider + prompt estricto
    │   ├── gemini_provider.py           # Adaptador google-genai (Part.from_bytes + generate_content)
    │   └── groq_provider.py             # Adaptador groq (Whisper + chat.completions JSON)
    └── tests/
        ├── __init__.py
        └── test_voice_service.py        # 43 pruebas pytest (Pydantic, guardrails, mocks y HTTP)
```

---

## 3. Revisión de las 21 APIs Existentes (Contratos Reales Auditados)

Contratos verificados directamente contra el servidor en AWS EC2 (`https://52.4.170.82:8000`):

| Dato Real | Valor Verificado |
|---|---|
| `API_BASE_URL` | `https://52.4.170.82:8000` |
| `WS_URL` | `wss://52.4.170.82:8000/ws/1` (fallback `/ws`) |
| `VEHICLE_ID` | `1` (`Excavadora IoT`) |
| `SWAGGER_URL` / `OpenAPI` | `https://52.4.170.82:8000/docs` · `/openapi.json` |
| `API_HEALTH` | `GET /` → `{"status":"online","total_sp_soportados":21}` |
| `RDS_DIAGNOSTICO` | `GET /api/health/db` → `{"status":"online","rds_status":"online","vehiculos_registrados":1}` (muestra `Sin verificar` si no responde) |
| `AUTH` | `POST /api/auth/login` (`email`, `password` → `token` Bearer), `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/invitado/solicitar-prueba` |
| `CATALOGO` | `GET /api/vehiculos/1/comandos` (13 comandos reales: `01..12` + `13 DETENER`) |
| `METODO Y RUTA DE ENVIO` | `POST /api/control/movimiento` (alias `POST /api/movimientos`) |
| `JSON_SOLICITUD` | `{"id_vehiculo": 1, "id_comando": 1, "origen": "VOZ-IA"}` (`origen` máx. 30 caracteres; `"PRIORIDAD-DETENER"` para STOP) |
| `JSON_RESPUESTA` | `{"evento":"MOVIMIENTO_INDIVIDUAL","guardado_en_historial":true,"origen":"VOZ-IA","id_vehiculo":1,"id_comando":1,"codigo":"ADELANTE","codigo_num":1,"comando":"ADELANTE","accion":"ADELANTE","estado":{...}}` |
| `EVENTOS_WSS` | `CONEXION_ESTABLECIDA`, `MOVIMIENTO_INDIVIDUAL`, `ESTADO_ACTUALIZADO`, `DEMO_INICIADA`, `DEMO_PASO`, `DEMO_PAUSA`, `DEMO_FINALIZADA`, `CLAXON`, `VOLUMEN_ACTUALIZADO`, `VELOCIDAD_ACTUALIZADA`, `PING`, `ERROR_RBAC` |

**Resumen de las 21 APIs conservadas intactas (no modificadas):**
- **Vehículos (1–5):** `POST /api/vehiculos`, `GET /api/vehiculos`, `GET /api/vehiculos/{id}`, `PUT /api/vehiculos/{id}`, `DELETE /api/vehiculos/{id}`.
- **Comandos (6–10):** `POST /api/comandos`, `GET /api/vehiculos/{id}/comandos`, `GET /api/comandos/{id}`, `PUT /api/comandos/{id}`, `DELETE /api/comandos/{id}`.
- **Estado (11–12):** `PUT /api/estado`, `GET /api/vehiculos/{id}/estado`.
- **Historial (13–14):** `POST /api/historial`, `GET /api/vehiculos/{id}/historial`.
- **Demos (15–19):** `POST /api/demos`, `GET /api/vehiculos/{id}/demos`, `GET /api/demos/{id}`, `PUT /api/demos/{id}`, `DELETE /api/demos/{id}`.
- **Movimientos Demo (20–21):** `POST /api/demos/movimientos`, `GET /api/demos/{id}/movimientos`.
- **Reglas de negocio y Auth existentes:** `POST /api/control/movimiento`, `POST /api/auth/login`, `WS /ws/{id_vehiculo}`.

---

## 4. Tutorial Paso a Paso: APIs Gratuitas sin Facturación (Gemini y Groq)

> **Nota importante sobre cuotas:** Ningún proveedor ofrece cuotas ilimitadas gratuitas. Tanto Google AI Studio como Groq Console aplican límites dinámicos por minuto (RPM/TPM/segundos de audio) y por día (RPD). Cuando se agotan, el servicio responde **HTTP 429** y muestra el tiempo de espera (`Retry-After`) **sin activar facturación ni cambiar a plan de pago**.

### 4.1 Opción A — Google Gemini (`google-genai`, capa gratuita sin tarjeta)
1. Ingresa con tu cuenta de Google a **Google AI Studio**: `https://aistudio.google.com/apikey`.
2. Haz clic en **Create API key** en un proyecto sin cuenta de facturación vinculada (Free Tier).
3. Copia la clave generada y pégala únicamente en `voice_service/.env` como `GEMINI_API_KEY=...`.
4. **Modelo actual recomendado (verificado en documentación oficial):**
   - `GEMINI_MODEL=gemini-3.5-flash-lite` (predeterminado: soporta entrada de audio, salida estructurada JSON y capa gratuita).
   - Alternativas actuales compatibles: `gemini-4-hydrogen` o `gemini-3.8-flash`.
   - **No usar** modelos legacy/deprecados (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`) ni el SDK antiguo `google-generativeai`.
5. El adaptador `voice_service/providers/gemini_provider.py` envía el audio directamente en memoria con `types.Part.from_bytes(data=audio_bytes, mime_type=mime_type)` y `client.models.generate_content(..., config=types.GenerateContentConfig(response_mime_type="application/json", response_json_schema=...))`.
6. **Privacidad en capa gratuita:** Google indica en sus términos que las peticiones del plan gratuito pueden revisarse para mejorar sus modelos; por ello la interfaz advierte al usuario antes de grabar.

### 4.2 Opción B — Groq (`groq`, capa gratuita sin tarjeta)
1. Crea una cuenta gratuita en **Groq Console**: `https://console.groq.com/keys` (sin tarjeta de crédito).
2. Haz clic en **Create API Key**, asigna un nombre (ej. `iot-practica-5-3`) y pégala solo en `voice_service/.env` como `GROQ_API_KEY=...`.
3. **Modelos actuales configurables en capa gratuita:**
   - Transcripción (`audio.transcriptions.create`): `GROQ_WHISPER_MODEL=whisper-large-v3-turbo` (límites de referencia en capa gratuita sujetos a cambios en consola: ~20 RPM, ~2,000 RPD, ~7,200 s de audio/hora, máx. 25 MB).
   - Clasificación JSON (`chat.completions.create` con `response_format={"type": "json_object"}`): `GROQ_LLM_MODEL=openai/gpt-oss-20b` (modelo de producción actual en capa gratuita; *nota:* `llama-3.3-70b-versatile` pasó a nivel Enterprise en Groq y ya no está disponible en claves self-serve gratuitas).
4. Consulta siempre tus límites vigentes en `https://console.groq.com/settings/limits`.

### 4.3 Instalación local, `.env` y ejecución del servicio auxiliar
```bash
cd practica-5-3-ia-voz-iot/voice_service

# 1. Crear entorno virtual e instalar dependencias
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Linux / EC2:
# source .venv/bin/activate
pip install -r requirements.txt

# 2. Configurar variables de entorno (NUNCA subir .env a Git)
copy .env.example .env      # (en Linux: cp .env.example .env)
# Edita .env y coloca GEMINI_API_KEY y/o GROQ_API_KEY y un VOICE_SERVICE_TOKEN para pruebas Swagger

# 3. Ejecutar servicio auxiliar FastAPI en el puerto 8001 (independiente del 8000)
cd ..
uvicorn voice_service.main:app --host 127.0.0.1 --port 8001 --reload
```

### 4.4 Prueba en Swagger (`/docs`)
1. Abre `http://127.0.0.1:8001/docs` (o en EC2 `https://<tu-servidor>:8443/docs`).
2. Verifica `GET /health`: confirma `"ejecuta_movimientos": false`, `"almacena_audio": false` y que el proveedor elegido muestre `"configurado": true` (jamás expone claves).
3. En `POST /voice/interpret`:
   - Ingresa `Authorization: Bearer <tu_token_login_o_VOICE_SERVICE_TOKEN>`.
   - Adjunta un audio corto (`<= 8 s`, `<= 2 MB`, `.webm`/`.wav`/`.mp3`/`.m4a`).
   - Selecciona `provider`: `gemini` o `groq`.
   - Verifica la respuesta JSON estricta: `valido`, `transcripcion`, `codigo`, `duracion_ms`, `id_comando` y `"ejecutado": false`.

### 4.5 Servir el Frontend localmente
```bash
cd practica-5-3-ia-voz-iot
python -m http.server 8080 --bind 127.0.0.1
```
Abre `http://127.0.0.1:8080`, actualiza el campo **Servicio Auxiliar IA** a `http://127.0.0.1:8001` y pulsa **Guardar endpoints y reconectar**.

---

## 5. Tabla de Frases Naturales vs Catálogo Real (`01–13`) y Rechazos

### Comandos aceptados (13 oficiales en Amazon RDS)
| ID | Código RDS | Frases naturales de ejemplo (sinónimos) | `duracion_ms` |
|---|---|---|---|
| `01` | `ADELANTE` | *"Avanza"*, *"Ve hacia adelante dos segundos"*, *"Pa' delante"* | `500–5000` (def. `1500`) |
| `02` | `ATRAS` | *"Retrocede"*, *"Reversa"*, *"Ve hacia atrás"* | `500–5000` (def. `1500`) |
| `03` | `GIRAR_IZQUIERDA` | *"Gira a la izquierda"*, *"Dobla a la izquierda"* | `500–5000` (def. `1500`) |
| `04` | `GIRAR_DERECHA` | *"Gira a la derecha"*, *"Vuelta a la derecha tres segundos"* | `500–5000` (def. `1500`) |
| `05` | `MOVER_IZQUIERDA` | *"Mueve la cabina a la izquierda"*, *"Desplaza cabina izquierda"* | `500–5000` (def. `1500`) |
| `06` | `MOVER_DERECHA` | *"Mueve la cabina a la derecha"*, *"Desplaza cabina derecha"* | `500–5000` (def. `1500`) |
| `07` | `SUBIR_BRAZO` | *"Sube el brazo"*, *"Levanta la pala"*, *"Elevar palanca"* | `500–5000` (def. `1500`) |
| `08` | `BAJAR_BRAZO` | *"Baja el brazo"*, *"Desciende la pala"* | `500–5000` (def. `1500`) |
| `09` | `LUZ_LED` | *"Enciende la luz"*, *"Prende el LED"*, *"Luces"* | `500–5000` (discreto) |
| `10` | `ACTIVAR_SONIDO` | *"Activa el sonido"*, *"Enciende la bocina"* | `500–5000` (discreto) |
| `11` | `DESACTIVAR_SONIDO` | *"Desactiva el sonido"*, *"Silencia la bocina"* | `500–5000` (discreto) |
| `12` | `CONTROL_REMOTO` | *"Modo control remoto"*, *"Cambia la velocidad"* | `500–5000` (discreto) |
| `13` | `DETENER` | *"Detente"*, *"Para"*, *"Alto"*, *"Stop"*, *"Frena"* | `0` (inmediato) |

### Casos rechazados obligatoriamente (`valido: false`, `codigo: null`)
| Categoría | Ejemplos probados | Motivo del rechazo |
|---|---|---|
| **Negación** | *"No avances"*, *"Nunca gires a la izquierda"*, *"No te detengas"*, *"Sin prender la luz"* | Negación explícita detectada por prompt + `validator.py` |
| **Múltiples órdenes** | *"Avanza y gira a la derecha"*, *"Sube el brazo y luego baja"*, *"Adelante o atrás"* | Solo se permite 1 comando por propuesta |
| **Ambigüedad** | *"Haz algo bonito"*, *"Gira"* (sin lado), *"El brazo"* (sin dirección), *"Qué hora es"* | Orden incompleta o fuera del dominio IoT |
| **Silencio / ruido** | `""`, `"..."`, `"eh"`, `"hola"`, clip RMS `< 0.012` | Silencio o audio sin instrucción accionable |
| **Código / JSON inválido** | `"VOLAR"`, campo extra `"ruta"`, `duracion_ms: 20000`, `ejecutado: true` | Bloqueado por Pydantic `extra="forbid"` y `validateProposalContract` |

---

## 6. Pruebas Unitarias, Funcionales y Verificación WSS (Sin Hardware)

### 6.1 Pruebas unitarias Python (`voice_service`)
```bash
cd practica-5-3-ia-voz-iot
.\voice_service\.venv\Scripts\pytest.exe -v voice_service/tests/test_voice_service.py
```
Valida: esquema Pydantic estricto (`extra="forbid"`), los 13 códigos RDS, sinónimos, negaciones, instrucciones múltiples, silencio/ruido, ambigüedad, corrupción JSON, acotado de duración, mocks de Gemini (`Part.from_bytes` + `generate_content` + `429`), mocks de Groq (`Whisper` + `json_object` + `429`), autenticación Bearer `401`, límite `> 2 MB` (`413`), duración `> 8 s` (`400`), MIME inválido (`415`) y rate limiting (`429`).

### 6.2 Pruebas unitarias JavaScript (Navegador)
Abre `http://127.0.0.1:8080/tests/test-runner.html`: valida el contrato en cliente, catálogo `01–13`, guardrails locales, inicio `DESARMADO` + `LOCAL`, TTL de propuesta, confirmación explícita, STOP directo sin IA, desarme por fallo HTTP/WSS y cero reenvío tras reconectar.

### 6.3 Validación WSS con cliente externo independiente (Postman)
1. Abre **Postman** → **New → WebSocket** → URL: `wss://52.4.170.82:8000/ws/1` → **Connect**.
2. Confirma el evento inicial `CONEXION_ESTABLECIDA` en Postman y en el navegador.
3. En el navegador: inicia sesión (`cliente@iot.com`), pasa a **Control Real (AWS)**, habilita envío (**Armar**), prueba cada uno de los 13 comandos confirmando explícitamente y verifica en Postman la llegada de `MOVIMIENTO_INDIVIDUAL` con el `id_comando`, `codigo` y `origen: "VOZ-IA"` (y `PRIORIDAD-DETENER` al pulsar **DETENER DIRECTO** sin IA).
4. **Criterio:** la validación concluye en WSS sin conectar ESP8266/ESP32 ni motores.

---

## 7. Compatibilidad Móvil (Android / iOS)
- **Contexto seguro obligatorio:** `getUserMedia` solo funciona en **HTTPS** (GitHub Pages / Nginx TLS) o `localhost`.
- **Android (Chrome / Edge / Firefox):** graba nativamente en `audio/webm;codecs=opus` (`audio-manager.js` lo selecciona primero); tanto Gemini como Groq Whisper lo aceptan directo.
- **iOS (Safari 14.5+ / Chrome iOS):** no soporta `audio/webm`; `selectSupportedMimeType()` cae automáticamente a **`audio/mp4`** (AAC), compatible con Gemini y Groq Whisper.
- **Activación por gesto del usuario:** el `AudioContext` y `getUserMedia` se inicializan únicamente al pulsar el botón **Grabar comando de voz** (requisito de iOS Safari).
- **Suspensión de pantalla / cambio de app:** el evento `visibilitychange` cancela cualquier grabación activa, libera las pistas del micrófono y desarma el control automáticamente.

---

## 8. Despliegue HTTPS en AWS EC2 y GitHub Pages

### 8.1 Servicio auxiliar en AWS EC2 (independiente del puerto 8000)
1. Copia únicamente la carpeta `voice_service/` a tu instancia EC2 (ej. `/opt/voice_service/`).
2. Crea `.venv`, instala `requirements.txt`, crea `.env` desde `.env.example` con tus claves gratuitas y `CORS_ORIGINS=https://brendah18.github.io`.
3. Ejecuta `uvicorn voice_service.main:app --host 127.0.0.1 --port 8001` (idealmente bajo `systemd`).
4. Expónlo bajo HTTPS con Nginx usando `voice_service/nginx-voice-proxy.conf.example` (puerto `8443` o subruta `/voice/interpret`) con `client_max_body_size 3M` y Security Group EC2 abierto solo en el puerto TLS elegido.

### 8.2 Publicación del Frontend en GitHub Pages (HTTPS)
1. Sube `practica-5-3-ia-voz-iot/` a tu repositorio GitHub (`https://github.com/Brendah18/practica-5-3-ia-voz-iot`).
2. En GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `/ (root)` → Save**.
3. Abre la URL HTTPS publicada (`https://brendah18.github.io/practica-5-3-ia-voz-iot/`), verifica que carguen `favicon.svg`, los indicadores `API`, `WSS`, `RDS`, `IA` y los permisos de micrófono en HTTPS.

---

## 9. Checklist de Seguridad
- [x] Comunicación exclusiva por **HTTPS** y **WSS** en producción.
- [x] Claves `GEMINI_API_KEY` y `GROQ_API_KEY` únicamente en `voice_service/.env` del servidor (`.gitignore` protege `.env`; `.env.example` sin valores reales).
- [x] Cero acceso directo a MySQL/RDS desde el navegador; indicador RDS muestra `Sin verificar` si `/api/health/db` no responde.
- [x] CORS restringido a orígenes autorizados (GitHub Pages y localhost).
- [x] Autenticación Bearer en `POST /voice/interpret`, rate limiting por ventana deslizante y validación estricta de MIME, tamaño `<= 2 MB` y duración `<= 8 s`.
- [x] `POST /voice/interpret` devuelve propuesta validada (`ejecutado: false`); nunca ejecuta movimientos ni almacena audio en disco.
- [x] Renderizado DOM 100 % con `textContent` / `createElement` (cero `innerHTML` con datos remotos).
- [x] Inicia `DESARMADO` y en `SIMULACIÓN LOCAL`; confirmación humana obligatoria con TTL `20 s`.
- [x] `DETENER` prioritario (`id_comando=13`) directo e independiente de la IA.
- [x] Desarme automático ante fallo HTTP, caída WSS o pestaña oculta, sin cola ni reenvío al reconectar.

---

## 10. Guía de Integración Multimodal Futura en `CONTROL` (`4.1` + `5.1` + `5.2` + `5.3`)
Para incorporar **Voz IA (5.3)** como una pestaña adicional (`VOZ IA 🎙️`) dentro de `frontend_control` **sin duplicar lógica**:
1. Copiar intactos los módulos puros `js/audio-manager.js`, `js/ai-client.js` y `js/command-controller.js` a `frontend_control/js/voice/`.
2. Inyectar en `VoiceCommandController` la función existente de despacho autenticado de `CONTROL` (`apiClient.sendMovement` / `executeMovement`) y reutilizar la misma sesión Bearer y el mismo canal `wsClient` ya conectados en `frontend_control/js/app.js`.
3. Mantener un único árbitro global de modalidad activa (`MANUAL` | `VISIÓN CV` | `SENSORES` | `VOZ IA`) de forma que al activar **Voz IA** se desarmen Visión y Sensores, y el botón **DETENER** global cancele cualquier grabación de micrófono, propuesta pendiente o movimiento activo con prioridad inmediata.
4. No modificar las 21 APIs ni RDS: `CONTROL` simplemente apunta a `POST /voice/interpret` del servicio auxiliar y continúa enviando los comandos confirmados a `POST /api/control/movimiento`.

---

*Desarrollado por Brenda Joselyn Hernandez Perez - 2026*
