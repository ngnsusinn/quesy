"""Durable execution and document storage for hosted digitization."""
import base64
import binascii
import logging
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from urllib.parse import urlparse
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ValidationError
from sqlalchemy import and_, or_, update
from starlette.concurrency import run_in_threadpool

from backend.config import OBJECT_BUCKET, SERVERLESS, settings
from backend.database import SessionLocal
from backend.models import AIDigitizeJob
from backend.services.admin_settings import load_service_profiles, reset_service_profiles, set_service_profiles
from backend.services.object_storage import IMAGE_TYPES, object_store, storage_endpoint

router = APIRouter(include_in_schema=False)
JOB_PATH = "/api/v1/internal/digitize/run"
FAILURE_PATH = "/api/v1/internal/digitize/failed"
LEASE_TIME = timedelta(seconds=330)
logger = logging.getLogger(__name__)


def validate_hosted_settings():
    required = ("LATEX_API_URL", "QSTASH_TOKEN", "QSTASH_CURRENT_SIGNING_KEY",
                "QSTASH_NEXT_SIGNING_KEY", "QUESY_S3_REGION",
                "QUESY_S3_ACCESS_KEY_ID", "QUESY_S3_SECRET_ACCESS_KEY")
    missing = [name for name in required if not os.getenv(name)]
    if not OBJECT_BUCKET:
        missing.append("QUESY_S3_BUCKET")
    if len(settings.SECRET_KEY) < 32:
        missing.append("SECRET_KEY (tối thiểu 32 ký tự)")
    if settings.ENABLE_DEMO_ACCOUNTS:
        raise RuntimeError("Đặt ENABLE_DEMO_ACCOUNTS=false trên Vercel.")
    if missing:
        raise RuntimeError("Thiếu cấu hình Vercel: " + ", ".join(missing))
    storage_endpoint()
    latex_url = urlparse(os.environ["LATEX_API_URL"])
    if latex_url.scheme not in {"http", "https"} or not latex_url.hostname:
        raise RuntimeError("LATEX_API_URL phải là URL HTTP hoặc HTTPS.")
    site_url = urlparse(public_url())
    if site_url.scheme != "https" or not site_url.hostname or site_url.path or site_url.query or site_url.fragment:
        raise RuntimeError("QUESY_PUBLIC_URL phải là origin HTTPS của Quesy.")


def public_url() -> str:
    url = os.getenv("QUESY_PUBLIC_URL", "").strip().rstrip("/")
    if not url:
        hostname = os.getenv("VERCEL_PROJECT_PRODUCTION_URL") if os.getenv("VERCEL_ENV") == "production" else None
        hostname = hostname or os.getenv("VERCEL_URL")
        if hostname:
            url = f"https://{hostname}"
    return url


def dispatch_job(job_id: str):
    from qstash import QStash

    headers = {}
    if bypass_secret := os.getenv("VERCEL_AUTOMATION_BYPASS_SECRET"):
        headers["x-vercel-protection-bypass"] = bypass_secret
    try:
        QStash(os.environ["QSTASH_TOKEN"]).message.publish_json(
            url=public_url() + JOB_PATH, body={"job_id": job_id},
            deduplication_id=job_id, retry_delay="350000", retries=3, headers=headers,
            failure_callback=public_url() + FAILURE_PATH, failure_callback_headers=headers,
        )
    except Exception as exc:
        logger.error("Could not dispatch digitization %s (%s)", job_id, type(exc).__name__)
        raise HTTPException(503, "Chưa gửi được tác vụ số hóa. Hãy thử lại.") from exc


def hosted_upload_key(file_path: str) -> str | None:
    path = PurePosixPath(file_path)
    if path.parts[:1] == ("uploads",) and len(path.parts) > 1 and ".." not in path.parts:
        return path.as_posix()
    return None


class HostedJobFiles:
    def __init__(self, job: AIDigitizeJob, token: str, root: Path):
        key = hosted_upload_key(job.file_path)
        if not key or (store := object_store()) is None:
            raise ValueError("Không tìm thấy lưu trữ của tác vụ.")
        self.id = job.id
        self.token = token
        self.input_key = key
        self.store = store
        self.root = root
        self.source = root / key
        self.work_dir = root / "pages"
        self.assets_dir = root / "assets"
        self.work_dir.mkdir()
        self.assets_dir.mkdir()

    def fetch_inputs(self):
        self.store.download(self.input_key, self.source)
        if self.source.parent.name == self.id:
            parent_key = PurePosixPath(self.input_key).parent.as_posix() + "/"
            for key, _ in self.store.objects(parent_key):
                name = PurePosixPath(key).name
                if key == self.input_key or not name or key != parent_key + name:
                    continue
                self.store.download(key, self.source.parent / name)

    def update(self, **fields):
        with SessionLocal.begin() as db:
            result = db.execute(update(AIDigitizeJob).where(
                AIDigitizeJob.id == self.id, AIDigitizeJob.execution_token == self.token,
                AIDigitizeJob.status == "PROCESSING",
            ).values(**fields))
            return result.rowcount == 1

    def progress(self, percent: int, stage: str):
        if not self.update(progress_percent=percent, progress_stage=stage):
            raise RuntimeError("Tác vụ đã được chuyển sang một lượt xử lý khác.")

    def fail(self, message: str):
        self.update(status="FAILED", execution_token=None, execution_until=None,
                    error_message=message, progress_percent=0, progress_stage="Số hóa thất bại.")

    def finish(self, questions, confidence, message: str):
        pages = {}
        if self.source.parent.name == self.id:
            for path in sorted(self.source.parent.iterdir()):
                if path.suffix.lower() in IMAGE_TYPES:
                    pages[path.name] = f"uploads/{self.id}/{path.name}"
        for path in sorted(self.work_dir.rglob("*")):
            if path.is_file() and path.suffix.lower() in IMAGE_TYPES:
                key = f"job-pages/{self.id}/{self.token}/{path.name}"
                self.store.put_file(key, path)
                pages[path.name] = key

        figures = []
        for path in sorted(self.assets_dir.rglob("*")):
            if path.is_file():
                key = "assets/" + path.relative_to(self.assets_dir).as_posix()
                self.store.put_file(key, path)
                if path.name.startswith(f"crop_{self.id}_"):
                    figures.append(path.name)

        page_count = len(pages) or 1
        if not pages and self.source.suffix.lower() == ".pdf":
            try:
                from pypdf import PdfReader

                page_count = max(1, len(PdfReader(str(self.source)).pages))
            except Exception:
                logger.warning("Unable to count PDF pages for job %s", self.id)

        self.update(
            status="EXTRACTED", execution_token=None, execution_until=None, error_message=None,
            extracted_json=questions, confidence_score=confidence, progress_percent=100,
            progress_stage=message, preview_manifest={"pages": pages, "figures": figures, "total": page_count},
        )


