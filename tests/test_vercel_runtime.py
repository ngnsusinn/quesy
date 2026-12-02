import base64
import hashlib
import json
from datetime import datetime, timedelta, timezone
from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import jwt
import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber
from fastapi.responses import RedirectResponse
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from backend import main
from backend.database import SessionLocal
from backend.models import AIDigitizeJob
from backend.routers import auth, composer, digitize
from backend.services import admin_backup, ai_parser, hosted_jobs, object_storage

BASE_URL = "https://quesy.example.com"
SIGNING_KEY = "test-key-for-qstash-callback-signing"
LOGIN = {"email": "teacher@quesy.vn", "password": "quesy123456"}


class MemoryStore:
    def __init__(self):
        self.data = {}

    def upload_target(self, key, size):
        return {"url": "https://s3.example.com/", "method": "POST", "fields": {"key": key, "size": size}}

    def info(self, key):
        if key in self.data:
            data = self.data[key]
            return {"ContentLength": len(data), "ETag": hashlib.sha256(data).hexdigest()}

    def objects(self, prefix):
        for key in sorted(self.data):
            if key.startswith(prefix):
                info = self.info(key)
                yield key, {
                    "ETag": info["ETag"], "Size": info["ContentLength"], "LastModified": datetime.now(timezone.utc),
                }

    def copy_upload(self, source, destination, etag):
        assert self.info(source)["ETag"] == etag
        self.data[destination] = self.data[source]

    def open(self, key, etag):
        assert self.info(key)["ETag"] == etag
        return BytesIO(self.data[key])

    def open_if_present(self, key, *, byte_range=None):
        data = self.data.get(key)
        if data is not None:
            return BytesIO(data[:1] if byte_range == "bytes=0-0" else data)

    def download(self, key, target):
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(self.data[key])

    def put_file(self, key, path):
        self.data[key] = path.read_bytes()

    def delete(self, key):
        self.data.pop(key, None)

    def redirect(self, key, **kwargs):
        return RedirectResponse("https://s3.example.com/" + key)


@pytest.fixture
def vercel(monkeypatch):
    store = MemoryStore()
    messages = []
    for module in (main, auth, composer, digitize, hosted_jobs, admin_backup):
        monkeypatch.setattr(module, "SERVERLESS", True)
    for module in (main, composer, digitize, hosted_jobs, object_storage, admin_backup):
        monkeypatch.setattr(module, "object_store", lambda: store)
    monkeypatch.setenv("QUESY_PUBLIC_URL", BASE_URL)
    monkeypatch.setenv("QSTASH_CURRENT_SIGNING_KEY", SIGNING_KEY)
    monkeypatch.setenv("QSTASH_NEXT_SIGNING_KEY", SIGNING_KEY)
    monkeypatch.setattr(digitize, "dispatch_job", messages.append)
    client = TestClient(main.app, base_url=BASE_URL, follow_redirects=False)
    assert client.post("/api/v1/auth/login", json=LOGIN).status_code == 200
    return client, store, messages


def signed_message(path, body):
    raw = json.dumps(body).encode()
    now = datetime.now(timezone.utc)
    signature = jwt.encode({
        "iss": "Upstash", "sub": BASE_URL + path,
        "nbf": now - timedelta(seconds=10), "exp": now + timedelta(minutes=1),
        "body": base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).decode().rstrip("="),
    }, SIGNING_KEY, algorithm="HS256")
    return {"content": raw, "headers": {"Upstash-Signature": signature}}


def stage(client, store, filename, data):
    response = client.post("/api/v1/uploads/prepare", json={
        "purpose": "digitize", "filename": filename, "size": len(data),
    })
    assert response.status_code == 200
    upload = response.json()
    store.data[upload["fields"]["key"]] = data
    return {"id": upload["id"], "filename": filename}


