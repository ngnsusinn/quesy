from uuid import uuid4

from fastapi.testclient import TestClient

from backend.main import app
from backend.routers import digitize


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

        reviewed = {**questions[1], "stem": f"Câu đã hậu kiểm {uuid4().hex}"}
        committed = client.post(base + "/commit", headers=owner, json={"questions": [reviewed]})
        assert committed.status_code == 200, committed.text
        assert committed.json()["committed_count"] == 1
        item_id = committed.json()["question_ids"][0]
        assert client.get(f"/api/v1/questions/{item_id}", headers=owner).json()["stem"] == reviewed["stem"]
        assert client.post(base + "/commit", headers=owner, json={"questions": [reviewed]}).status_code == 409
        assert client.get(base, headers=owner).json()["status"] == "COMPLETED"
