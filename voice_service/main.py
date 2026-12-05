"""
Servicio Auxiliar FastAPI — Práctica 5.3 (IA Multimodal para IoT).

Restricciones cumplidas estrictamente:
- Servicio INDEPENDIENTE del backend de las 21 APIs (NO modifica app/ ni RDS).
- Expone ÚNICAMENTE el endpoint auxiliar `POST /voice/interpret` (+ `GET /health` de estado).
- La IA SOLO PROPONE (`ejecutado: false`): NUNCA ejecuta movimientos ni llama a `/api/control/movimiento`.
- NUNCA almacena el audio en disco por defecto (procesamiento 100 % en memoria RAM).
- Exige autenticación Bearer, CORS acotado, rate limiting y validación MIME / <= 2 MB / <= 8 s.
"""
from __future__ import annotations

import asyncio
import inspect
import time
import uuid
from typing import Dict, Optional

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from voice_service.config import OFFICIAL_CATALOG_MAP, VoiceServiceSettings, load_settings
from voice_service.providers import (
    GeminiVoiceProvider,
    GroqVoiceProvider,
    ProviderError,
    VoiceAIProvider,
)
from voice_service.schemas import ProviderName, VoiceHealthResponse, VoiceInterpretResponse
from voice_service.security import (
    SlidingWindowRateLimiter,
    validate_audio_upload,
    verify_bearer_auth,
)
from voice_service.validator import validate_ai_proposal


