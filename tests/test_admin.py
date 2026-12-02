from uuid import uuid4
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient

from backend.database import SessionLocal
from backend.main import app
from backend.models import AIDigitizeJob, User
from backend.routers import admin, composer
from backend.services import admin_backup, admin_settings
from backend.services.auth_service import hash_password


PASSWORD = "quesy-admin-tests"
ROOT = "/api/v1/admin"


@pytest.fixture
def studio():
    suffix = uuid4().hex[:12]
    email = f"ops-{suffix}@example.invalid"
    with SessionLocal() as db:
        operator = User(email=email, full_name="Quản trị kiểm thử", role="ADMIN",
                        hashed_password=hash_password(PASSWORD), is_active=True)
        db.add(operator)
        db.flush()
        operator_id = operator.id
        db.commit()
    with TestClient(app) as client:
        reply = client.post("/api/v1/auth/login", json={"email": email, "password": PASSWORD})
        assert reply.status_code == 200, reply.text
        admin_token = reply.json()["access_token"]
        reply = client.post("/api/v1/auth/register", json={
            "email": f"teacher-{suffix}@example.invalid", "password": PASSWORD, "full_name": "Giáo viên kiểm thử",
        })
        assert reply.status_code == 201, reply.text
        data = reply.json()
        yield client, operator_id, data["user"]["id"], bearer(admin_token), bearer(data["access_token"])


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def test_account_change_is_audited_and_old_sessions_are_revoked(studio):
    client, admin_id, teacher_id, operator, teacher = studio
    assert client.get(ROOT + "/accounts", headers=teacher).status_code == 403
    assert client.get(ROOT + "/accounts", headers=bearer("not-a-token")).status_code == 401
    payload = {"role": "STUDENT", "is_active": False, "revision": 0, "reason": "Kiểm tra phân quyền",
               "password": PASSWORD}
    url = ROOT + "/accounts/" + teacher_id
    assert client.patch(url, headers=operator, json={**payload, "password": "sai"}).status_code == 403
    changed = client.patch(url, headers=operator, json=payload)
    assert changed.status_code == 200, changed.text
    assert changed.json()["revision"] == 1
    assert client.get("/api/v1/auth/me", headers=teacher).status_code == 401
    assert client.patch(url, headers=operator, json=payload).status_code == 409
    restored = client.patch(url, headers=operator, json={**payload, "revision": 1, "is_active": True})
    assert restored.status_code == 200
    assert client.get("/api/v1/auth/me", headers=teacher).status_code == 401
    events = client.get(ROOT + "/audit", headers=operator).json()["items"]
    assert sum(event["target_id"] == teacher_id and event["actor_id"] == admin_id for event in events) == 2
    assert PASSWORD not in str(events)


def test_last_active_admin_cannot_demote_self(studio):
    client, admin_id, _, operator, _ = studio
    with SessionLocal() as db:
        previous = {user.id: user.is_active for user in db.query(User).filter(User.role == "ADMIN", User.id != admin_id)}
        for user_id in previous:
            db.get(User, user_id).is_active = False
        db.commit()
    try:
        result = client.patch(ROOT + "/accounts/" + admin_id, headers=operator, json={
            "role": "TEACHER", "is_active": True, "revision": 0, "password": PASSWORD, "reason": "Thử bảo vệ tài khoản",
        })
        assert result.status_code == 409, result.text
        assert client.get(ROOT + "/accounts", headers=operator).status_code == 200
    finally:
        with SessionLocal() as db:
            for user_id, active in previous.items():
                db.get(User, user_id).is_active = active
            db.commit()


def test_taxonomy_write_requires_admin_and_keeps_ids(studio):
    client, _, _, operator, teacher = studio
    url = "/api/v1/taxonomy/subjects"
    payload = {"code": "M-" + uuid4().hex[:10], "name": "Tên gốc", "reason": "Bổ sung môn kiểm thử"}
    assert client.get(url, headers=teacher).status_code == 200
    assert client.post(url, headers=teacher, json=payload).status_code == 403
    result = client.post(url, headers=operator, json=payload)
    assert result.status_code == 201, result.text
    item_id = result.json()["id"]
    edit_url = f"{ROOT}/taxonomy/subjects/{item_id}"
    assert client.get(edit_url, headers=operator).json() == {"label": "Tên gốc", "references": 0}
    rename = {"label": "Tên mới", "expected_label": "Tên gốc", "reason": "Ghi nhận đổi tên"}
    assert client.patch(edit_url, headers=teacher, json=rename).status_code == 403
    assert client.patch(edit_url, headers=operator, json=rename).status_code == 200
    assert client.patch(edit_url, headers=operator, json=rename).status_code == 409
    assert any(row["id"] == item_id and row["name"] == "Tên mới" for row in client.get(url, headers=teacher).json())


