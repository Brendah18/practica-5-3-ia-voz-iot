"""
Pruebas unitarias y funcionales del Servicio Auxiliar de Voz IA (Práctica 5.3).

Cubre:
- Contrato Pydantic estricto (extra="forbid", catálogo 01–13, duración acotada).
- Guardrails deterministas: sinónimos, ruido/silencio, negaciones, órdenes ambiguas,
  instrucciones múltiples y códigos desconocidos.
- Adaptadores Gemini (`Part.from_bytes`, `generate_content`, `response_mime_type`) y
  Groq (`audio.transcriptions.create`, `chat.completions.create`, `json_object`).
- Manejo de cuotas gratuitas HTTP 429 sin pasar a pago, rate limiter local,
  autenticación Bearer 401, validación de MIME 415, tamaño > 2 MB (413) y duración > 8 s (400).
- Confirmación de que POST /voice/interpret SIEMPRE responde `ejecutado=False`.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from voice_service.config import OFFICIAL_CATALOG_MAP, VoiceServiceSettings
from voice_service.main import create_voice_app
from voice_service.providers.base import ProviderQuotaExceededError, ProviderRawResult, VoiceAIProvider
from voice_service.providers.gemini_provider import GeminiVoiceProvider
from voice_service.providers.groq_provider import GroqVoiceProvider
from voice_service.schemas import AIModelProposal
from voice_service.validator import validate_ai_proposal


# ==============================================================================
# 1. PRUEBAS DE ESQUEMA PYDANTIC ESTRICTO Y CATÁLOGO REAL (01–13)
# ==============================================================================
def test_pydantic_accepts_all_13_official_catalog_codes() -> None:
    for code in OFFICIAL_CATALOG_MAP:
        dur = 0 if code == "DETENER" else 1500
        model = AIModelProposal.model_validate(
            {
                "valido": True,
                "transcripcion": f"comando {code.lower()}",
                "codigo": code,
                "duracion_ms": dur,
            }
        )
        assert model.valido is True
        assert model.codigo == code
        assert model.duracion_ms == dur


def test_pydantic_forbids_extra_fields_and_unknown_codes() -> None:
    # Intento de inyección de campo extra (ruta/url/ejecutar)
    with pytest.raises(ValidationError):
        AIModelProposal.model_validate(
            {
                "valido": True,
                "transcripcion": "avanza",
                "codigo": "ADELANTE",
                "duracion_ms": 1500,
                "ruta": "/api/control/movimiento",
            }
        )

    # Código fuera del catálogo oficial
    with pytest.raises(ValidationError):
        AIModelProposal.model_validate(
            {
                "valido": True,
                "transcripcion": "vuela",
                "codigo": "VOLAR",
                "duracion_ms": 1500,
            }
        )

    # Duración fuera de rango (> 5000 ms)
    with pytest.raises(ValidationError):
        AIModelProposal.model_validate(
            {
                "valido": True,
                "transcripcion": "avanza mucho",
                "codigo": "ADELANTE",
                "duracion_ms": 20000,
            }
        )


# ==============================================================================
# 2. PRUEBAS DE GUARDRAILS DETERMINISTAS (SINÓNIMOS, RUIDO, NEGACIONES, AMBIGÜEDAD, MÚLTIPLES)
# ==============================================================================
@pytest.mark.parametrize(
    "transcript,code,expected_id",
    [
        ("avanza hacia adelante dos segundos", "ADELANTE", 1),
        ("avanza un poco", "ADELANTE", 1),
        ("ve para adelante", "ADELANTE", 1),
        ("retrocede en reversa", "ATRAS", 2),
        ("muévete hacia atrás", "ATRAS", 2),
        ("ve para atrás", "ATRAS", 2),
        ("gira a la izquierda", "GIRAR_IZQUIERDA", 3),
        ("gira para la izquierda", "GIRAR_IZQUIERDA", 3),
        ("dobla a la derecha tres segundos", "GIRAR_DERECHA", 4),
        ("mueve la cabina a la izquierda", "MOVER_IZQUIERDA", 5),
        ("desplaza la cabina a la derecha", "MOVER_DERECHA", 6),
        ("levanta la pala", "SUBIR_BRAZO", 7),
        ("baja el brazo por favor", "BAJAR_BRAZO", 8),
        ("baja la cuchara", "BAJAR_BRAZO", 8),
        ("enciende la luz", "LUZ_LED", 9),
        ("activa el sonido", "ACTIVAR_SONIDO", 10),
        ("silencia la bocina", "DESACTIVAR_SONIDO", 11),
        ("cambia velocidad en control remoto", "CONTROL_REMOTO", 12),
        ("alto detente ahora", "DETENER", 13),
        ("detén todos los movimientos", "DETENER", 13),
    ],
)
def test_validator_accepts_synonyms_and_maps_real_catalog_ids(
    transcript: str, code: str, expected_id: int
) -> None:
    raw = json.dumps(
        {
            "valido": True,
            "transcripcion": transcript,
            "codigo": code,
            "duracion_ms": 0 if code == "DETENER" else 1500,
        },
        ensure_ascii=False,
    )
    res = validate_ai_proposal(raw)
    assert res.valido is True
    assert res.codigo == code
    assert res.id_comando == expected_id
    if code == "DETENER":
        assert res.duracion_ms == 0
    else:
        assert 500 <= (res.duracion_ms or 0) <= 5000


@pytest.mark.parametrize(
    "transcript,llm_code",
    [
        ("no avances", "ADELANTE"),
        ("no vayas hacia atrás", "ATRAS"),
        ("nunca gires a la izquierda", "GIRAR_IZQUIERDA"),
        ("no te detengas", "DETENER"),
        ("sin prender la luz", "LUZ_LED"),
        ("deja de avanzar", "ADELANTE"),
    ],
)
def test_validator_rejects_negations_even_if_llm_marked_valid(transcript: str, llm_code: str) -> None:
    raw = json.dumps(
        {"valido": True, "transcripcion": transcript, "codigo": llm_code, "duracion_ms": 1500},
        ensure_ascii=False,
    )
    res = validate_ai_proposal(raw)
    assert res.valido is False
    assert res.codigo is None
    assert res.id_comando is None
    assert "negación" in res.motivo.lower()


@pytest.mark.parametrize(
    "transcript,llm_code",
    [
        ("avanza y gira a la derecha", "ADELANTE"),
        ("sube el brazo y luego baja el brazo", "SUBIR_BRAZO"),
        ("enciende la luz y activa el sonido", "LUZ_LED"),
        ("ve adelante o atrás", "ADELANTE"),
        ("primero retrocede luego gira a la izquierda", "ATRAS"),
    ],
)
def test_validator_rejects_multiple_instructions(transcript: str, llm_code: str) -> None:
    raw = json.dumps(
        {"valido": True, "transcripcion": transcript, "codigo": llm_code, "duracion_ms": 1500},
        ensure_ascii=False,
    )
    res = validate_ai_proposal(raw)
    assert res.valido is False
    assert res.codigo is None


@pytest.mark.parametrize(
    "transcript",
    [
        "",
        "   ",
        "...",
        "eh",
        "hola",
        "haz algo bonito",
        "muévete un poco por ahí",
        "gira",
        "el brazo",
        "sonido",
        "qué hora es",
    ],
)
def test_validator_rejects_silence_noise_and_ambiguity(transcript: str) -> None:
    raw = json.dumps(
        {"valido": True, "transcripcion": transcript, "codigo": "ADELANTE", "duracion_ms": 1500},
        ensure_ascii=False,
    )
    res = validate_ai_proposal(raw)
    assert res.valido is False
    assert res.codigo is None


def test_validator_rejects_corrupt_json_and_clamps_spoken_duration() -> None:
    bad = validate_ai_proposal("no es json { roto", fallback_transcript="avanza")
    assert bad.valido is False
    assert bad.codigo is None
    assert "json inválido" in bad.motivo.lower()

    # Duración hablada de 30 s se acota al máximo seguro 5000 ms
    long_raw = json.dumps(
        {"valido": True, "transcripcion": "avanza 30 segundos", "codigo": "ADELANTE", "duracion_ms": 2000}
    )
    clamped = validate_ai_proposal(long_raw)
    assert clamped.valido is True
    assert clamped.duracion_ms == 5000


# ==============================================================================
# 3. PRUEBAS DE ADAPTADORES GEMINI Y GROQ (CON CLIENTES SIMULADOS / MOCKS)
# ==============================================================================
def test_gemini_adapter_calls_generate_content_with_json_and_handles_429() -> None:
    captured: Dict[str, Any] = {}

    class FakeModels:
        def generate_content(self, *, model: str, contents: List[Any], config: Any) -> Any:
            captured["model"] = model
            captured["contents"] = contents
            captured["config"] = config
            return SimpleNamespace(
                text='{"valido":true,"transcripcion":"avanza dos segundos","codigo":"ADELANTE","duracion_ms":2000}'
            )

    fake_client = SimpleNamespace(models=FakeModels())
    provider = GeminiVoiceProvider(api_key="", model="gemini-3.5-flash-lite", client=fake_client)
    res = provider.interpret_audio(b"RIFF....WAVE" + b"\x00" * 512, "audio/wav", "test.wav")

    assert captured["model"] == "gemini-3.5-flash-lite"
    assert len(captured["contents"]) == 2
    cfg = captured["config"]
    mime = cfg.get("response_mime_type") if isinstance(cfg, dict) else getattr(cfg, "response_mime_type", None)
    assert mime == "application/json"
    assert '"ADELANTE"' in res.raw_json

    # Simulación de cuota gratuita agotada (429 RESOURCE_EXHAUSTED)
    class QuotaFailModels:
        def generate_content(self, **kwargs: Any) -> Any:
            del kwargs
            raise RuntimeError("429 RESOURCE_EXHAUSTED: Quota exceeded. Retry in 25s.")

    quota_provider = GeminiVoiceProvider(
        api_key="", model="gemini-3.5-flash-lite", client=SimpleNamespace(models=QuotaFailModels())
    )
    with pytest.raises(ProviderQuotaExceededError) as exc_info:
        quota_provider.interpret_audio(b"\x01" * 512, "audio/webm", "clip.webm")
    assert exc_info.value.status_code == 429
    assert exc_info.value.retry_after == 25


def test_groq_adapter_runs_whisper_then_json_chat_and_handles_429() -> None:
    calls: Dict[str, Any] = {}

    class FakeTranscriptions:
        def create(self, **kwargs: Any) -> Any:
            calls["whisper"] = kwargs
            return SimpleNamespace(text="sube el brazo dos segundos")

    class FakeCompletions:
        def create(self, **kwargs: Any) -> Any:
            calls["llm"] = kwargs
            msg = SimpleNamespace(
                content='{"valido":true,"transcripcion":"sube el brazo dos segundos","codigo":"SUBIR_BRAZO","duracion_ms":2000}'
            )
            return SimpleNamespace(choices=[SimpleNamespace(message=msg)])

    fake_client = SimpleNamespace(
        audio=SimpleNamespace(transcriptions=FakeTranscriptions()),
        chat=SimpleNamespace(completions=FakeCompletions()),
    )
    provider = GroqVoiceProvider(
        api_key="",
        whisper_model="whisper-large-v3-turbo",
        llm_model="openai/gpt-oss-20b",
        client=fake_client,
    )
    res = provider.interpret_audio(b"\x1a\x45\xdf\xa3" + b"\x00" * 512, "audio/webm", "voz.webm")

    assert calls["whisper"]["model"] == "whisper-large-v3-turbo"
    assert calls["llm"]["model"] == "openai/gpt-oss-20b"
    assert calls["llm"]["response_format"] == {"type": "json_object"}
    assert res.transcript_hint == "sube el brazo dos segundos"
    assert '"SUBIR_BRAZO"' in res.raw_json

    # Simulación de RateLimitError 429 en Groq
    class FakeRateLimitError(Exception):
        status_code = 429
        response = SimpleNamespace(headers={"retry-after": "18"})

    class FailingTranscriptions:
        def create(self, **kwargs: Any) -> Any:
            del kwargs
            raise FakeRateLimitError("Rate limit reached")

    quota_client = SimpleNamespace(
        audio=SimpleNamespace(transcriptions=FailingTranscriptions()),
        chat=SimpleNamespace(completions=FakeCompletions()),
    )
    quota_provider = GroqVoiceProvider(api_key="", client=quota_client)
    with pytest.raises(ProviderQuotaExceededError) as exc_info:
        quota_provider.interpret_audio(b"\x01" * 512, "audio/webm", "clip.webm")
    assert exc_info.value.status_code == 429
    assert exc_info.value.retry_after == 18


# ==============================================================================
# 4. PRUEBAS FUNCIONALES DEL ENDPOINT ÚNICO POST /voice/interpret Y SEGURIDAD HTTP
# ==============================================================================
class StubProvider(VoiceAIProvider):
    def __init__(self, name: str, raw_json: str, raise_exc: Exception | None = None) -> None:
        self.name = name
        self.model = f"stub-{name}"
        self._raw_json = raw_json
        self._raise_exc = raise_exc

    def is_configured(self) -> bool:
        return True

    def interpret_audio(self, audio_bytes: bytes, mime_type: str, filename: str) -> ProviderRawResult:
        del audio_bytes, mime_type, filename
        if self._raise_exc:
            raise self._raise_exc
        return ProviderRawResult(raw_json=self._raw_json, model=self.model)


def _build_test_client(
    gemini_json: str = '{"valido":true,"transcripcion":"avanza dos segundos","codigo":"ADELANTE","duracion_ms":2000}',
    groq_json: str = '{"valido":true,"transcripcion":"sube el brazo","codigo":"SUBIR_BRAZO","duracion_ms":1500}',
    gemini_exc: Exception | None = None,
    rate_limit_requests: int = 10,
) -> TestClient:
    settings = VoiceServiceSettings(
        auth_required=True,
        verify_token_online=False,
        voice_service_token="test_voice_bearer_secret_12345",
        rate_limit_requests=rate_limit_requests,
        rate_limit_window_sec=60,
        gemini_api_key="NEVER_LEAK_THIS_KEY",
        groq_api_key="NEVER_LEAK_GROQ_KEY",
    )
    app = create_voice_app(
        settings=settings,
        providers_override={
            "gemini": StubProvider("gemini", gemini_json, gemini_exc),
            "groq": StubProvider("groq", groq_json),
        },
    )
    return TestClient(app)


def test_health_does_not_leak_secrets() -> None:
    client = _build_test_client()
    preflight = client.options(
        "/health",
        headers={
            "Origin": "https://brendah18.github.io",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers.get("access-control-allow-private-network") == "true"

    resp = client.get(
        "/health",
        headers={
            "Origin": "https://brendah18.github.io",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert resp.status_code == 200
    assert resp.headers.get("access-control-allow-private-network") == "true"
    body = resp.text
    assert "NEVER_LEAK" not in body
    data = resp.json()
    assert data["ejecuta_movimientos"] is False
    assert data["almacena_audio"] is False
    assert data["catalogo_total"] == 13


def test_interpret_requires_bearer_auth_and_never_executes() -> None:
    client = _build_test_client()
    audio_bytes = b"\x1a\x45\xdf\xa3" + b"\x00" * 600

    # Sin token -> 401
    unauth = client.post(
        "/voice/interpret",
        files={"audio": ("cmd.webm", audio_bytes, "audio/webm")},
        data={"provider": "gemini", "duration_ms": "1800"},
    )
    assert unauth.status_code == 401

    # Token con formato real del backend de 21 APIs -> 200 y ejecutado=False
    auth_headers = {"Authorization": "Bearer tk_usr_2_0123456789abcdef"}
    ok_gemini = client.post(
        "/voice/interpret",
        headers=auth_headers,
        files={"audio": ("cmd.webm", audio_bytes, "audio/webm;codecs=opus")},
        data={"provider": "gemini", "duration_ms": "1800"},
    )
    assert ok_gemini.status_code == 200
    data = ok_gemini.json()
    assert data["valido"] is True
    assert data["codigo"] == "ADELANTE"
    assert data["id_comando"] == 1
    assert data["duracion_ms"] == 2000
    assert data["ejecutado"] is False
    assert data["proveedor"] == "gemini"

    # Selección de Groq -> 200
    ok_groq = client.post(
        "/voice/interpret",
        headers=auth_headers,
        files={"audio": ("cmd.webm", audio_bytes, "audio/webm")},
        data={"provider": "groq", "duration_ms": "1500"},
    )
    assert ok_groq.status_code == 200
    gdata = ok_groq.json()
    assert gdata["valido"] is True
    assert gdata["codigo"] == "SUBIR_BRAZO"
    assert gdata["id_comando"] == 7
    assert gdata["ejecutado"] is False
    assert gdata["proveedor"] == "groq"


def test_interpret_enforces_mime_size_duration_quota_and_rate_limit() -> None:
    client = _build_test_client(rate_limit_requests=6)
    headers = {"Authorization": "Bearer test_voice_bearer_secret_12345"}

    # 1. Archivo > 2 MB -> 413
    too_big = b"\x00" * (2 * 1024 * 1024 + 50)
    r_big = client.post(
        "/voice/interpret",
        headers=headers,
        files={"audio": ("big.webm", too_big, "audio/webm")},
        data={"provider": "gemini", "duration_ms": "2000"},
    )
    assert r_big.status_code == 413

    # 2. Duración > 8000 ms -> 400
    r_dur = client.post(
        "/voice/interpret",
        headers=headers,
        files={"audio": ("long.webm", b"\x00" * 600, "audio/webm")},
        data={"provider": "gemini", "duration_ms": "9500"},
    )
    assert r_dur.status_code == 400

    # 3. MIME prohibido -> 415
    r_mime = client.post(
        "/voice/interpret",
        headers=headers,
        files={"audio": ("hack.png", b"\x89PNG" + b"\x00" * 600, "image/png")},
        data={"provider": "gemini", "duration_ms": "1200"},
    )
    assert r_mime.status_code == 415

    # 4. Cuota 429 del proveedor (sin pasar a pago)
    quota_client = _build_test_client(gemini_exc=ProviderQuotaExceededError("gemini", retry_after=45))
    r_429 = quota_client.post(
        "/voice/interpret",
        headers=headers,
        files={"audio": ("ok.webm", b"\x00" * 600, "audio/webm")},
        data={"provider": "gemini", "duration_ms": "1200"},
    )
    assert r_429.status_code == 429
    assert r_429.headers.get("retry-after") == "45"

    # 5. Rate limiter local (límite de 2 peticiones -> 3ra devuelve 429)
    rl_client = _build_test_client(rate_limit_requests=2)
    for _ in range(2):
        res = rl_client.post(
            "/voice/interpret",
            headers=headers,
            files={"audio": ("ok.webm", b"\x00" * 600, "audio/webm")},
            data={"provider": "gemini", "duration_ms": "1200"},
        )
        assert res.status_code == 200
    res_blocked = rl_client.post(
        "/voice/interpret",
        headers=headers,
        files={"audio": ("ok.webm", b"\x00" * 600, "audio/webm")},
        data={"provider": "gemini", "duration_ms": "1200"},
    )
    assert res_blocked.status_code == 429