class JobMessage(BaseModel):
    job_id: UUID


def consume_job(job_id: str):
    from backend.services.ai_parser import process_digitize_job, process_digitize_job_2pass

    token = str(uuid4())
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with SessionLocal.begin() as db:
        claimed = db.execute(update(AIDigitizeJob).where(
            AIDigitizeJob.id == job_id,
            AIDigitizeJob.file_path.like("uploads/%"),
            or_(AIDigitizeJob.status == "PENDING", and_(
                AIDigitizeJob.status == "PROCESSING", AIDigitizeJob.execution_until <= now,
            )),
        ).values(status="PROCESSING", execution_token=token, execution_until=now + LEASE_TIME,
                 progress_percent=0, progress_stage="Đang chuẩn bị tài liệu."))
        job = db.get(AIDigitizeJob, job_id)
        if claimed.rowcount != 1:
            if job is not None and job.status == "PROCESSING":
                raise HTTPException(503, "Tác vụ đang được xử lý.", headers={"Retry-After": "350"})
            return
        db.expunge(job)
        profiles = load_service_profiles(db)

    profile_token = set_service_profiles(profiles)
    try:
        with TemporaryDirectory(prefix="quesy-digitize-") as directory:
            work = HostedJobFiles(job, token, Path(directory))
            try:
                work.fetch_inputs()
                if job.pipeline_mode == "test_2pass":
                    process_digitize_job_2pass(job_id, hosted=work)
                else:
                    process_digitize_job(job_id, local_only=job.pipeline_mode == "local", hosted=work)
            except Exception:
                logger.exception("Hosted digitization %s interrupted", job_id)
                work.update(status="PENDING", execution_token=None, execution_until=None,
                            progress_stage="Chờ thử lại.")
                raise
    finally:
        reset_service_profiles(profile_token)


async def verified_queue_body(request: Request, path: str, limit: int):
    if not SERVERLESS:
        raise HTTPException(404)
    from qstash import Receiver
    from qstash.errors import SignatureError

    signature = request.headers.get("Upstash-Signature")
    if not signature:
        raise HTTPException(401)
    raw = await request.body()
    if len(raw) > limit:
        raise HTTPException(413)
    receiver = Receiver(os.environ["QSTASH_CURRENT_SIGNING_KEY"], os.environ["QSTASH_NEXT_SIGNING_KEY"])
    try:
        receiver.verify(signature=signature, body=raw.decode("utf-8"), url=public_url() + path)
    except (SignatureError, UnicodeDecodeError):
        raise HTTPException(401, "Chữ ký hàng đợi không hợp lệ.") from None
    return raw


@router.post(JOB_PATH, status_code=204)
async def run_queue_job(request: Request):
    raw = await verified_queue_body(request, JOB_PATH, 1024)
    try:
        payload = JobMessage.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, "Thông điệp hàng đợi không hợp lệ.") from None
    await run_in_threadpool(consume_job, str(payload.job_id))


class FailureMessage(BaseModel):
    sourceBody: str


def fail_undelivered_job(job_id: str):
    with SessionLocal.begin() as db:
        db.execute(update(AIDigitizeJob).where(
            AIDigitizeJob.id == job_id, AIDigitizeJob.file_path.like("uploads/%"),
            AIDigitizeJob.status.in_(("PENDING", "PROCESSING")),
        ).values(status="FAILED", execution_token=None, execution_until=None,
                 progress_percent=0, progress_stage="Số hóa thất bại.",
                 error_message="Tác vụ số hóa không hoàn tất sau nhiều lượt thử."))


@router.post(FAILURE_PATH, status_code=204)
async def fail_queue_job(request: Request):
    raw = await verified_queue_body(request, FAILURE_PATH, 128 * 1024)
    try:
        message = FailureMessage.model_validate_json(raw)
        payload = JobMessage.model_validate_json(base64.b64decode(message.sourceBody, validate=True))
    except (ValidationError, binascii.Error):
        raise HTTPException(422, "Thông điệp hàng đợi không hợp lệ.") from None
    await run_in_threadpool(fail_undelivered_job, str(payload.job_id))
