"""
Guardrails deterministas de validación semántica y de catálogo sobre la propuesta de IA.

Principio de defensa en profundidad:
Aunque Gemini o Groq devuelvan JSON sintácticamente válido, este validador audita
la transcripción y el JSON para rechazar:
1. Silencio, ruido o texto sin contenido accionable.
2. Negaciones explícitas ("no avances", "no gires", "no te detengas", "sin prender luz").
3. Instrucciones múltiples o compuestas ("avanza y gira a la derecha", "sube luego baja").
4. Órdenes ambiguas o incompletas ("haz algo", "muévete", "gira" sin lado, "brazo" sin dirección).
5. Códigos fuera del catálogo oficial (01..13) o duraciones fuera del rango acotado (500..5000 ms).
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Set, Tuple

from pydantic import ValidationError

from voice_service.config import OFFICIAL_CATALOG_MAP
from voice_service.schemas import AIModelProposal

MIN_SIMULATED_MS = 500
MAX_SIMULATED_MS = 5000
DEFAULT_SIMULATED_MS = 1500

# Palabras de relleno / cortesía que por sí solas no son una instrucción
_FILLER_ONLY = {
    "", "eh", "em", "emm", "mm", "mmm", "ah", "hola", "buenos dias", "buenas tardes",
    "buenas noches", "gracias", "ok", "okay", "si", "listo", "prueba", "probando",
    "uno dos tres", "hola mundo", "silencio", "ruido",
}

# Patrones de negación (rechazo estricto; nunca convertir "no avances" en ADELANTE ni en DETENER)
_NEGATION_PATTERNS = (
    re.compile(r"\bno\s+(?:te\s+|me\s+|lo\s+|la\s+)?(?:avances?|avanzar|retrocedas?|retroceder|vayas?|ir|gires?|girar|muevas?|mover|subas?|subir|levantes?|levantar|bajes?|bajar|enciendas?|encender|prendas?|prender|apagues?|apagar|actives?|activar|desactives?|desactivar|silencies?|pares?|parar|detengas?|detener|frenes?|frenar|hagas?|ejecutes?|cambies?|desplaces?)\b"),
    re.compile(r"\b(?:nunca|jamas|tampoco|evita|evitar|prohibido|ni\s+se\s+te\s+ocurra)\b"),
    re.compile(r"\bsin\s+(?:avanzar|retroceder|girar|mover|subir|bajar|encender|prender|apagar|activar|desactivar|detener|parar|sonar)\b"),
    re.compile(r"\bno\s+(?:adelante|atras|izquierda|derecha|luz|sonido|brazo|stop|alto)\b"),
    re.compile(r"\bdeja\s+de\s+(?:avanzar|retroceder|girar|mover|subir|bajar|sonar)\b"),
)

# Patrones de encadenamiento o disyunción de múltiples instrucciones
_MULTI_CONNECTOR_PATTERNS = (
    re.compile(r"\b(?:y\s+luego|y\s+despues|y\s+tambien|y\s+entonces|despues\s+de|luego\s+|despues\s+|primero\s+.+\s+luego|primero\s+.+\s+despues)\b"),
)

# Patrones de ambigüedad / vaguedad (NOTA: "un poco" sí es válido si acompaña una orden concreta como "avanza un poco")
_AMBIGUOUS_PATTERNS = (
    re.compile(r"\b(?:haz\s+algo|hace\s+algo|algo\s+bonito|lo\s+que\s+quieras|como\s+tu\s+quieras|por\s+ahi|para\s+alla|hacia\s+alla|cualquier\s+cosa|sorprendeme)\b"),
    re.compile(r"\b(?:que\s+hora|como\s+estas|quien\s+eres|que\s+puedes\s+hacer|cuenta\s+un\s+chiste)\b"),
)

# Detectores de intenciones individuales para detectar instrucciones múltiples en una misma frase
_INTENT_SIGNATURES: List[Tuple[str, re.Pattern[str]]] = [
    ("ADELANTE", re.compile(r"\b(?:adelante|avanza|avanzar|avanza\w*|frente|hacia\s+adelante|para\s+adelante|pa\s*delante)\b")),
    ("ATRAS", re.compile(r"\b(?:atras|retrocede|retroceder|reversa|hacia\s+atras|para\s+atras|pa\s*tras)\b")),
    ("GIRAR_IZQUIERDA", re.compile(r"\b(?:gira|girar|dobla|doblar|vuelta|voltea|voltear)\b.*\bizquierda\b|\bizquierda\b.*\b(?:gira|girar|dobla|vuelta)\b|^(?:a\s+la\s+|hacia\s+la\s+|para\s+la\s+)?izquierda(?:\s+por\s+favor)?$")),
    ("GIRAR_DERECHA", re.compile(r"\b(?:gira|girar|dobla|doblar|vuelta|voltea|voltear)\b.*\bderecha\b|\bderecha\b.*\b(?:gira|girar|dobla|vuelta)\b|^(?:a\s+la\s+|hacia\s+la\s+|para\s+la\s+)?derecha(?:\s+por\s+favor)?$")),
    ("MOVER_IZQUIERDA", re.compile(r"\b(?:mueve|mover|cabina|torreta|desplaza|desplazar)\b.*\bizquierda\b|\bizquierda\b.*\b(?:cabina|torreta)\b")),
    ("MOVER_DERECHA", re.compile(r"\b(?:mueve|mover|cabina|torreta|desplaza|desplazar)\b.*\bderecha\b|\bderecha\b.*\b(?:cabina|torreta)\b")),
    ("SUBIR_BRAZO", re.compile(r"\b(?:sube|subir|levanta|levantar|eleva|elevar|arriba)\b.*\b(?:brazo|pala|cuchara|palanca|grua)\b|\b(?:brazo|pala|cuchara|palanca)\b.*\b(?:arriba|sube|subir)\b")),
    ("BAJAR_BRAZO", re.compile(r"\b(?:baja|bajar|desciende|descender|abajo)\b.*\b(?:brazo|pala|cuchara|palanca|grua)\b|\b(?:brazo|pala|cuchara|palanca)\b.*\b(?:abajo|baja|bajar)\b")),
    ("LUZ_LED", re.compile(r"\b(?:luz|luces|led|faro|faros|iluminacion)\b")),
    ("ACTIVAR_SONIDO", re.compile(r"\b(?:activa|activar|enciende|encender|prende|prender|pon|poner)\b.*\b(?:sonido|audio|bocina|claxon|musica)\b|\bsonido\s+(?:on|encendido|activado)\b")),
    ("DESACTIVAR_SONIDO", re.compile(r"\b(?:desactiva|desactivar|apaga|apagar|quita|quitar|calla|silencia|silenciar|mutea|mutear)\b.*\b(?:sonido|audio|bocina|claxon|musica)?\b|\bsilencio\s+sonido\b|\bsonido\s+(?:off|apagado|desactivado)\b")),
    ("CONTROL_REMOTO", re.compile(r"\b(?:control\s+remoto|velocidad|modo\s+remoto|cambia\w*\s+velocidad|sube\s+velocidad|baja\s+velocidad)\b")),
    # "para" solo cuenta como DETENER si NO es la preposición ("para atrás", "para adelante", "para la izquierda")
    ("DETENER", re.compile(r"\b(?:detente|detener|deten|parada\s+general|parar|pare|alto|stop|frena|frenar|quieto)\b|\bpara(?!\s+(?:adelante|atras|arriba|abajo|la\b|el\b|alla|aca|frente|izquierda|derecha))\b")),
]

# Detección de duración explícita hablada ("por 10 segundos", "3 segundos", "2000 milisegundos")
_DURATION_SECONDS_RE = re.compile(r"\b(\d+(?:[.,]\d+)?)\s*(?:segundos?|segs?|s)\b")
_DURATION_MS_RE = re.compile(r"\b(\d+)\s*(?:milisegundos?|ms)\b")
_WORD_NUMBERS = {
    "medio": 0.5,
    "un": 1.0,
    "uno": 1.0,
    "una": 1.0,
    "dos": 2.0,
    "tres": 3.0,
    "cuatro": 4.0,
    "cinco": 5.0,
    "seis": 6.0,
    "siete": 7.0,
    "ocho": 8.0,
    "nueve": 9.0,
    "diez": 10.0,
    "quince": 15.0,
    "veinte": 20.0,
    "treinta": 30.0,
}
_DURATION_WORD_SEC_RE = re.compile(
    r"\b(" + "|".join(_WORD_NUMBERS.keys()) + r")\s+segundos?\b"
)


def normalize_text(text: str) -> str:
    """Normaliza acentos, signos y espacios para análisis determinista."""
    raw = (text or "").strip().lower()
    decomposed = unicodedata.normalize("NFD", raw)
    no_accents = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    cleaned = re.sub(r"[^a-z0-9\s.,]", " ", no_accents)
    return re.sub(r"\s+", " ", cleaned).strip()


def extract_json_object(raw_text: str) -> Dict[str, Any]:
    """
    Extrae y parsea estrictamente un objeto JSON de la salida del modelo.
    Rechaza texto no JSON, arreglos o bloques corruptos.
    """
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("La IA devolvió una respuesta vacía.")

    # Limpia posibles bloques markdown ```json ... ```
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
        text = text.strip()

    parsed = json.loads(text)
    if not isinstance(parsed, dict):
        raise ValueError("La propuesta de la IA debe ser un objeto JSON.")
    return parsed


def detect_spoken_intents(normalized_transcript: str) -> Set[str]:
    """Identifica cuántos comandos distintos del catálogo aparecen en la transcripción."""
    matched: Set[str] = set()
    for code, pattern in _INTENT_SIGNATURES:
        if pattern.search(normalized_transcript):
            # Evitar falso positivo de DESACTIVAR_SONIDO si solo dijo "apaga la luz"
            if code == "DESACTIVAR_SONIDO" and "luz" in normalized_transcript and not re.search(
                r"\b(?:sonido|audio|bocina|claxon|silencia|silenciar|mutea)\b", normalized_transcript
            ):
                continue
            # Evitar falso positivo de SUBIR_BRAZO/BAJAR_BRAZO si habló de velocidad
            if code in ("SUBIR_BRAZO", "BAJAR_BRAZO") and "velocidad" in normalized_transcript and "brazo" not in normalized_transcript:
                continue
            matched.add(code)
    return matched


def extract_explicit_spoken_duration_ms(normalized_transcript: str) -> Optional[int]:
    """Extrae una duración hablada explícita en ms si el usuario la mencionó."""
    m_ms = _DURATION_MS_RE.search(normalized_transcript)
    if m_ms:
        return int(m_ms.group(1))
    m_sec = _DURATION_SECONDS_RE.search(normalized_transcript)
    if m_sec:
        val = float(m_sec.group(1).replace(",", "."))
        return int(round(val * 1000))
    m_word = _DURATION_WORD_SEC_RE.search(normalized_transcript)
    if m_word:
        return int(round(_WORD_NUMBERS[m_word.group(1)] * 1000))
    return None


def _is_underspecified_command(norm: str) -> Optional[str]:
    """Rechaza verbos incompletos que requieren dirección o acción concreta."""
    if re.search(r"\b(?:gira|girar|dobla|doblar|vuelta)\b", norm) and not re.search(r"\b(?:izquierda|derecha)\b", norm):
        return "Orden ambigua: especifica dirección (izquierda o derecha)."
    if re.search(r"\b(?:mueve|mover|muevete|cabina|torreta)\b", norm) and not re.search(
        r"\b(?:izquierda|derecha|adelante|atras|brazo|pala|cuchara)\b", norm
    ):
        return "Orden ambigua: especifica hacia dónde mover."
    if re.search(r"\b(?:brazo|pala|cuchara|palanca)\b", norm) and not re.search(
        r"\b(?:sube|subir|levanta|levantar|eleva|elevar|arriba|baja|bajar|desciende|descender|abajo)\b", norm
    ):
        return "Orden ambigua: indica si deseas subir o bajar el brazo."
    if re.search(r"\b(?:sonido|audio|bocina)\b", norm) and not re.search(
        r"\b(?:activa|activar|enciende|encender|prende|prender|pon|poner|on|desactiva|desactivar|apaga|apagar|quita|quitar|silencia|silenciar|off)\b",
        norm,
    ):
        return "Orden ambigua: indica si deseas activar o desactivar el sonido."
    return None


@dataclass(frozen=True)
class ValidatedProposal:
    """Resultado final validado por Pydantic + guardrails deterministas."""

    valido: bool
    transcripcion: str
    codigo: Optional[str]
    duracion_ms: Optional[int]
    id_comando: Optional[int]
    motivo: str


def validate_ai_proposal(
    raw_json_text: str,
    fallback_transcript: Optional[str] = None,
) -> ValidatedProposal:
    """
    Aplica validación en 2 capas:
    1. Parseo JSON + validación Pydantic estricta (`AIModelProposal`, `extra="forbid"`).
    2. Guardrails deterministas sobre la transcripción y los límites de seguridad.
    """
    try:
        payload = extract_json_object(raw_json_text)
    except Exception as exc:
        return ValidatedProposal(
            valido=False,
            transcripcion=(fallback_transcript or "").strip(),
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo=f"JSON inválido devuelto por el proveedor IA: {exc}",
        )

    # Si el proveedor Whisper ya entregó transcripción y el LLM la dejó vacía, la preservamos
    if fallback_transcript and not str(payload.get("transcripcion") or "").strip():
        payload["transcripcion"] = fallback_transcript.strip()

    try:
        proposal = AIModelProposal.model_validate(payload)
    except ValidationError as exc:
        first_err = exc.errors()[0].get("msg", "Esquema inválido") if exc.errors() else "Esquema inválido"
        return ValidatedProposal(
            valido=False,
            transcripcion=str(payload.get("transcripcion") or fallback_transcript or "").strip()[:320],
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo=f"Propuesta rechazada por esquema estricto Pydantic: {first_err}",
        )

    transcript = proposal.transcripcion.strip()
    norm = normalize_text(transcript)
    alnum_only = re.sub(r"[^a-z0-9]", "", norm)

    # 1. Silencio o texto vacío / solo puntuación / solo muletillas
    if not norm or norm in _FILLER_ONLY or len(alnum_only) < 2:
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo="Rechazado: silencio, ruido o audio sin instrucción reconocible.",
        )

    # 2. Negaciones explícitas (incluso si el LLM propuso valido=True por error)
    for neg_re in _NEGATION_PATTERNS:
        if neg_re.search(norm):
            return ValidatedProposal(
                valido=False,
                transcripcion=transcript,
                codigo=None,
                duracion_ms=None,
                id_comando=None,
                motivo="Rechazado por seguridad: se detectó una negación explícita.",
            )

    # 3. Instrucciones múltiples / compuestas
    intents = detect_spoken_intents(norm)
    if len(intents) >= 2:
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo=(
                "Rechazado por seguridad: se detectaron múltiples órdenes en una sola frase "
                f"({', '.join(sorted(intents))}). Solo se permite 1 comando por propuesta."
            ),
        )

    for multi_re in _MULTI_CONNECTOR_PATTERNS:
        if multi_re.search(norm):
            return ValidatedProposal(
                valido=False,
                transcripcion=transcript,
                codigo=None,
                duracion_ms=None,
                id_comando=None,
                motivo="Rechazado por seguridad: instrucción secuencial o compuesta no permitida.",
            )

    # Disyunción ("adelante o atrás", "izquierda o derecha")
    if re.search(r"\b(?:izquierda\s+o\s+derecha|derecha\s+o\s+izquierda|adelante\s+o\s+atras|atras\s+o\s+adelante|sube\s+o\s+baja|subir\s+o\s+bajar)\b", norm):
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo="Rechazado por seguridad: orden disyuntiva ambigua.",
        )

    # 4. Ambigüedad / vaguedad
    for amb_re in _AMBIGUOUS_PATTERNS:
        if amb_re.search(norm):
            return ValidatedProposal(
                valido=False,
                transcripcion=transcript,
                codigo=None,
                duracion_ms=None,
                id_comando=None,
                motivo="Rechazado: instrucción ambigua o fuera del dominio del vehículo IoT.",
            )

    underspec_reason = _is_underspecified_command(norm)
    if underspec_reason:
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo=underspec_reason,
        )

    # 5. Si el propio modelo marcó valido=False, respetamos el rechazo
    if not proposal.valido or proposal.codigo is None:
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo="La IA determinó que la frase no corresponde a un comando válido del catálogo.",
        )

    # 6. Verificar catálogo oficial permitido (01..13)
    id_comando = OFFICIAL_CATALOG_MAP.get(proposal.codigo)
    if id_comando is None:
        return ValidatedProposal(
            valido=False,
            transcripcion=transcript,
            codigo=None,
            duracion_ms=None,
            id_comando=None,
            motivo=f"Código desconocido fuera del catálogo RDS: {proposal.codigo}",
        )

    # 7. Acotar duración simulada segura (500..5000 ms; 0 para DETENER)
    spoken_ms = extract_explicit_spoken_duration_ms(norm)
    if proposal.codigo == "DETENER":
        safe_duration_ms = 0
    else:
        raw_duration = spoken_ms if spoken_ms is not None else (proposal.duracion_ms or DEFAULT_SIMULATED_MS)
        safe_duration_ms = max(MIN_SIMULATED_MS, min(MAX_SIMULATED_MS, int(raw_duration)))

    return ValidatedProposal(
        valido=True,
        transcripcion=transcript,
        codigo=proposal.codigo,
        duracion_ms=safe_duration_ms,
        id_comando=id_comando,
        motivo=f"Propuesta válida pendiente de confirmación humana ({id_comando:02d} · {proposal.codigo}).",
    )