def test_service_change_requires_successful_probe_and_revision(studio, monkeypatch, tmp_path):
    client, _, _, operator, teacher = studio
    monkeypatch.setenv("QUESY_TECTONIC_ENDPOINTS", '{"backup":"https://compiler.invalid/compile"}')
    monkeypatch.setattr(admin, "check_profile", lambda service, profile: profile == "backup")
    url = ROOT + "/services/tectonic"
    assert client.post(url + "/test", headers=teacher, json={"profile": "backup"}).status_code == 403
    assert client.post(url + "/test", headers=operator, json={"profile": "https://unconfigured.invalid"}).status_code == 422
    assert client.post(url + "/test", headers=operator, json={"profile": "default"}).status_code == 502
    proof = client.post(url + "/test", headers=operator, json={"profile": "backup"}).json()["proof"]
    assert client.get("/api/v1/auth/me", headers=bearer(proof)).status_code == 401
    data = {"profile": "backup", "proof": proof, "reason": "Đổi máy biên dịch"}
    assert client.put(url, headers=operator, json={**data, "proof": "invalid"}).status_code == 422
    changed = client.put(url, headers=operator, json=data)
    assert changed.status_code == 200, changed.text
    assert changed.json()["active"] == "backup"
    assert changed.json()["previous"] == "default"
    assert client.put(url, headers=operator, json=data).status_code == 409
    assert "compiler.invalid" not in client.get(ROOT + "/services", headers=operator).text
    seen = []

    def compile_from_active_profile(latex, output, **options):
        seen.append(admin_settings.tectonic_url())
        output.write_bytes(b"%PDF-1.4 example")
        return True, "", 1

    monkeypatch.setattr(composer, "STORAGE_COMPOSER_CACHE", tmp_path)
    monkeypatch.setattr(composer, "compile_latex_to_pdf", compile_from_active_profile)
    result = client.post("/api/v1/composer/compile", headers=teacher, json={"latex_code": "Test"})
    assert result.status_code == 200 and result.json()["success"]
    assert seen == ["https://compiler.invalid/compile"]


def test_ai_service_uses_server_configuration(studio, monkeypatch):
    client, _, _, operator, _ = studio
    ai = admin.default_ai_provider_service
    monkeypatch.setattr(ai, "provider", "gemini")
    monkeypatch.setattr(ai, "model", "gemini-configured")
    monkeypatch.setattr(ai, "base_url", "https://private.invalid/v1beta")
    monkeypatch.setattr(ai, "api_key", "private-test-key")
    monkeypatch.setenv("QUESY_AI_MODELS", "legacy-model")
    samples = []

    def digitize_sample(text):
        samples.append(text)
        return [{"stem": text}], 100

    monkeypatch.setattr(ai, "digitize_exam", digitize_sample)
    response = client.get(ROOT + "/services", headers=operator)
    profile = next(item for item in response.json() if item["service"] == "ai")
    assert (profile["model"], profile["provider"], profile["profiles"], profile["editable"]) == (
        "gemini-configured", "gemini", ["default"], False,
    )
    assert profile["configured"]
    assert "private" not in response.text

    url = ROOT + "/services/ai"
    assert client.post(url + "/test", headers=operator, json={"profile": "legacy-model"}).status_code == 422
    assert client.post(url + "/test", headers=operator, json={"profile": "default"}).json() == {"ok": True}
    assert len(samples) == 1
    update = {"profile": "legacy-model", "proof": "old-proof", "reason": "Thử đổi cấu hình"}
    assert client.put(url, headers=operator, json=update).status_code == 409


def test_jobs_hide_private_source_and_error(studio):
    client, _, _, operator, teacher = studio
    with SessionLocal() as db:
        job = AIDigitizeJob(filename="private.pdf", file_path="/private/storage/file.pdf",
                            file_type=".pdf", status="FAILED", error_message="private text")
        db.add(job)
        db.flush()
        job_id = job.id
        db.commit()
    url = ROOT + f"/jobs?status=FAILED&job_id={job_id}"
    assert client.get(url, headers=teacher).status_code == 403
    result = client.get(url, headers=operator)
    assert result.status_code == 200
    assert result.json()["items"][0]["id"] == job_id
    assert "private" not in result.text


def test_backup_rehearsal_checks_files_and_preserves_live_database(studio, tmp_path, monkeypatch):
    client, _, teacher_id, operator, teacher = studio
    for name in ("assets", "uploads", "backups"):
        (tmp_path / name).mkdir()
    asset = tmp_path / "assets" / "illustration.txt"
    asset.write_text("test fixture only", encoding="utf-8")
    monkeypatch.setattr(admin_backup, "BACKUP_DIR", tmp_path / "backups")
    monkeypatch.setattr(admin_backup, "ASSETS_DIR", tmp_path / "assets")
    monkeypatch.setattr(admin_backup, "UPLOADS_DIR", tmp_path / "uploads")
    data = {"password": PASSWORD, "reason": "Kiểm tra bản sao"}
    assert client.post(ROOT + "/backups", headers=teacher, json=data).status_code == 403
    reply = client.post(ROOT + "/backups", headers=operator, json=data)
    assert reply.status_code == 201, reply.text
    backup = reply.json()
    assert backup["files"] == 1
    url = ROOT + f"/backups/{backup['id']}/rehearse"
    with SessionLocal() as db:
        db.get(User, teacher_id).full_name = "Tên đổi sau thời điểm sao lưu"
        db.commit()
    checked = client.post(url, headers=operator, json=data)
    assert checked.status_code == 200, checked.text
    assert checked.json()["verified"] is True
    with SessionLocal() as db:
        assert db.get(User, teacher_id).full_name == "Tên đổi sau thời điểm sao lưu"
    target = tmp_path / "backups" / (backup["id"] + ".zip")
    corrupt = target.with_suffix(".tmp")
    with ZipFile(target) as source, ZipFile(corrupt, "w") as destination:
        for name in source.namelist():
            destination.writestr(name, b"corrupted" if name.endswith("illustration.txt") else source.read(name))
    corrupt.replace(target)
    assert client.post(url, headers=operator, json=data).status_code == 409
