"""
Adaptador de voz con Google Gemini usando el SDK oficial actual `google-genai`.

Cumple exactamente el contrato solicitado:
- SDK `google-genai` (`from google import genai`, `from google.genai import types`).
- Envío de audio en memoria mediante `types.Part.from_bytes(data=..., mime_type=...)`.
- Llamada a `client.models.generate_content(...)` con
  `response_mime_type="application/json"` y esquema estricto `AIModelProposal`.
- Modelo configurable por `GEMINI_MODEL` (predeterminado actual: `gemini-3.5-flash-lite`,
  compatible con audio y salidas estructuradas en capa gratuita sin facturación).
- Manejo explícito de HTTP 429 / `RESOURCE_EXHAUSTED` sin activar pago.
"""
from __future__ import annotations

import re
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
from voice_service.schemas import AIModelProposal


def _extract_retry_after(error_text: str) -> Optional[int]:
    match = re.search(r"retry\s*(?:in|after)?\s*(\d+(?:\.\d+)?)\s*s", error_text, re.IGNORECASE)
    if match:
        return max(1, int(round(float(match.group(1)))))
    return None


def _is_quota_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if code == 429:
        return True
    msg = str(exc).upper()
    return "429" in msg or "RESOURCE_EXHAUSTED" in msg or "RATE_LIMIT" in msg or "QUOTA" in msg


class GeminiVoiceProvider(VoiceAIProvider):
    """Adaptador Gemini (`google-genai`) con audio inline y salida JSON estricta."""

    name = "gemini"

    def __init__(
        self,
        api_key: str,
        model: str = "gemini-3.5-flash-lite",
        timeout_sec: float = 20.0,
        client: Optional[Any] = None,
    ) -> None:
        self._api_key = (api_key or "").strip()
        self.model = (model or "gemini-3.5-flash-lite").strip()
        self._timeout_sec = timeout_sec
        self._injected_client = client

    def is_configured(self) -> bool:
        return bool(self._injected_client is not None or self._api_key)

    def _get_client_and_types(self) -> tuple[Any, Any]:
        if self._injected_client is not None:
            try:
                from google.genai import types  # type: ignore
            except ImportError:
                types = None
            return self._injected_client, types

        if not self._api_key:
            raise ProviderNotConfiguredError("gemini", "GEMINI_API_KEY")

        try:
            from google import genai  # type: ignore
            from google.genai import types  # type: ignore
        except ImportError as exc:
            raise ProviderUpstreamError(
                "gemini",
                "SDK 'google-genai' no instalado. Ejecuta: pip install -U google-genai",
            ) from exc

        client = genai.Client(api_key=self._api_key)
        return client, types

    def interpret_audio(self, audio_bytes: bytes, mime_type: str, filename: str) -> ProviderRawResult:
        del filename  # Gemini consume bytes + mime_type directamente en memoria
        client, types = self._get_client_and_types()
        prompt = build_voice_system_prompt()

        try:
            if types is not None:
                audio_part = types.Part.from_bytes(data=audio_bytes, mime_type=mime_type)
                config = types.GenerateContentConfig(
                    response_mime_type="application/json",
                    response_json_schema=AIModelProposal.model_json_schema(),
                    temperature=0.0,
                )
            else:
                # Fallback mínimo solo para entornos de pruebas unitarias sin SDK instalado
                audio_part = {"inline_data": {"data": audio_bytes, "mime_type": mime_type}}
                config = {
                    "response_mime_type": "application/json",
                    "response_json_schema": AIModelProposal.model_json_schema(),
                    "temperature": 0.0,
                }

            response = client.models.generate_content(
                model=self.model,
                contents=[prompt, audio_part],
                config=config,
            )
        except TimeoutError as exc:
            raise ProviderTimeoutError("gemini", self._timeout_sec) from exc
        except Exception as exc:
            if _is_quota_error(exc):
                raise ProviderQuotaExceededError("gemini", _extract_retry_after(str(exc))) from exc
            msg = str(exc)
            # Nunca reflejar claves en mensajes de error
            if self._api_key and self._api_key in msg:
                msg = msg.replace(self._api_key, "[REDACTED]")
            raise ProviderUpstreamError("gemini", msg[:220]) from exc

        raw_text = getattr(response, "text", None) or ""
        return ProviderRawResult(raw_json=raw_text.strip(), model=self.model, transcript_hint=None)
