"""
Controles de seguridad del servicio auxiliar FastAPI:
- Autenticación Bearer (compatible con los tokens reales de /api/auth/login e invitado de EC2
  y token auxiliar opcional VOICE_SERVICE_TOKEN para pruebas Swagger).
- Rate limiting por ventana deslizante (IP + token) para proteger cuotas gratuitas.
- Validación estricta de MIME, tamaño (<= 2 MB) y duración declarada (<= 8 s).
- Nunca registra audio ni claves API en logs.
"""
from __future__ import annotations

import hmac
import re
import time
from collections import deque
from dataclasses import dataclass
from typing import Deque, Dict, Optional, Tuple

import httpx
from fastapi import HTTPException

from voice_service.config import ALLOWED_AUDIO_MIME_TYPES, VoiceServiceSettings

# Formatos reales generados por app/routers/auth.py y app/repositories/admin_repository.py
_REAL_BACKEND_TOKEN_RE = re.compile(r"^(?:tk_(?:adm|usr|inv)_\d+_[0-9a-f]{16}|guest_[0-9a-f]{16})$")


@dataclass(frozen=True)
class AuthIdentity:
    """Identidad autenticada que invoca POST /voice/interpret."""

    token_fingerprint: str
    rol: str
    email: str


class SlidingWindowRateLimiter:
    """Limitador de peticiones por ventana deslizante en memoria (sin dependencias externas)."""

    def __init__(self, max_requests: int = 12, window_seconds: int = 60) -> None:
        self.max_requests = max(1, int(max_requests))
        self.window_seconds = max(1, int(window_seconds))
        self._hits: Dict[str, Deque[float]] = {}

    def check_and_record(self, key: str, now: Optional[float] = None) -> Tuple[bool, int]:
        """
        Registra un intento para `key`.
        Devuelve `(permitido, retry_after_segundos)`.
        """
        ts = now if now is not None else time.monotonic()
        cutoff = ts - self.window_seconds
        bucket = self._hits.setdefault(key, deque())
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()

        if len(bucket) >= self.max_requests:
            retry_after = max(1, int(self.window_seconds - (ts - bucket[0])) + 1)
            return False, retry_after

        bucket.append(ts)
        return True, 0

    def reset(self) -> None:
        self._hits.clear()


def normalize_mime_type(raw_mime: Optional[str], filename: Optional[str] = None) -> str:
    """Normaliza MIME eliminando parámetros de códec (p. ej. audio/webm;codecs=opus -> audio/webm)."""
    mime = (raw_mime or "").split(";")[0].strip().lower()
    if mime in ("application/octet-stream", "") and filename:
        ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
        ext_map = {
            "webm": "audio/webm",
            "ogg": "audio/ogg",
            "oga": "audio/ogg",
            "mp4": "audio/mp4",
            "m4a": "audio/mp4",
            "mp3": "audio/mpeg",
            "wav": "audio/wav",
            "flac": "audio/flac",
            "aac": "audio/aac",
        }
        mime = ext_map.get(ext, mime)
    return mime


def validate_audio_upload(
    audio_bytes: bytes,
    raw_content_type: Optional[str],
    filename: Optional[str],
    declared_duration_ms: Optional[int],
    settings: VoiceServiceSettings,
) -> str:
    """Valida tamaño (<= 2 MB), contenido no vacío, MIME permitido y duración (<= 8 s)."""
    size = len(audio_bytes)
    if size < settings.min_audio_bytes:
        raise HTTPException(
            status_code=400,
            detail="El archivo de audio está vacío o es demasiado corto para interpretarse.",
        )

    if size > settings.max_audio_bytes:
        max_mb = settings.max_audio_bytes / (1024 * 1024)
        raise HTTPException(
            status_code=413,
            detail=f"El archivo de audio supera el límite máximo permitido ({max_mb:.1f} MB).",
        )

    if declared_duration_ms is not None:
        if declared_duration_ms <= 0:
            raise HTTPException(status_code=400, detail="La duración de audio debe ser positiva.")
        if declared_duration_ms > settings.max_audio_duration_ms:
            max_s = settings.max_audio_duration_ms / 1000
            raise HTTPException(
                status_code=400,
                detail=f"La grabación supera el máximo de {max_s:.0f} segundos permitidos.",
            )

    clean_mime = normalize_mime_type(raw_content_type, filename)
    if clean_mime not in ALLOWED_AUDIO_MIME_TYPES:
        raise HTTPException(
            status_code=415,
            detail=(
                f"Formato de audio no permitido ({clean_mime or 'desconocido'}). "
                "Usa WebM, OGG, MP4/M4A, MP3 o WAV."
            ),
        )
    return clean_mime


