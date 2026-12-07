"""
Interfaz abstracta y prompt unificado para proveedores de IA de voz (SOLID: DIP / OCP).
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Optional

from voice_service.config import OFFICIAL_CATALOG_DESCRIPTIONS


class ProviderError(Exception):
    """Error base de proveedor IA."""

    def __init__(self, message: str, status_code: int = 502, retry_after: Optional[int] = None) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.retry_after = retry_after


class ProviderNotConfiguredError(ProviderError):
    """Falta la API key en .env del servidor."""

    def __init__(self, provider: str, env_var: str) -> None:
        super().__init__(
            f"El proveedor '{provider}' no está configurado en el servidor (define {env_var} en .env).",
            status_code=503,
        )


class ProviderQuotaExceededError(ProviderError):
    """Error HTTP 429 / RESOURCE_EXHAUSTED en plan gratuito (nunca pasa a facturación)."""

    def __init__(self, provider: str, retry_after: Optional[int] = None) -> None:
        wait_hint = f" Intenta nuevamente en ~{retry_after} s." if retry_after else " Espera unos segundos o cambia al otro proveedor gratuito."
        super().__init__(
            f"Cuota gratuita alcanzada en {provider} (HTTP 429). No se activó facturación.{wait_hint}",
            status_code=429,
            retry_after=retry_after or 30,
        )


class ProviderTimeoutError(ProviderError):
    """El proveedor externo superó el tiempo límite configurado."""

    def __init__(self, provider: str, timeout_sec: float) -> None:
        super().__init__(
            f"Tiempo de espera agotado ({timeout_sec:.0f}s) consultando a {provider}.",
            status_code=504,
        )


class ProviderUpstreamError(ProviderError):
    """Error de comunicación o fallo externo del proveedor."""

    def __init__(self, provider: str, detail: str) -> None:
        super().__init__(f"Error del proveedor {provider}: {detail}", status_code=502)


@dataclass(frozen=True)
class ProviderRawResult:
    """Salida cruda del proveedor antes de los guardrails de Pydantic y validator.py."""

    raw_json: str
    model: str
    transcript_hint: Optional[str] = None


def build_voice_system_prompt() -> str:
    """Construye el prompt estricto usando el catálogo real de 13 comandos de Amazon RDS."""
    catalog_lines = "\n".join(
        f'- "{code}": {desc}' for code, desc in OFFICIAL_CATALOG_DESCRIPTIONS.items()
    )
    allowed_names = ", ".join(f'"{c}"' for c in OFFICIAL_CATALOG_DESCRIPTIONS.keys())
    return (
        "Eres un intérprete de comandos de voz en español para una excavadora IoT en laboratorio.\n"
        "TU ÚNICA FUNCIÓN ES PROPONER UN OBJETO JSON ESTRICTO. NUNCA ejecutes acciones ni generes rutas/URLs.\n\n"
        "CATÁLOGO OFICIAL PERMITIDO (exactamente 13 nombres de código reales):\n"
        f"{catalog_lines}\n\n"
        "SINÓNIMOS NATURALES VÁLIDOS EN ESPAÑOL (acepta frases cortas y coloquiales):\n"
        '- ADELANTE: "adelante", "avanza", "avanza un poco", "ve hacia adelante", "para adelante", "al frente"\n'
        '- ATRAS: "atrás", "retrocede", "reversa", "muévete hacia atrás", "ve para atrás", "hacia atrás"\n'
        '- GIRAR_IZQUIERDA: "gira a la izquierda", "dobla a la izquierda", "vuelta a la izquierda", "a la izquierda"\n'
        '- GIRAR_DERECHA: "gira a la derecha", "dobla a la derecha", "vuelta a la derecha", "a la derecha"\n'
        '- MOVER_IZQUIERDA: "mueve la cabina a la izquierda", "cabina izquierda", "mover izquierda", "torreta izquierda"\n'
        '- MOVER_DERECHA: "mueve la cabina a la derecha", "cabina derecha", "mover derecha", "torreta derecha"\n'
        '- SUBIR_BRAZO: "sube el brazo", "levanta el brazo", "levanta la pala", "sube la cuchara", "brazo arriba"\n'
        '- BAJAR_BRAZO: "baja el brazo", "baja la pala", "baja la cuchara", "desciende el brazo", "brazo abajo"\n'
        '- LUZ_LED: "enciende la luz", "prende la luz", "apaga la luz", "luz led", "luces", "faros"\n'
        '- ACTIVAR_SONIDO: "activa el sonido", "enciende el sonido", "prende la bocina", "pon sonido", "activar audio"\n'
        '- DESACTIVAR_SONIDO: "desactiva el sonido", "apaga el sonido", "silencia", "quita el sonido", "mutea"\n'
        '- CONTROL_REMOTO: "control remoto", "cambia la velocidad", "velocidad", "modo remoto"\n'
        '- DETENER: "detente", "para", "alto", "stop", "frena", "detén todo", "detén todos los movimientos", "parada general"\n\n'
        "REGLAS ESTRICTAS:\n"
        "1. Devuelve EXCLUSIVAMENTE un objeto JSON con exactamente 4 claves:\n"
        '   "valido" (boolean), "transcripcion" (string), "codigo" (string EXACTO del catálogo o null), "duracion_ms" (integer 500..5000, 0 para DETENER, o null si valido=false).\n'
        f'2. El campo "codigo" DEBE ser el NOMBRE EN MAYÚSCULAS ({allowed_names}), NUNCA un número como "01" ni un texto inventado.\n'
        "3. NO agregues ninguna otra clave fuera de esas 4.\n"
        "4. Si hay silencio, ruido ininteligible o conversación ajena al vehículo -> valido=false, codigo=null, duracion_ms=null.\n"
        "5. Si hay NEGACIÓN ('no avances', 'no gires', 'nunca prendas luz', 'no te detengas') -> valido=false, codigo=null, duracion_ms=null.\n"
        "6. Si hay MÚLTIPLES ÓRDENES ('avanza y gira', 'sube el brazo luego baja', 'adelante o atrás') -> valido=false, codigo=null, duracion_ms=null.\n"
        "7. Si es AMBIGUA o INCOMPLETA ('haz algo', 'muévete' sin dirección, 'gira' sin lado, 'brazo' sin dirección) -> valido=false, codigo=null, duracion_ms=null.\n"
        "8. Si menciona duración ('dos segundos', '3 s'), conviértela a milisegundos acotada entre 500 y 5000. Si no menciona duración, usa 1500 (o 0 si codigo='DETENER').\n"
    )


class VoiceAIProvider(ABC):
    """Contrato común para los adaptadores Gemini y Groq."""

    name: str
    model: str

    @abstractmethod
    def is_configured(self) -> bool:
        """Indica si el proveedor tiene su API key configurada en entorno."""

    @abstractmethod
    def interpret_audio(self, audio_bytes: bytes, mime_type: str, filename: str) -> ProviderRawResult:
        """Procesa bytes de audio en memoria (sin guardar en disco) y devuelve JSON crudo."""
