"""
Configuración centralizada del servicio auxiliar de voz IA (solo lado servidor).
Lee claves y parámetros únicamente desde variables de entorno / archivo .env.
NUNCA incluye secretos reales en el código fuente.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, FrozenSet, List

from dotenv import load_dotenv

# Carga opcional de .env dentro de voice_service/ (ignorado por Git)
_SERVICE_DIR = Path(__file__).resolve().parent
load_dotenv(_SERVICE_DIR / ".env")


# Catálogo oficial real verificado en Amazon RDS (vehiculo_service.py -> GET /api/vehiculos/1/comandos)
OFFICIAL_CATALOG_MAP: Dict[str, int] = {
    "ADELANTE": 1,
    "ATRAS": 2,
    "GIRAR_IZQUIERDA": 3,
    "GIRAR_DERECHA": 4,
    "MOVER_IZQUIERDA": 5,
    "MOVER_DERECHA": 6,
    "SUBIR_BRAZO": 7,
    "BAJAR_BRAZO": 8,
    "LUZ_LED": 9,
    "ACTIVAR_SONIDO": 10,
    "DESACTIVAR_SONIDO": 11,
    "CONTROL_REMOTO": 12,
    "DETENER": 13,
}

OFFICIAL_CATALOG_DESCRIPTIONS: Dict[str, str] = {
    "ADELANTE": "01 · Desplazamiento hacia adelante (orugas)",
    "ATRAS": "02 · Desplazamiento hacia atrás / reversa",
    "GIRAR_IZQUIERDA": "03 · Giro del vehículo hacia la izquierda",
    "GIRAR_DERECHA": "04 · Giro del vehículo hacia la derecha",
    "MOVER_IZQUIERDA": "05 · Movimiento/rotación de cabina hacia la izquierda",
    "MOVER_DERECHA": "06 · Movimiento/rotación de cabina hacia la derecha",
    "SUBIR_BRAZO": "07 · Subir brazo / elevar pala o palanca",
    "BAJAR_BRAZO": "08 · Bajar brazo / descender pala o palanca",
    "LUZ_LED": "09 · Encender o apagar luz / LED del vehículo",
    "ACTIVAR_SONIDO": "10 · Activar sonido / encender audio o bocina",
    "DESACTIVAR_SONIDO": "11 · Desactivar sonido / silenciar audio",
    "CONTROL_REMOTO": "12 · Cambiar velocidad / modo control remoto",
    "DETENER": "13 · Detener por completo / paro inmediato (STOP)",
}

ALLOWED_AUDIO_MIME_TYPES: FrozenSet[str] = frozenset({
    "audio/webm",
    "audio/ogg",
    "audio/mp4",
    "audio/x-m4a",
    "audio/m4a",
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/flac",
    "audio/aac",
})


def _parse_csv(raw: str, default: List[str]) -> List[str]:
    items = [item.strip() for item in (raw or "").split(",") if item.strip()]
    return items or default


@dataclass(frozen=True)
class VoiceServiceSettings:
    """Parámetros inmutables del servicio auxiliar FastAPI."""

    host: str = field(default_factory=lambda: os.getenv("VOICE_HOST", "0.0.0.0"))
    port: int = field(default_factory=lambda: int(os.getenv("VOICE_PORT", "8001")))

    # URL del backend principal (21 APIs en EC2) solo para validar perfil /api/auth/me (GET solo lectura)
    iot_api_base_url: str = field(
        default_factory=lambda: os.getenv("IOT_API_BASE_URL", "https://52.4.170.82:8000").rstrip("/")
    )
    verify_iot_tls: bool = field(
        default_factory=lambda: os.getenv("VERIFY_IOT_TLS", "false").strip().lower() == "true"
    )

    # Orígenes autorizados por CORS (GitHub Pages + desarrollo local)
    cors_origins: List[str] = field(
        default_factory=lambda: _parse_csv(
            os.getenv("CORS_ORIGINS", ""),
            [
                "https://brendah18.github.io",
                "http://127.0.0.1:8080",
                "http://localhost:8080",
                "http://127.0.0.1:5500",
                "http://localhost:5500",
            ],
        )
    )

    # Autenticación del servicio auxiliar:
    # - Acepta tokens reales emitidos por /api/auth/login (tk_adm_*, tk_usr_*, tk_inv_*)
    #   o /api/invitado/solicitar-prueba (guest_*)
    # - Opcionalmente acepta una clave compartida VOICE_SERVICE_TOKEN para pruebas Swagger
    auth_required: bool = field(
        default_factory=lambda: os.getenv("VOICE_AUTH_REQUIRED", "true").strip().lower() != "false"
    )
    voice_service_token: str = field(
        default_factory=lambda: os.getenv("VOICE_SERVICE_TOKEN", "").strip()
    )
    verify_token_online: bool = field(
        default_factory=lambda: os.getenv("VERIFY_TOKEN_ONLINE", "true").strip().lower() == "true"
    )

    # Límites estrictos de audio y seguridad
    max_audio_bytes: int = field(
        default_factory=lambda: int(os.getenv("MAX_AUDIO_BYTES", str(2 * 1024 * 1024)))
    )  # 2 MB
    min_audio_bytes: int = field(
        default_factory=lambda: int(os.getenv("MIN_AUDIO_BYTES", "256"))
    )
    max_audio_duration_ms: int = field(
        default_factory=lambda: int(os.getenv("MAX_AUDIO_DURATION_MS", "8000"))
    )  # 8 s
    min_command_duration_ms: int = field(
        default_factory=lambda: int(os.getenv("MIN_COMMAND_DURATION_MS", "500"))
    )
    max_command_duration_ms: int = field(
        default_factory=lambda: int(os.getenv("MAX_COMMAND_DURATION_MS", "5000"))
    )
    default_command_duration_ms: int = field(
        default_factory=lambda: int(os.getenv("DEFAULT_COMMAND_DURATION_MS", "1500"))
    )

    # Rate limiting local para proteger cuotas gratuitas (sliding window)
    rate_limit_requests: int = field(
        default_factory=lambda: int(os.getenv("RATE_LIMIT_REQUESTS", "12"))
    )
    rate_limit_window_sec: int = field(
        default_factory=lambda: int(os.getenv("RATE_LIMIT_WINDOW_SEC", "60"))
    )

    # Timeout hacia proveedores de IA (segundos)
    provider_timeout_sec: float = field(
        default_factory=lambda: float(os.getenv("PROVIDER_TIMEOUT_SEC", "20.0"))
    )

    # Proveedor por defecto y modelos actuales configurables por .env (sin facturación)
    default_provider: str = field(
        default_factory=lambda: os.getenv("DEFAULT_AI_PROVIDER", "gemini").strip().lower()
    )
    gemini_api_key: str = field(
        default_factory=lambda: os.getenv("GEMINI_API_KEY", "").strip()
    )
    # Modelo actual verificado en docs oficiales de Google AI Studio (soporta audio + JSON en capa gratuita)
    gemini_model: str = field(
        default_factory=lambda: os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
    )
    groq_api_key: str = field(
        default_factory=lambda: os.getenv("GROQ_API_KEY", "").strip()
    )
    groq_whisper_model: str = field(
        default_factory=lambda: (
            os.getenv("GROQ_STT_MODEL")
            or os.getenv("GROQ_WHISPER_MODEL")
            or "whisper-large-v3-turbo"
        ).strip()
    )
    # Modelo de producción actual verificado en Groq Console Free Tier con soporte JSON
    groq_llm_model: str = field(
        default_factory=lambda: (
            os.getenv("GROQ_CHAT_MODEL")
            or os.getenv("GROQ_LLM_MODEL")
            or "openai/gpt-oss-20b"
        ).strip()
    )

    # Privacidad: NO almacenar audio en disco por defecto
    store_audio_default: bool = False


def load_settings() -> VoiceServiceSettings:
    """Construye una instancia fresca de configuración leyendo el entorno actual."""
    return VoiceServiceSettings()
