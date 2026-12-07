"""
Adaptador de voz con Groq usando el SDK oficial `groq` en dos etapas:
1. Transcripción: `client.audio.transcriptions.create(...)` con Whisper (`whisper-large-v3-turbo`).
2. Clasificación estricta JSON: `client.chat.completions.create(...)` con
   `response_format={"type": "json_object"}` y modelo configurable (`GROQ_LLM_MODEL`,
   predeterminado actual de producción en capa gratuita: `openai/gpt-oss-20b`).

Maneja explícitamente HTTP 429 (`RateLimitError`) sin pasar a facturación.
"""
from __future__ import annotations

import json
from typing import Any, Optional

from voice_service.providers.base import (
    ProviderNotConfiguredError,
    ProviderQuotaExceededError,
    ProviderRawResult,
    ProviderTimeoutError,
    ProviderUpstreamError,
    VoiceAIProvider,
    build_voice_system_prompt,
)

_MIME_TO_EXT = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/m4a": "m4a",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/flac": "flac",
    "audio/aac": "aac",
}


def _extract_retry_after_from_exc(exc: Exception) -> Optional[int]:
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None) if response is not None else None
    if headers and "retry-after" in headers:
        try:
            return max(1, int(round(float(headers["retry-after"]))))
        except ValueError:
            return None
    return None


def _is_groq_rate_limit(exc: Exception) -> bool:
    status_code = getattr(exc, "status_code", None)
    if status_code == 429:
        return True
    name = type(exc).__name__.lower()
    msg = str(exc).lower()
    return "ratelimit" in name or "429" in msg or "rate_limit" in msg


_WHISPER_DOMAIN_PROMPT = (
    "Comandos cortos en español para una excavadora IoT: "
    "adelante, avanza, atrás, retrocede, reversa, gira a la izquierda, gira a la derecha, "
    "mueve la cabina a la izquierda, mueve la cabina a la derecha, sube el brazo, levanta la pala, "
    "baja el brazo, baja la cuchara, enciende la luz LED, activa el sonido, desactiva el sonido, "
    "silencia la bocina, control remoto, velocidad, detente, alto, stop."
)

_WHISPER_HALLUCINATIONS = {
    "gracias",
    "gracias.",
    "¡gracias!",
    "muchas gracias",
    "muchas gracias.",
    "subtitulos realizados por la comunidad de amara.org",
    "subtítulos realizados por la comunidad de amara.org",
    "suscribete",
    "suscríbete",
    "gracias por ver el video",
    "gracias por ver el vídeo",
}


class GroqVoiceProvider(VoiceAIProvider):
    """Adaptador Groq: Whisper (`audio.transcriptions.create`) + LLM JSON (`chat.completions.create`)."""

    name = "groq"

    def __init__(
        self,
        api_key: str,
        whisper_model: str = "whisper-large-v3-turbo",
        llm_model: str = "openai/gpt-oss-20b",
        timeout_sec: float = 20.0,
        client: Optional[Any] = None,
    ) -> None:
        self._api_key = (api_key or "").strip()
        self.whisper_model = (whisper_model or "whisper-large-v3-turbo").strip()
        self.llm_model = (llm_model or "openai/gpt-oss-20b").strip()
        self.model = f"{self.whisper_model} + {self.llm_model}"
        self._timeout_sec = timeout_sec
        self._injected_client = client

    def is_configured(self) -> bool:
        return bool(self._injected_client is not None or self._api_key)

    def _get_client(self) -> Any:
        if self._injected_client is not None:
            return self._injected_client
        if not self._api_key:
            raise ProviderNotConfiguredError("groq", "GROQ_API_KEY")
        try:
            from groq import Groq  # type: ignore
        except ImportError as exc:
            raise ProviderUpstreamError(
                "groq",
                "SDK 'groq' no instalado. Ejecuta: pip install -U groq",
            ) from exc

        return Groq(api_key=self._api_key, timeout=self._timeout_sec)

    def interpret_audio(self, audio_bytes: bytes, mime_type: str, filename: str) -> ProviderRawResult:
        client = self._get_client()
        ext = _MIME_TO_EXT.get(mime_type, "webm")
        safe_filename = filename if ("." in (filename or "") and len(filename) <= 64) else f"comando.{ext}"

        # Etapa 1: Transcripción con Whisper en memoria (con prompt de vocabulario en español)
        try:
            transcription_resp = client.audio.transcriptions.create(
                file=(safe_filename, audio_bytes, mime_type),
                model=self.whisper_model,
                language="es",
                prompt=_WHISPER_DOMAIN_PROMPT,
                response_format="json",
                temperature=0.0,
            )
        except TimeoutError as exc:
            raise ProviderTimeoutError("groq", self._timeout_sec) from exc
        except Exception as exc:
            if _is_groq_rate_limit(exc):
                raise ProviderQuotaExceededError("groq", _extract_retry_after_from_exc(exc)) from exc
            msg = str(exc)
            if self._api_key and self._api_key in msg:
                msg = msg.replace(self._api_key, "[REDACTED]")
            raise ProviderUpstreamError("groq (Whisper)", msg[:220]) from exc

        transcript = (
            transcription_resp
            if isinstance(transcription_resp, str)
            else str(getattr(transcription_resp, "text", "") or "")
        ).strip()

        # Si Whisper devolvió silencio/vacío o alucinación típica de silencio, ahorramos la llamada al LLM
        if not transcript or transcript.lower() in _WHISPER_HALLUCINATIONS:
            empty_json = json.dumps(
                {"valido": False, "transcripcion": "", "codigo": None, "duracion_ms": None},
                ensure_ascii=False,
            )
            return ProviderRawResult(raw_json=empty_json, model=self.model, transcript_hint="")

        # Etapa 2: Clasificación en modo JSON estricto (`response_format={"type": "json_object"}`)
        system_prompt = build_voice_system_prompt()
        user_prompt = (
            f'Transcripción literal del usuario: "{transcript}"\n'
            "Analiza esa única transcripción y devuelve EXCLUSIVAMENTE el objeto JSON con las 4 claves "
            '(valido, transcripcion, codigo, duracion_ms).'
        )

        try:
            completion = client.chat.completions.create(
                model=self.llm_model,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                response_format={"type": "json_object"},
                temperature=0.0,
                max_tokens=512,
            )
        except TimeoutError as exc:
            raise ProviderTimeoutError("groq", self._timeout_sec) from exc
        except Exception as exc:
            if _is_groq_rate_limit(exc):
                raise ProviderQuotaExceededError("groq", _extract_retry_after_from_exc(exc)) from exc
            msg = str(exc)
            if self._api_key and self._api_key in msg:
                msg = msg.replace(self._api_key, "[REDACTED]")
            raise ProviderUpstreamError("groq (LLM)", msg[:220]) from exc

        choices = getattr(completion, "choices", None) or []
        raw_content = ""
        if choices and getattr(choices[0], "message", None):
            raw_content = str(choices[0].message.content or "").strip()

        return ProviderRawResult(
            raw_json=raw_content,
            model=self.model,
            transcript_hint=transcript,
        )
