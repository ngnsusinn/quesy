from uuid import uuid4

import pytest

from fastapi.testclient import TestClient

from backend.main import app
from backend.routers import digitize
from backend.services import ai_provider_service


def sign_in(client):
    result = client.post("/api/v1/auth/register", json={
        "email": f"digitize-{uuid4().hex}@example.invalid",
        "password": "test-password",
        "full_name": "Giáo viên kiểm thử",
    })
    assert result.status_code == 201, result.text
    return {"Authorization": f"Bearer {result.json()['access_token']}"}


def test_digitize_review_saves_only_selected_questions(tmp_path, monkeypatch):
    monkeypatch.setattr(digitize, "STORAGE_UPLOADS_DIR", tmp_path)
    source = (
        "Câu 1: Tổng của 2 và 2 là bao nhiêu?\nA. 3\nB. 4\nC. 5\nD. 6\n"
        "Câu 2: Tổng của 3 và 3 là bao nhiêu?\nA. 5\nB. 6\nC. 7\nD. 8\n"
        "BẢNG ĐÁP ÁN: 1.B | 2.B\n"
    ).encode()
    with TestClient(app) as client:
        owner, other = sign_in(client), sign_in(client)
        upload = client.post("/api/v1/digitize/upload", headers=owner, files={
            "file": ("Đề kiểm tra.txt", source, "text/plain"),
        })
        assert upload.status_code == 202, upload.text
        job = upload.json()["job_id"]
        base = f"/api/v1/digitize/jobs/{job}"
        review = client.get(base, headers=owner)
        assert review.json()["status"] == "EXTRACTED"
        questions = review.json()["extracted_questions"]
        assert len(questions) == 2
        assert client.get(base + "/preview", headers=owner).content == source
        assert client.get(base, headers=other).status_code == 404
        assert client.get(base + "/preview", headers=other).status_code == 404
        assert client.post(base + "/commit", headers=other, json={"questions": [questions[1]]}).status_code == 404
        assert client.post(base + "/commit", headers=owner, json={"questions": []}).status_code == 400

        bad_true_false = {
            "stem": "Thiếu xác nhận",
            "item_format": "TRUE_FALSE_GROUP",
            "sub_statements": [{"label": label, "content": "Một mệnh đề"} for label in "abcd"],
        }
        assert client.post(base + "/commit", headers=owner, json={"questions": [bad_true_false]}).status_code == 422
        assert client.get(base, headers=owner).json()["status"] == "EXTRACTED"

        reviewed = {**questions[1], "stem": f"Tính bán kính của mặt cầu trong không gian Oxyz. {uuid4().hex}"}
        committed = client.post(base + "/commit", headers=owner, json={"questions": [reviewed]})
        assert committed.status_code == 200, committed.text
        assert committed.json()["committed_count"] == 1
        assert committed.json()["unclassified_count"] == 0
        item_id = committed.json()["question_ids"][0]
        saved = client.get(f"/api/v1/questions/{item_id}", headers=owner).json()
        assert saved["stem"] == reviewed["stem"]
        assert saved["learning_outcome_code"] == "TOAN12.HH.04"
        inventory = client.get("/api/v1/matrices/bank-inventory", headers=owner, params={
            "subject_id": "TOAN", "grade_id": "GRADE_12",
        }).json()["inventory"]
        assert inventory[saved["problem_archetype_id"]][saved["item_format"]][saved["cognitive_level"]] >= 1
        assert client.post(base + "/commit", headers=owner, json={"questions": [reviewed]}).status_code == 409
        assert client.get(base, headers=owner).json()["status"] == "COMPLETED"


@pytest.mark.parametrize("second_page", ["unreadable", "truncated"])
def test_digitize_keeps_drafts_and_continues_to_later_images(tmp_path, monkeypatch, second_page):
    monkeypatch.setattr(digitize, "STORAGE_UPLOADS_DIR", tmp_path)
    ai = ai_provider_service.default_ai_provider_service
    monkeypatch.setattr(ai, "api_key", "test-key")
    monkeypatch.setattr(ai, "model", "test-model")
    prompts = []

    def generate_reply(client, service, messages, **kwargs):
        blocks = messages[-1]["content"]
        prompt = blocks[0]["text"]
        prompts.append(prompt)
        assert "Tiếp tục sang câu kế tiếp" in prompt
        if "Trang 1/3" in prompt:
            assert len(blocks) == 3
            return '{"questions":[{"stem":"Câu trang một.","item_format":"TRUE_FALSE_GROUP","sub_statements":[{"label":"a","content":"Mệnh đề a", "is_true":null}]}]}', "STOP"
        if "Trang 2/3" in prompt:
            if second_page == "truncated":
                return '{"questions":[{"stem":"Câu trang hai đọc được một phần.","options":[', "MAX_TOKENS"
            return '{"questions":[]}', "STOP"
        assert "Trang 3/3" in prompt and len(blocks) == 2
        return '{"questions":[{"stem":"Câu trang ba.","item_format":"SHORT_ANSWER","short_answer_value":0}]}', "STOP"

    monkeypatch.setattr(ai_provider_service, "generate_reply", generate_reply)
    with TestClient(app) as client:
        owner = sign_in(client)
        upload = client.post("/api/v1/digitize/upload", headers=owner, files=[
            ("files", (f"page{i}.png", b"test image", "image/png")) for i in range(3)
        ])
        assert upload.status_code == 202, upload.text
        job = client.get(f"/api/v1/digitize/jobs/{upload.json()['job_id']}", headers=owner).json()

    assert len(prompts) == 3
    assert job["status"] == "EXTRACTED"
    items = job["extracted_questions"]
    assert items[0]["source_page"] == 1
    assert items[0]["sub_statements"][0]["is_true"] is None
    assert items[0]["review_note"]
    assert items[-1]["stem"] == "Câu trang ba."
    assert items[-1]["source_page"] == 3
    assert items[-1]["short_answer_value"] == "0"
    if second_page == "truncated":
        assert items[1]["stem"] == "Câu trang hai đọc được một phần."
        assert items[1]["review_note"]
    else:
        assert job["review_pages"] == [2]
