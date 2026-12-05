"""
Esquemas Pydantic estrictos para el contrato de IA de voz (Práctica 5.3).

Reglas de seguridad:
- `AIModelProposal` usa `extra="forbid"`: rechaza cualquier campo inventado por el LLM
  (rutas, URLs, parámetros SQL o acciones no autorizadas).
- `codigo` solo puede pertenecer al catálogo oficial real de 13 comandos en Amazon RDS
  (01..12 + 13 DETENER) o ser `None` cuando `valido=False`.
- `duracion_ms` siempre está acotada en el rango simulado seguro (500..5000 ms, o 0 para DETENER).
- `VoiceInterpretResponse` devuelve explícitamente los 4 campos exigidos
  (`valido`, `transcripcion`, `codigo`, `duracion_ms`) más trazabilidad no ejecutable (`ejecutado=False`).
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from voice_service.config import OFFICIAL_CATALOG_MAP

AllowedCommandCode = Literal[
    "ADELANTE",
    "ATRAS",
    "GIRAR_IZQUIERDA",
    "GIRAR_DERECHA",
    "MOVER_IZQUIERDA",
    "MOVER_DERECHA",
    "SUBIR_BRAZO",
    "BAJAR_BRAZO",
    "LUZ_LED",
    "ACTIVAR_SONIDO",
    "DESACTIVAR_SONIDO",
    "CONTROL_REMOTO",
    "DETENER",
]

ProviderName = Literal["gemini", "groq"]
_ID_TO_CODE = {cmd_id: code for code, cmd_id in OFFICIAL_CATALOG_MAP.items()}


class AIModelProposal(BaseModel):
    """
    Esquema estricto para validar el JSON crudo devuelto por Gemini o Groq.
    Bloquea propiedades adicionales (`extra="forbid"`), tipos erróneos y códigos desconocidos.
    """

    model_config = ConfigDict(extra="forbid", strict=False, str_strip_whitespace=True)

    valido: bool = Field(
        ...,
        description="True solo si existe una única orden clara, afirmativa y dentro del catálogo.",
    )
    transcripcion: str = Field(
        default="",
        max_length=320,
        description="Transcripción literal de lo escuchado en español.",
    )
    codigo: Optional[AllowedCommandCode] = Field(
        default=None,
        description="Código oficial exacto del catálogo RDS (01..13) o null si valido=false.",
    )
    duracion_ms: Optional[int] = Field(
        default=None,
        ge=0,
        le=5000,
        description="Duración simulada acotada en milisegundos (500..5000; 0 para DETENER; null si inválido).",
    )

    @field_validator("codigo", mode="before")
    @classmethod
    def normalize_codigo(cls, value: object) -> object:
        if value is None or value == "":
            return None
        if isinstance(value, bool):
            raise ValueError("El campo 'codigo' no puede ser booleano.")
        if isinstance(value, int) and value in _ID_TO_CODE:
            return _ID_TO_CODE[value]
        if not isinstance(value, str):
            raise ValueError("El campo 'codigo' debe ser texto del catálogo o null.")
        normalized = value.strip().upper().replace(" ", "_").replace("-", "_")
        if normalized in ("NULL", "NONE", "INVALIDO", "NINGUNO"):
            return None
        if normalized.isdigit() and int(normalized) in _ID_TO_CODE:
            return _ID_TO_CODE[int(normalized)]
        if normalized not in OFFICIAL_CATALOG_MAP:
            raise ValueError(f"Código fuera del catálogo permitido: {normalized!r}")
        return normalized

    @field_validator("duracion_ms", mode="before")
    @classmethod
    def coerce_duration(cls, value: object) -> object:
        if value is None or value == "":
            return None
        if isinstance(value, bool):
            raise ValueError("duracion_ms no puede ser booleano.")
        if isinstance(value, (int, float)):
            return int(round(value))
        raise ValueError("duracion_ms debe ser un entero o null.")

    @model_validator(mode="after")
    def validate_consistency(self) -> "AIModelProposal":
        if not self.valido:
            self.codigo = None
            self.duracion_ms = None
            return self

        if self.codigo is None:
            raise ValueError("Si valido=true, 'codigo' es obligatorio y debe pertenecer al catálogo.")

        if self.codigo == "DETENER":
            self.duracion_ms = 0
        else:
            if self.duracion_ms is None:
                self.duracion_ms = 1500
            elif self.duracion_ms < 500 or self.duracion_ms > 5000:
                raise ValueError("duracion_ms fuera del rango seguro (500..5000 ms).")
        return self


class VoiceInterpretResponse(BaseModel):
    """
    Respuesta HTTP oficial de POST /voice/interpret.
    Garantiza que la IA únicamente PROPONE y NUNCA ejecuta movimientos.
    """

    model_config = ConfigDict(extra="forbid")

    valido: bool
    transcripcion: str
    codigo: Optional[AllowedCommandCode] = None
    duracion_ms: Optional[int] = Field(default=None, ge=0, le=5000)

    # Trazabilidad y metadatos seguros (no alteran los 4 campos principales)
    id_comando: Optional[int] = Field(default=None, ge=1, le=13)
    motivo: str = Field(..., max_length=240)
    proveedor: ProviderName
    modelo: str
    latencia_ms: int = Field(..., ge=0)
    propuesta_id: str
    ejecutado: Literal[False] = False


class VoiceHealthResponse(BaseModel):
    """Estado de disponibilidad del servicio auxiliar y sus proveedores configurados."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["online"] = "online"
    servicio: str = "Servicio Auxiliar Voz IA — Práctica 5.3"
    endpoint_unico: str = "POST /voice/interpret"
    ejecuta_movimientos: Literal[False] = False
    almacena_audio: Literal[False] = False
    max_audio_bytes: int
    max_audio_duration_ms: int
    catalogo_total: int = 13
    proveedores: dict[str, dict[str, object]]