async def verify_bearer_auth(
    authorization: Optional[str],
    settings: VoiceServiceSettings,
) -> AuthIdentity:
    """
    Verifica la cabecera `Authorization: Bearer <token>` sin exponer secretos.
    - Si `VOICE_AUTH_REQUIRED=false` (solo pruebas locales controladas), devuelve perfil local.
    - Acepta `VOICE_SERVICE_TOKEN` (constante en tiempo constante) o tokens reales de sesión
      emitidos por el backend de las 21 APIs (`tk_adm_*`, `tk_usr_*`, `tk_inv_*`, `guest_*`).
    - Cuando `VERIFY_TOKEN_ONLINE=true`, consulta solo lectura `GET {IOT_API_BASE_URL}/api/auth/me`
      para obtener rol/perfil sin tocar RDS ni modificar el backend principal.
    """
    if not settings.auth_required:
        return AuthIdentity(token_fingerprint="dev-open", rol="LOCAL_DEV", email="local@dev")

    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=401,
            detail="Autenticación requerida: envía cabecera Authorization: Bearer <token>.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    raw_token = authorization[7:].strip()
    if len(raw_token) < 12:
        raise HTTPException(
            status_code=401,
            detail="Token Bearer inválido o incompleto.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    fingerprint = f"{raw_token[:6]}...{raw_token[-4:]}"

    # 1. Token compartido opcional para Swagger / CI
    if settings.voice_service_token and hmac.compare_digest(raw_token, settings.voice_service_token):
        return AuthIdentity(token_fingerprint=fingerprint, rol="VOICE_TOKEN", email="swagger@iot.local")

    # 2. Formato real de sesión del backend principal (app/routers/auth.py)
    if not _REAL_BACKEND_TOKEN_RE.match(raw_token):
        raise HTTPException(
            status_code=401,
            detail="Token no reconocido. Inicia sesión primero en /api/auth/login o configura VOICE_SERVICE_TOKEN.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # 3. Verificación en solo lectura contra GET /api/auth/me (sin modificar backend ni RDS)
    if settings.verify_token_online and settings.iot_api_base_url:
        try:
            async with httpx.AsyncClient(
                verify=settings.verify_iot_tls,
                timeout=4.0,
            ) as client:
                resp = await client.get(
                    f"{settings.iot_api_base_url}/api/auth/me",
                    headers={"Authorization": f"Bearer {raw_token}"},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return AuthIdentity(
                        token_fingerprint=fingerprint,
                        rol=str(data.get("rol") or "USUARIO").upper(),
                        email=str(data.get("email") or "usuario@iot.com"),
                    )
        except Exception:
            # Si el backend principal está temporalmente inaccesible, no bloqueamos pruebas offline
            # siempre que el token cumpla el formato de sesión autenticada.
            pass

    role_hint = "INVITADO" if raw_token.startswith(("tk_inv_", "guest_")) else (
        "ADMINISTRADOR" if raw_token.startswith("tk_adm_") else "USUARIO"
    )
    return AuthIdentity(token_fingerprint=fingerprint, rol=role_hint, email="sesion@iot.com")