def create_voice_app(
    settings: Optional[VoiceServiceSettings] = None,
    providers_override: Optional[Dict[str, VoiceAIProvider]] = None,
) -> FastAPI:
    """Fábrica de aplicación FastAPI (facilita inyección de dependencias y pruebas unitarias)."""
    cfg = settings or load_settings()
    rate_limiter = SlidingWindowRateLimiter(
        max_requests=cfg.rate_limit_requests,
        window_seconds=cfg.rate_limit_window_sec,
    )

    providers: Dict[str, VoiceAIProvider] = providers_override or {
        "gemini": GeminiVoiceProvider(
            api_key=cfg.gemini_api_key,
            model=cfg.gemini_model,
            timeout_sec=cfg.provider_timeout_sec,
        ),
        "groq": GroqVoiceProvider(
            api_key=cfg.groq_api_key,
            whisper_model=cfg.groq_whisper_model,
            llm_model=cfg.groq_llm_model,
            timeout_sec=cfg.provider_timeout_sec,
        ),
    }

    app = FastAPI(
        title="Servicio Auxiliar de Voz IA — Práctica 5.3 (IoT)",
        description=(
            "Microservicio independiente para interpretar comandos de voz con Gemini o Groq "
            "en plan gratuito y devolver propuestas JSON estrictas validadas contra el catálogo "
            "real de 13 comandos. NUNCA ejecuta movimientos ni almacena audio."
        ),
        version="5.3.0",
    )

    cors_kwargs = {
        "allow_origins": cfg.cors_origins,
        "allow_credentials": False,
        "allow_methods": ["GET", "POST", "OPTIONS"],
        "allow_headers": ["Authorization", "Content-Type", "Accept"],
    }
    if "allow_private_network" in inspect.signature(CORSMiddleware.__init__).parameters:
        cors_kwargs["allow_private_network"] = True

    app.add_middleware(CORSMiddleware, **cors_kwargs)

    @app.middleware("http")
    async def allow_private_network_cors(request: Request, call_next):
        response = await call_next(request)
        if request.headers.get("access-control-request-private-network") == "true":
            response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response

    @app.get(
        "/health",
        response_model=VoiceHealthResponse,
        tags=["Diagnóstico IA"],
        summary="Estado del servicio auxiliar y proveedores IA (sin exponer claves)",
    )
    async def voice_health() -> VoiceHealthResponse:
        return VoiceHealthResponse(
            status="online",
            max_audio_bytes=cfg.max_audio_bytes,
            max_audio_duration_ms=cfg.max_audio_duration_ms,
            catalogo_total=len(OFFICIAL_CATALOG_MAP),
            proveedores={
                name: {
                    "configurado": prov.is_configured(),
                    "modelo": prov.model,
                }
                for name, prov in providers.items()
            },
        )

    @app.post(
        "/voice/interpret",
        response_model=VoiceInterpretResponse,
        tags=["Interpretación de Voz IA"],
        summary="Interpretar audio de voz (<= 8 s, <= 2 MB) y devolver propuesta JSON validada (NO ejecuta)",
    )
    async def interpret_voice(
        request: Request,
        audio: UploadFile = File(..., description="Audio grabado con MediaRecorder (<= 2 MB, <= 8 s)"),
        provider: Optional[str] = Form(default=None, description="Proveedor seleccionable: 'gemini' o 'groq'"),
        duration_ms: Optional[int] = Form(default=None, description="Duración medida del clip en ms (<= 8000)"),
        authorization: Optional[str] = Header(default=None, alias="Authorization"),
    ):
        started = time.perf_counter()

        # 1. Autenticación Bearer obligatoria
        identity = await verify_bearer_auth(authorization, cfg)

        # 2. Rate limiting por IP + identidad (protección de cuota gratuita)
        client_ip = request.client.host if request.client else "unknown"
        allowed, retry_after = rate_limiter.check_and_record(f"{client_ip}:{identity.token_fingerprint}")
        if not allowed:
            return JSONResponse(
                status_code=429,
                headers={"Retry-After": str(retry_after)},
                content={
                    "detail": (
                        f"Límite local de peticiones alcanzado ({cfg.rate_limit_requests}/"
                        f"{cfg.rate_limit_window_sec}s) para proteger tu cuota gratuita. "
                        f"Reintenta en {retry_after} s."
                    )
                },
            )

        # 3. Selección de proveedor válido ('gemini' o 'groq')
        selected_name = (provider or cfg.default_provider or "gemini").strip().lower()
        if selected_name not in providers:
            raise HTTPException(
                status_code=400,
                detail="Proveedor no soportado. Usa 'gemini' o 'groq'.",
            )
        selected_provider = providers[selected_name]
        if not selected_provider.is_configured():
            env_hint = "GEMINI_API_KEY" if selected_name == "gemini" else "GROQ_API_KEY"
            raise HTTPException(
                status_code=503,
                detail=f"El proveedor '{selected_name}' no tiene API key configurada en el servidor ({env_hint}).",
            )

        # 4. Lectura acotada en memoria RAM (sin guardar archivo temporal en disco)
        try:
            audio_bytes = await audio.read(cfg.max_audio_bytes + 1)
        finally:
            await audio.close()

        clean_mime = validate_audio_upload(
            audio_bytes=audio_bytes,
            raw_content_type=audio.content_type,
            filename=audio.filename,
            declared_duration_ms=duration_ms,
            settings=cfg,
        )

        # 5. Invocación al proveedor IA en hilo de trabajo con timeout estricto
        try:
            raw_result = await asyncio.wait_for(
                asyncio.to_thread(
                    selected_provider.interpret_audio,
                    audio_bytes,
                    clean_mime,
                    audio.filename or "comando.webm",
                ),
                timeout=cfg.provider_timeout_sec,
            )
        except asyncio.TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=f"Tiempo de espera agotado ({cfg.provider_timeout_sec:.0f}s) consultando a {selected_name}.",
            ) from exc
        except ProviderError as exc:
            headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
            return JSONResponse(status_code=exc.status_code, headers=headers, content={"detail": exc.message})

        # 6. Validación estricta Pydantic + guardrails deterministas de catálogo y seguridad
        validated = validate_ai_proposal(
            raw_json_text=raw_result.raw_json,
            fallback_transcript=raw_result.transcript_hint,
        )

        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
        provider_typed: ProviderName = "gemini" if selected_name == "gemini" else "groq"

        return VoiceInterpretResponse(
            valido=validated.valido,
            transcripcion=validated.transcripcion,
            codigo=validated.codigo,  # type: ignore[arg-type]
            duracion_ms=validated.duracion_ms,
            id_comando=validated.id_comando,
            motivo=validated.motivo,
            proveedor=provider_typed,
            modelo=raw_result.model,
            latencia_ms=latency_ms,
            propuesta_id=f"vp_{uuid.uuid4().hex[:10]}",
            ejecutado=False,
        )

    # Exponer utilidades para pruebas unitarias sin abrir nuevos endpoints HTTP
    app.state.rate_limiter = rate_limiter
    app.state.settings = cfg
    return app


app = create_voice_app()
