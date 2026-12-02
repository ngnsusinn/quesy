"""Private object storage for data shared by Vercel Function instances."""
import logging
import mimetypes
import os
from functools import lru_cache
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field

from backend.config import OBJECT_BUCKET, settings
from backend.models import User
from backend.services.auth_service import get_current_active_user

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/uploads", tags=["Uploads"])
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".webp"}
DIGITIZE_TYPES = IMAGE_TYPES | {".docx", ".doc", ".pdf", ".txt"}
UPLOAD_LIMITS = {
    "digitize": (DIGITIZE_TYPES, settings.MAX_UPLOAD_SIZE_MB),
    "roster": ({".xlsx", ".csv", ".tsv"}, 5),
    "omr": (IMAGE_TYPES | {".bmp", ".tif", ".tiff"}, 12),
}
MIB = 1024 * 1024
MISSING_OBJECT_CODES = {"404", "NoSuchKey", "NotFound"}


def storage_endpoint() -> str | None:
    endpoint = os.getenv("QUESY_S3_ENDPOINT_URL", "").strip()
    if not endpoint:
        if os.getenv("QUESY_S3_REGION") == "auto":
            raise RuntimeError("Cần cấu hình QUESY_S3_ENDPOINT_URL cho Cloudflare R2.")
        return None

    url = urlsplit(endpoint)
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or url.path not in {"", "/"} or url.query or url.fragment):
        raise RuntimeError("QUESY_S3_ENDPOINT_URL phải là origin HTTPS của S3 API.")
    return endpoint.rstrip("/")


class BlobStore:
    def __init__(self):
        import boto3
        from botocore.config import Config

        self.bucket = OBJECT_BUCKET
        self.prefix = os.getenv("QUESY_S3_PREFIX", "quesy").strip("/")
        self.endpoint = storage_endpoint()
        config = Config(signature_version="s3v4", connect_timeout=5, read_timeout=30)
        if self.endpoint:
            # R2 supports path-style S3 requests and only a subset of AWS checksum options.
            config = config.merge(Config(
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ))
        self.client = boto3.client(
            "s3", region_name=os.getenv("QUESY_S3_REGION"), endpoint_url=self.endpoint,
            aws_access_key_id=os.getenv("QUESY_S3_ACCESS_KEY_ID"),
            aws_secret_access_key=os.getenv("QUESY_S3_SECRET_ACCESS_KEY"),
            config=config,
        )

    def key(self, key: str) -> str:
        return f"{self.prefix}/{key}" if self.prefix else key

    def info(self, key: str):
        try:
            return self.client.head_object(Bucket=self.bucket, Key=self.key(key))
        except ClientError as exc:
            if str(exc.response["Error"]["Code"]) in MISSING_OBJECT_CODES:
                return None
            raise

    def objects(self, prefix: str):
        pager = self.client.get_paginator("list_objects_v2")
        skip = len(self.prefix) + 1 if self.prefix else 0
        for page in pager.paginate(Bucket=self.bucket, Prefix=self.key(prefix)):
            for entry in page.get("Contents", []):
                yield entry["Key"][skip:], entry

    def upload_target(self, key: str, size: int):
        if self.endpoint:
            content_type = "application/octet-stream"
            # The browser sets Content-Length when Fetch sends a File as the request body.
            url = self.client.generate_presigned_url(
                "put_object", Params={
                    "Bucket": self.bucket, "Key": self.key(key),
                    "ContentLength": size, "ContentType": content_type,
                }, ExpiresIn=900, HttpMethod="PUT",
            )
            return {"url": url, "method": "PUT", "headers": {"Content-Type": content_type}}

        form = self.client.generate_presigned_post(
            Bucket=self.bucket, Key=self.key(key),
            Conditions=[["content-length-range", 1, size]], ExpiresIn=900,
        )
        return {"method": "POST", **form}

    def put_file(self, key: str, path: Path):
        with path.open("rb") as stream:
            self.put_stream(key, stream)

    def put_stream(self, key: str, stream):
        self.client.upload_fileobj(stream, self.bucket, self.key(key), ExtraArgs={
            "ContentType": mimetypes.guess_type(key)[0] or "application/octet-stream",
            "CacheControl": "private, no-store",
        })

    def copy_upload(self, source: str, destination: str, etag: str):
        self.client.copy_object(
            Bucket=self.bucket, Key=self.key(destination),
            CopySource={"Bucket": self.bucket, "Key": self.key(source)}, CopySourceIfMatch=etag,
            MetadataDirective="REPLACE", CacheControl="private, no-store",
            ContentType=mimetypes.guess_type(destination)[0] or "application/octet-stream",
        )

    def open(self, key: str, etag: str | None = None, *, byte_range: str | None = None):
        kwargs = {"IfMatch": etag} if etag else {}
        if byte_range:
            kwargs["Range"] = byte_range
        return self.client.get_object(Bucket=self.bucket, Key=self.key(key), **kwargs)["Body"]

    def open_if_present(self, key: str, *, byte_range: str | None = None):
        try:
            return self.open(key, byte_range=byte_range)
        except ClientError as exc:
            if str(exc.response["Error"]["Code"]) in MISSING_OBJECT_CODES:
                return None
            raise

    def download(self, key: str, target: Path):
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("wb") as stream:
            self.client.download_fileobj(self.bucket, self.key(key), stream)

    def delete(self, key: str):
        self.client.delete_object(Bucket=self.bucket, Key=self.key(key))

    def redirect(self, key: str, *, method: str = "GET", media_type: str | None = None):
        params = {"Bucket": self.bucket, "Key": self.key(key)}
        if method == "GET" and not self.endpoint:
            params["ResponseCacheControl"] = "private, no-store"
            if media_type:
                params["ResponseContentType"] = media_type
        url = self.client.generate_presigned_url(
            "head_object" if method == "HEAD" else "get_object", Params=params, ExpiresIn=300,
        )
        return RedirectResponse(url, status_code=307, headers={"Cache-Control": "private, no-store"})