def test_hosted_digitization_shares_upload_progress_and_result(vercel, monkeypatch):
    client, store, messages = vercel
    content = b"document bytes larger than the Vercel request limit" + b" " * (5 * 1024 * 1024)
    source = stage(client, store, "exam.txt", content)
    target = "/api/v1/digitize/upload-direct"
    request = {"files": [source], "pipeline_mode": "local"}
    created = client.post(target, json=request)
    assert created.status_code == 202
    job = created.json()
    assert client.post(target, json=request).json()["job_id"] == job["job_id"]
    assert set(messages) == {job["job_id"]}

    calls = []

    def parse(path, filename, *, assets_dir):
        from pathlib import Path

        calls.append(filename)
        assert Path(path).read_bytes() == content
        (assets_dir / "img_quesy.webp").write_bytes(b"diagram")
        return [{"stem": "Câu 1", "image_urls": ["/assets/img_quesy.webp"]}], 90

    monkeypatch.setattr(ai_parser, "parse_document_file", parse)
    payload = {"job_id": job["job_id"]}
    assert client.post(hosted_jobs.JOB_PATH, json=payload).status_code == 401
    assert client.post(hosted_jobs.JOB_PATH, **signed_message(hosted_jobs.JOB_PATH, payload)).status_code == 204
    assert client.post(hosted_jobs.JOB_PATH, **signed_message(hosted_jobs.JOB_PATH, payload)).status_code == 204
    assert calls == ["exam.txt"]
    status = client.get("/api/v1/digitize/jobs/" + job["job_id"]).json()
    assert status["status"] == "EXTRACTED"
    assert status["progress_percent"] == 100
    assert status["pipeline_mode"] == "local"
    assert status["extracted_questions"][0]["stem"] == "Câu 1"
    assert client.get(job["preview_url"]).status_code == 307
    assert client.get("/assets/img_quesy.webp").status_code == 307

    other = TestClient(main.app, base_url=BASE_URL)
    assert other.post("/api/v1/auth/register", json={
        "email": f"{uuid4()}@example.com", "password": "new-password-123", "full_name": "Other teacher",
    }).status_code == 201
    assert other.post(target, json=request).status_code == 404
    assert other.get(job["preview_url"]).status_code == 404


def test_queue_failure_releases_processing_job(vercel):
    client, store, _ = vercel
    created = client.post("/api/v1/digitize/upload-direct", json={
        "files": [stage(client, store, "exam.txt", b"sample")],
    }).json()
    job_id = created["job_id"]
    callback = {"sourceBody": base64.b64encode(json.dumps({"job_id": job_id}).encode()).decode()}
    assert client.post(hosted_jobs.FAILURE_PATH, **signed_message(hosted_jobs.JOB_PATH, callback)).status_code == 401
    with SessionLocal.begin() as db:
        job = db.get(AIDigitizeJob, job_id)
        job.status = "PROCESSING"
        job.execution_token = str(uuid4())
    assert client.post(hosted_jobs.FAILURE_PATH, **signed_message(hosted_jobs.FAILURE_PATH, callback)).status_code == 204
    with SessionLocal() as db:
        job = db.get(AIDigitizeJob, job_id)
        assert job.status == "FAILED"
        assert job.execution_token is None


def test_compiled_pdf_survives_scratch_directory_removal(vercel, monkeypatch):
    client, store, _ = vercel
    saved = []

    def compile_pdf(latex, path, **kwargs):
        writer = PdfWriter()
        writer.add_blank_page(width=595, height=842)
        writer.write(path)
        saved.append(path)
        return True, "", 30

    monkeypatch.setattr(composer, "compile_latex_to_pdf", compile_pdf)
    payload = {"latex_code": "Hello"}
    response = client.post("/api/v1/composer/compile", json=payload)
    assert response.status_code == 200 and response.json()["success"]
    assert not saved[0].exists()
    pdf = client.get(response.json()["pdf_url"])
    assert pdf.status_code == 307 and pdf.headers["location"].startswith("https://s3.example.com/composer/")
    assert any(key.startswith("composer/") for key in store.data)
    assert client.post("/api/v1/composer/compile", json=payload).json()["total_pages"] == 1
    assert len(saved) == 1


def test_composer_storage_failure_returns_json_and_logs_s3_error_code(vercel, monkeypatch, caplog):
    client, store, _ = vercel

    def fail_get(key, **kwargs):
        raise ClientError({
            "Error": {"Code": "InvalidArgument", "Message": "private upstream diagnostic"},
            "ResponseMetadata": {"HTTPStatusCode": 400},
        }, "GetObject")

    def unexpected_compile(*args, **kwargs):
        pytest.fail("A storage error must not be handled as a cache miss")

    monkeypatch.setattr(store, "open_if_present", fail_get)
    monkeypatch.setattr(composer, "compile_latex_to_pdf", unexpected_compile)
    response = client.post("/api/v1/composer/compile", json={"latex_code": "Hello"})
    assert response.status_code == 503
    assert response.json()["error"] == composer.PDF_STORAGE_UNAVAILABLE
    assert "GetObject failed (HTTP 400, code InvalidArgument)" in caplog.text
    assert "private upstream diagnostic" not in response.text + caplog.text


