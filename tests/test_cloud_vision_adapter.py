"""Unit tests for AI Cloud Vision Adapter (Task AI-08)
Tests online provider integration (Gemini / OpenAI / Claude) and fallback behavior.
"""

import httpx
import pytest
from backend.config import settings
from backend.routers import composer
from backend.services.ai_provider_service import (
    AIProviderService,
    default_ai_provider_service,
    SYSTEM_PROMPT
)


def test_ai_provider_service_initialization(monkeypatch):
    monkeypatch.setattr(settings, "AI_PROVIDER", "gemini")
    monkeypatch.setattr(settings, "AI_MODEL", "gemini-configured")
    monkeypatch.setattr(settings, "AI_API_KEY", "test-key")
    monkeypatch.setattr(settings, "AI_BASE_URL", "https://ai.example.invalid/v1beta")
    monkeypatch.setattr(settings, "AI_TIMEOUT", 180.0)
    service = AIProviderService()
    assert service.is_configured()
    assert (service.provider, service.model, service.base_url, service.timeout) == (
        "gemini", "gemini-configured", "https://ai.example.invalid/v1beta", 180.0,
    )


def test_provider_requires_explicit_model(monkeypatch):
    monkeypatch.setattr(settings, "AI_MODEL", "")
    monkeypatch.setattr(settings, "AI_API_KEY", "test-key")
    assert not AIProviderService().is_configured()


def test_copilot_digitization_and_figures_share_gemini_configuration(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "AI_PROVIDER", "gemini")
    monkeypatch.setattr(settings, "AI_MODEL", "configured-model")
    monkeypatch.setattr(settings, "AI_BASE_URL", "https://ai.example.invalid/tenant/v1beta")
    monkeypatch.setattr(settings, "AI_API_KEY", "shared-test-key")
    monkeypatch.setattr(settings, "AI_TEMPERATURE", 0.25)
    monkeypatch.setattr(settings, "AI_MAX_TOKENS", 4321)
    ai = AIProviderService()
    monkeypatch.setattr(composer, "default_ai_provider_service", ai)
    pdf = tmp_path / "sample.pdf"
    pdf.write_bytes(b"%PDF-1.7 test")
    figure = tmp_path / "figure.png"
    figure.write_bytes(b"image test")
    calls = []

    def reply(client, url, *, headers, json):
        calls.append((url, headers, json))
        texts = ("Kết quả từ cấu hình dùng chung.", '{"questions":[{"stem":"Tính 3+4."}]}',
                 r"\begin{tikzpicture}\end{tikzpicture}")
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [
            {"text": "internal", "thought": True}, {"text": texts[len(calls) - 1]},
        ]}}]})

    monkeypatch.setattr(httpx.Client, "post", reply)
    response = composer.build_copilot_response(composer.ChatRequest(message="Giải thích định lý Rolle."))
    assert response.reply == "Kết quả từ cấu hình dùng chung."
    questions, _ = ai.digitize_exam(pdf_path=pdf)
    assert questions[0]["stem"] == "Tính 3+4."
    assert ai.convert_figure_to_latex(figure) == r"\begin{tikzpicture}\end{tikzpicture}"
    assert len(calls) == 3
    for url, headers, payload in calls:
        assert url == "https://ai.example.invalid/tenant/v1beta/models/configured-model:generateContent"
        assert headers["x-goog-api-key"] == "shared-test-key"
        assert payload["generationConfig"]["temperature"] == 0.25
        assert payload["generationConfig"]["maxOutputTokens"] == 4321
    assert calls[1][2]["contents"][0]["parts"][1]["inlineData"]["mimeType"] == "application/pdf"
    assert calls[2][2]["contents"][0]["parts"][1]["inlineData"]["mimeType"] == "image/png"


def test_system_prompt_contains_2025_standards():
    """Ensures AI prompt strictly guides Circular 32 and Decision 764."""
    assert "Thông tư 32/2018/TT-BGDĐT" in SYSTEM_PROMPT
    assert "Quyết định 764/QĐ-BGDĐT" in SYSTEM_PROMPT
    assert "SINGLE_CHOICE" in SYSTEM_PROMPT
    assert "TRUE_FALSE_GROUP" in SYSTEM_PROMPT
    assert "SHORT_ANSWER" in SYSTEM_PROMPT
    assert "LaTeX" in SYSTEM_PROMPT or "KaTeX" in SYSTEM_PROMPT


def test_ai_provider_parse_json_result():
    """Tests parsing and sanitization of LLM JSON response."""
    raw_markdown = '''```json
    {
      "exam_metadata": {"title": "Đề Khảo sát 2025"},
      "questions": [
        {
          "id": 1,
          "item_format": "SINGLE_CHOICE",
          "stem": "Cho hàm số $y = f(x)$.",
          "options": [
            {"label": "A", "content": "1", "is_correct": true},
            {"label": "B", "content": "2", "is_correct": false}
          ],
          "cognitive_level": "RECOGNITION"
        },
        {
          "id": 2,
          "item_format": "TRUE_FALSE_GROUP",
          "stem": "Cho tứ diện ABCD.",
          "sub_statements": [
            {"label": "a", "content": "Mệnh đề A", "is_true": true},
            {"label": "b", "content": "Mệnh đề B", "is_true": false}
          ],
          "cognitive_level": "COMPREHENSION"
        }
      ]
    }
    ```'''
    questions, avg_conf = default_ai_provider_service._parse_json_result(raw_markdown)
    assert len(questions) == 2
    assert questions[0]["item_format"] == "SINGLE_CHOICE"
    assert questions[0]["options"][0]["is_correct"] is True
    assert questions[1]["item_format"] == "TRUE_FALSE_GROUP"
    assert len(questions[1]["sub_statements"]) == 2
    assert avg_conf >= 80.0


def test_ai_provider_digitize_exam_when_unconfigured():
    """Verifies that digitize_exam raises ValueError with helpful message when unconfigured."""
    import pytest
    service = AIProviderService()
    service.api_key = ""
    with pytest.raises(ValueError, match="Chưa cấu hình API Key"):
        service.digitize_exam("dummy_path.pdf")