@lru_cache(maxsize=1)
def object_store() -> BlobStore | None:
    return BlobStore() if OBJECT_BUCKET else None


def staging_key(user_id: str, purpose: str, upload_id: UUID):
    return f"incoming/{user_id}/{purpose}/{upload_id}"


class UploadRequest(BaseModel):
    purpose: str
    filename: str = Field(min_length=1, max_length=255)
    size: int = Field(gt=0)


class StagedFile(BaseModel):
    id: UUID
    filename: str = Field(min_length=1, max_length=255)


def safe_filename(filename: str) -> str:
    return PurePosixPath(filename.replace(chr(92), "/")).name


def upload_limit(purpose: str, filename: str):
    if purpose not in UPLOAD_LIMITS:
        raise HTTPException(422, "Loại tải lên không hợp lệ.")
    allowed, limit = UPLOAD_LIMITS[purpose]
    if Path(safe_filename(filename)).suffix.lower() not in allowed:
        raise HTTPException(415, "Định dạng tệp tải lên không được hỗ trợ.")
    return limit * MIB


@router.post("/prepare")
def prepare_upload(payload: UploadRequest, user: User = Depends(get_current_active_user)):
    store = object_store()
    if store is None:
        raise HTTPException(404, "Tải lên trực tiếp chưa được cấu hình.")
    max_bytes = upload_limit(payload.purpose, payload.filename)
    if payload.size > max_bytes:
        raise HTTPException(413, "Tệp tải lên vượt quá dung lượng cho phép.")
    upload_id = uuid4()
    return {"id": str(upload_id), **store.upload_target(
        staging_key(user.id, payload.purpose, upload_id), payload.size,
    )}


def staged_object(store: BlobStore, user_id: str, purpose: str, file: StagedFile):
    limit = upload_limit(purpose, file.filename)
    key = staging_key(user_id, purpose, file.id)
    obj = store.info(key)
    if not obj:
        raise HTTPException(404, "Tệp tải lên chưa sẵn sàng hoặc đã hết hạn.")
    if not 0 < obj["ContentLength"] <= limit:
        raise HTTPException(413, "Tệp tải lên vượt quá dung lượng cho phép.")
    return key, obj


def read_staged_file(user_id: str, purpose: str, upload_id: UUID, filename: str):
    store = object_store()
    if store is None:
        raise HTTPException(422, "Tải lên trực tiếp chưa được cấu hình.")
    key, obj = staged_object(store, user_id, purpose, StagedFile(id=upload_id, filename=filename))
    with store.open(key, obj["ETag"]) as body:
        return body.read(UPLOAD_LIMITS[purpose][1] * MIB + 1)
