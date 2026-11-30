import os
import shutil
from io import BytesIO
from pathlib import Path

import pytest
from factories import authenticated_client
from PIL import Image, ImageDraw, ImageFont

from backend.main import app


@pytest.mark.parametrize("extension", ["png", "pdf"])
def test_vietnamese_offline_digitize(extension, monkeypatch):
    if not shutil.which(os.environ.get("TESSERACT_CMD", "tesseract")):
        pytest.skip("Tesseract and its Vietnamese language data are required")

    from backend.services.ai_provider_service import default_ai_provider_service

    def unexpected_cloud(*args, **kwargs):
        pytest.fail("Local digitization contacted the configured cloud provider")

    monkeypatch.setattr(default_ai_provider_service, "api_key", "configured-for-test")
    monkeypatch.setattr(default_ai_provider_service, "digitize_exam", unexpected_cloud)
    font = Path(__file__).resolve().parents[1] / "frontend/static/fonts/cmu-serif/cmu-serif-500-roman.ttf"
    paper = Image.new("RGB", (1500, 1050), "white")
    ImageDraw.Draw(paper).multiline_text(
        (100, 70),
        "\n".join([
            "ĐỀ KIỂM TRA TOÁN", "PHẦN I. Trắc nghiệm",
            "Câu 1. Đạo hàm của hàm số nào dưới đây bằng 2?",
            "A. Hàm số không đổi", "B. Hàm số bậc nhất", "C. Hàm số bậc hai", "D. Hàm số bậc ba",
            "BẢNG ĐÁP ÁN", "1. B",
        ]),
        font=ImageFont.truetype(font, 44), fill="black", spacing=20,
    )
    with BytesIO() as file:
        paper.save(file, format=extension.upper())
        content = file.getvalue()
    client = authenticated_client(app)
    response = client.post(
        "/api/v1/digitize/upload", files={"file": (f"de.{extension}", content)},
        data={"pipeline_mode": "local"},
    )
    assert response.status_code == 202, response.text
    result = client.get(f"/api/v1/digitize/jobs/{response.json()['job_id']}").json()
    assert result["status"] == "EXTRACTED", result
    assert result["ai_provider"] == "local_fallback"
    question, = result["extracted_questions"]
    assert "Đạo hàm" in question["stem"], question
    assert [option["label"] for option in question["options"] if option["is_correct"]] == ["B"]


def test_unstructured_file_has_no_fabricated_questions():
    client = authenticated_client(app)
    response = client.post("/api/v1/upload", files={"file": ("not-an-exam.txt", b"No exam here.")})
    assert response.status_code == 201, response.text
    accepted = response.json()
    assert accepted["status"] == "PENDING" and accepted["questions_count"] == 0
    job = client.get(f"/api/v1/digitize/jobs/{accepted['job_id']}").json()
    assert job["status"] == "FAILED" and job["extracted_questions"] == []
