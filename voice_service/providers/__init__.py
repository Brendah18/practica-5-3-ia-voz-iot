"""Adaptadores intercambiables de IA multimodal (Gemini y Groq) bajo principio DIP/OCP."""
from voice_service.providers.base import (
    ProviderError,
    ProviderNotConfiguredError,
    ProviderQuotaExceededError,
    ProviderRawResult,
    ProviderTimeoutError,
    ProviderUpstreamError,
    VoiceAIProvider,
)
from voice_service.providers.gemini_provider import GeminiVoiceProvider
from voice_service.providers.groq_provider import GroqVoiceProvider

__all__ = [
    "VoiceAIProvider",
    "ProviderRawResult",
    "ProviderError",
    "ProviderNotConfiguredError",
    "ProviderQuotaExceededError",
    "ProviderTimeoutError",
    "ProviderUpstreamError",
    "GeminiVoiceProvider",
    "GroqVoiceProvider",
]