def test_s3_upload_policy_uses_private_key_and_limits_file_size(monkeypatch):
    monkeypatch.delenv("QUESY_S3_ENDPOINT_URL", raising=False)
    monkeypatch.setenv("QUESY_S3_REGION", "us-east-1")
    monkeypatch.setenv("QUESY_S3_ACCESS_KEY_ID", "local-test-key")
    monkeypatch.setenv("QUESY_S3_SECRET_ACCESS_KEY", "local-test-secret")
    monkeypatch.setenv("QUESY_S3_PREFIX", "test")
    monkeypatch.setattr(object_storage, "OBJECT_BUCKET", "quesy-local-test")
    store = object_storage.BlobStore()
    form = store.upload_target("incoming/user/digitize/file", 500_000)
    assert form["method"] == "POST"
    policy = json.loads(base64.b64decode(form["fields"]["policy"]))
    assert form["url"].startswith("https://")
    assert ["content-length-range", 1, 500_000] in policy["conditions"]
    assert {"key": "test/incoming/user/digitize/file"} in policy["conditions"]
    assert all("acl" not in condition for condition in policy["conditions"])


def test_r2_upload_and_preview_sign_against_the_account_endpoint(monkeypatch):
    endpoint = "https://1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com"
    monkeypatch.setenv("QUESY_S3_ENDPOINT_URL", endpoint + "/")
    monkeypatch.setenv("QUESY_S3_REGION", "auto")
    monkeypatch.setenv("QUESY_S3_ACCESS_KEY_ID", "local-test-key")
    monkeypatch.setenv("QUESY_S3_SECRET_ACCESS_KEY", "local-test-secret")
    monkeypatch.setenv("QUESY_S3_PREFIX", "test")
    monkeypatch.setattr(object_storage, "OBJECT_BUCKET", "quesy-local-test")

    store = object_storage.BlobStore()
    key = "incoming/user/digitize/file"
    target = store.upload_target(key, 500_000)
    assert target["method"] == "PUT"
    assert target["headers"] == {"Content-Type": "application/octet-stream"}
    url = urlsplit(target["url"])
    assert url.hostname == urlsplit(endpoint).hostname
    assert url.path == f"/quesy-local-test/test/{key}"
    params = parse_qs(url.query)
    assert "/auto/s3/aws4_request" in params["X-Amz-Credential"][0]
    assert params["X-Amz-SignedHeaders"] == ["content-length;content-type;host"]
    assert params["X-Amz-Expires"] == ["900"]

    response = store.redirect("composer/user/preview.pdf", media_type="application/pdf")
    assert response.status_code == 307
    assert response.headers["Cache-Control"] == "private, no-store"
    redirect = urlsplit(response.headers["Location"])
    assert redirect.hostname == url.hostname
    assert redirect.path == "/quesy-local-test/test/composer/user/preview.pdf"
    assert not any(key.startswith("response-") for key in parse_qs(redirect.query))

    key = "composer/user/preview.pdf"
    expected = {"Bucket": "quesy-local-test", "Key": "test/" + key}
    with Stubber(store.client) as stubber:
        stubber.add_client_error("get_object", "NoSuchKey", http_status_code=404, expected_params=expected)
        assert store.open_if_present(key) is None
        stubber.add_response("get_object", {"Body": BytesIO(b"%")}, {**expected, "Range": "bytes=0-0"})
        with store.open_if_present(key, byte_range="bytes=0-0") as body:
            assert body.read() == b"%"
        stubber.assert_no_pending_responses()


def test_r2_requires_the_s3_api_endpoint(monkeypatch):
    monkeypatch.setenv("QUESY_S3_REGION", "auto")
    monkeypatch.delenv("QUESY_S3_ENDPOINT_URL", raising=False)
    with pytest.raises(RuntimeError, match="QUESY_S3_ENDPOINT_URL"):
        object_storage.storage_endpoint()

    monkeypatch.setenv("QUESY_S3_ENDPOINT_URL", "https://account.r2.cloudflarestorage.com/bucket")
    with pytest.raises(RuntimeError, match="origin HTTPS"):
        object_storage.storage_endpoint()


def test_admin_backup_uses_durable_files(vercel):
    _, store, _ = vercel
    from backend.database import get_database

    store.data.update({
        "assets/diagram.webp": b"image",
        "uploads/item.txt": b"exam",
        "job-pages/id/run/page_01.jpg": b"page",
        "incoming/user/digitize/uncommitted": b"temporary",
    })
    result = admin_backup.create_backup(get_database())
    assert result["files"] == 3
    listed = admin_backup.list_backups()
    assert [item["id"] for item in listed] == [result["id"]]
    assert admin_backup.rehearse_backup(result["id"])["verified"]
    admin_backup.remove_backup(result["id"])
    assert admin_backup.list_backups() == []
