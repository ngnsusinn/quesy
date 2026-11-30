from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal
from uuid import UUID
from zipfile import BadZipFile
from zlib import error as CompressionError

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, SecretStr, StringConstraints
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from backend.config import settings
from backend.database import Base, get_db
from backend.models import (
    AccountRevision, AdminEvent, AIDigitizeJob, Grade, LearningOutcome, Lesson,
    ProblemArchetype, ServiceSelection, Strand, Subject, Topic, User,
)
from backend.services import admin_backup
from backend.services.admin_audit import record_admin_event
from backend.services.admin_settings import DEFAULT, configured_profiles, tectonic_url
from backend.services.ai_provider_service import AIProviderService
from backend.services.auth_service import (
    DEMO_EMAILS, create_access_token, decode_access_token, require_admin, verify_password,
)
from backend.services.composer_service import compile_with_remote_tectonic_api, compile_with_tectonic

router = APIRouter(prefix="/api/v1/admin", tags=["Administration"])
Admin = Annotated[User, Depends(require_admin)]
Database = Annotated[Session, Depends(get_db)]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=250)]
Role = Literal["ADMIN", "TEACHER", "STUDENT"]
Service = Literal["ai", "tectonic"]
JobStatus = Literal["PENDING", "PROCESSING", "EXTRACTED", "COMPLETED", "FAILED"]
TAXONOMY_MODELS = {
    "grades": Grade, "subjects": Subject, "strands": Strand, "topics": Topic,
    "lessons": Lesson, "learning-outcomes": LearningOutcome, "problem-archetypes": ProblemArchetype,
}
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]


class AccountChange(BaseModel):
    role: Role
    is_active: bool
    revision: int = Field(ge=0)
    reason: Reason
    password: SecretStr


class TaxonomyLabelChange(BaseModel):
    label: Label
    expected_label: str = Field(max_length=5000)
    reason: Reason


class ProfileRequest(BaseModel):
    profile: str = Field(min_length=1, max_length=100)


class ProfileActivation(ProfileRequest):
    proof: str = Field(min_length=1, max_length=4096)
    reason: Reason


class ConfirmedOperation(BaseModel):
    password: SecretStr
    reason: Reason


def check_password(admin, password):
    if not verify_password(password.get_secret_value(), admin.hashed_password):
        raise HTTPException(403, "Mật khẩu xác nhận không đúng.")


def account_view(user, revision):
    return {"id": user.id, "email": user.email, "full_name": user.full_name,
            "role": user.role, "is_active": bool(user.is_active), "revision": revision}


def commit_or_conflict(db, message):
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(409, message) from error


@router.get("/accounts")
def list_accounts(admin: Admin, db: Database, q: str = Query("", max_length=150),
                  offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)):
    query = (select(User, func.coalesce(AccountRevision.revision, 0))
             .outerjoin(AccountRevision, AccountRevision.user_id == User.id))
    if q.strip():
        term = q.strip().lower()
        query = query.where(or_(func.lower(User.email).contains(term, autoescape=True),
                                func.lower(User.full_name).contains(term, autoescape=True)))
    rows = db.execute(query.order_by(User.email, User.id).offset(offset).limit(limit + 1)).all()
    return {"items": [account_view(user, revision) for user, revision in rows[:limit]],
            "has_more": len(rows) > limit}


@router.patch("/accounts/{user_id}")
def change_account(user_id: UUID, data: AccountChange, admin: Admin, db: Database):
    actor_id = admin.id
    check_password(admin, data.password)
    target_id = str(user_id)
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(User).where(User.id == actor_id).values(updated_at=User.updated_at))
    accounts = db.scalars(select(User).where(or_(User.role == "ADMIN", User.id == target_id))
                          .order_by(User.id).with_for_update().execution_options(populate_existing=True)).all()
    by_id = {user.id: user for user in accounts}
    if actor_id not in by_id or not by_id[actor_id].is_active or by_id[actor_id].role != "ADMIN":
        raise HTTPException(403, "Cần quyền quản trị.")
    target = by_id.get(target_id)
    if target is None:
        raise HTTPException(404, "Không tìm thấy tài khoản.")
    version = db.scalar(select(AccountRevision).where(AccountRevision.user_id == target_id).with_for_update())
    revision = version.revision if version else 0
    if data.revision != revision:
        raise HTTPException(409, "Tài khoản đã thay đổi. Hãy tải lại dữ liệu.")
    before = {"role": target.role, "is_active": bool(target.is_active)}
    after = {"role": data.role, "is_active": data.is_active}
    if before == after:
        return account_view(target, revision)
    if target.role == "ADMIN" and target.is_active and (data.role != "ADMIN" or not data.is_active):
        other_active = any(
            user.id != target_id and user.role == "ADMIN" and user.is_active and user.hashed_password
            and (settings.ENABLE_DEMO_ACCOUNTS or user.email.lower() not in DEMO_EMAILS)
            for user in accounts
        )
        if not other_active:
            raise HTTPException(409, "Phải giữ ít nhất một quản trị viên đang hoạt động.")
    target.role = data.role
    target.is_active = data.is_active
    if version:
        version.revision += 1
    else:
        db.add(AccountRevision(user_id=target_id, revision=1))
    record_admin_event(db, actor_id, "account.change", target_id,
                       {"before": before, "after": after, "reason": data.reason})
    commit_or_conflict(db, "Tài khoản vừa thay đổi. Hãy tải lại dữ liệu.")
    return account_view(target, revision + 1)


def taxonomy_entry(db, kind, entry_id, *, for_update=False):
    model = TAXONOMY_MODELS.get(kind)
    entry = db.get(model, entry_id, with_for_update=for_update) if model else None
    if entry is None:
        raise HTTPException(404, "Không tìm thấy mục danh mục.")
    field = model.description if model is LearningOutcome else model.name
    return model, entry, field


@router.get("/taxonomy/{kind}/{entry_id}")
def taxonomy_impact(kind: str, entry_id: str, admin: Admin, db: Database):
    model, entry, field = taxonomy_entry(db, kind, entry_id)
    target = model.__table__.c.id
    references = 0
    for table in Base.metadata.tables.values():
        for key in table.foreign_keys:
            if key.column is target:
                references += db.scalar(select(func.count()).select_from(table).where(key.parent == entry.id))
    return {"label": getattr(entry, field.key), "references": references}


@router.patch("/taxonomy/{kind}/{entry_id}")
def change_taxonomy_label(kind: str, entry_id: str, data: TaxonomyLabelChange, admin: Admin, db: Database):
    model, entry, field = taxonomy_entry(db, kind, entry_id, for_update=True)
    maximum = getattr(field.type, "length", None)
    if maximum and len(data.label) > maximum:
        raise HTTPException(422, f"Nhãn chỉ được tối đa {maximum} ký tự.")
    current = getattr(entry, field.key)
    if current != data.expected_label:
        raise HTTPException(409, "Danh mục đã thay đổi. Hãy tải lại dữ liệu.")
    if current == data.label:
        return {"id": entry.id, "label": current}
    changed = db.execute(update(model).where(model.id == entry.id, field == data.expected_label)
                         .values({field.key: data.label}))
    if not changed.rowcount:
        raise HTTPException(409, "Danh mục đã thay đổi. Hãy tải lại dữ liệu.")
    record_admin_event(db, admin.id, "taxonomy.rename", entry.id,
                       {"kind": kind, "before": data.expected_label, "after": data.label, "reason": data.reason})
    commit_or_conflict(db, "Danh mục vừa thay đổi. Hãy tải lại dữ liệu.")
    return {"id": entry.id, "label": data.label}


@router.get("/jobs")
def list_jobs(admin: Admin, db: Database, status: JobStatus | None = None, job_id: UUID | None = None,
              offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)):
    query = select(AIDigitizeJob.id, AIDigitizeJob.status, AIDigitizeJob.file_type,
                   AIDigitizeJob.created_at, AIDigitizeJob.updated_at)
    if status:
        query = query.where(AIDigitizeJob.status == status)
    if job_id:
        query = query.where(AIDigitizeJob.id == str(job_id))
    rows = db.execute(query.order_by(AIDigitizeJob.updated_at.desc(), AIDigitizeJob.id)
                      .offset(offset).limit(limit + 1)).mappings().all()
    return {"items": [dict(row) for row in rows[:limit]], "has_more": len(rows) > limit}


@router.get("/audit")
def list_audit(admin: Admin, db: Database, offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)):
    rows = db.scalars(select(AdminEvent).order_by(AdminEvent.created_at.desc(), AdminEvent.id)
                      .offset(offset).limit(limit + 1)).all()
    return {"items": [{"actor_id": row.actor_id, "action": row.action, "target_id": row.target_id,
                       "details": row.details, "created_at": row.created_at} for row in rows[:limit]],
            "has_more": len(rows) > limit}


def profile_view(service, row):
    return {"service": service, "profiles": [DEFAULT, *sorted(configured_profiles(service))],
            "active": row.active_profile if row else DEFAULT, "previous": row.previous_profile if row else DEFAULT,
            "revision": row.revision if row else 0}


@router.get("/services")
def list_services(admin: Admin, db: Database):
    return [profile_view(service, db.get(ServiceSelection, service)) for service in ("ai", "tectonic")]


def _validate_profile(service, profile):
    if profile != DEFAULT and profile not in configured_profiles(service):
        raise HTTPException(422, "Cấu hình chưa được khai báo trên máy chủ.")


def check_profile(service, profile):
    if service == "ai":
        provider = AIProviderService()
        if profile != DEFAULT:
            provider.model = configured_profiles(service)[profile]
        if not provider.is_configured():
            return False
        questions, _ = provider.digitize_exam("Câu 1. Kết quả của 2 + 2 là? A. 3 B. 4 C. 5 D. 6. Đáp án: B.")
        return bool(questions)

    latex = r"\documentclass{article}\begin{document}Quesy Tectonic test.\end{document}"
    with TemporaryDirectory(prefix="quesy-tectonic-probe-") as directory:
        output = Path(directory) / "sample.pdf"
        endpoint = tectonic_url(profile)
        if endpoint:
            succeeded, _, _ = compile_with_remote_tectonic_api(latex, output, api_url=endpoint)
        else:
            succeeded, _, _ = compile_with_tectonic(latex, output)
        return succeeded and output.is_file()


@router.post("/services/{service}/test")
def test_profile(service: Service, payload: ProfileRequest, admin: Admin, db: Database):
    _validate_profile(service, payload.profile)
    row = db.get(ServiceSelection, service)
    revision = row.revision if row else 0
    try:
        succeeded = check_profile(service, payload.profile)
    except Exception:
        succeeded = False
    if not succeeded:
        raise HTTPException(502, "Thử dịch vụ bằng mẫu thất bại. Cấu hình đang dùng vẫn có hiệu lực.")
    proof = create_access_token({"purpose": "admin.service.test", "admin_id": admin.id,
                                 "service": service, "profile": payload.profile, "revision": revision},
                                expires_delta=timedelta(minutes=5))
    return {"ok": True, "proof": proof}


@router.put("/services/{service}")
def activate_profile(service: Service, payload: ProfileActivation, admin: Admin, db: Database):
    _validate_profile(service, payload.profile)
    proof = decode_access_token(payload.proof) or {}
    if (proof.get("purpose"), proof.get("admin_id"), proof.get("service"), proof.get("profile")) != (
            "admin.service.test", admin.id, service, payload.profile):
        raise HTTPException(422, "Hãy thử lại cấu hình trước khi kích hoạt.")
    row = db.get(ServiceSelection, service)
    previous = row.active_profile if row else DEFAULT
    revision = row.revision if row else 0
    if proof.get("revision") != revision:
        raise HTTPException(409, "Cấu hình đã thay đổi. Hãy thử lại.")
    if previous == payload.profile:
        return profile_view(service, row)
    if row is None:
        db.add(ServiceSelection(service=service, active_profile=payload.profile,
                                previous_profile=previous, revision=1))
    else:
        changed = db.execute(update(ServiceSelection).where(ServiceSelection.service == service,
                             ServiceSelection.revision == revision).values(
                                 active_profile=payload.profile, previous_profile=previous, revision=revision + 1))
        if not changed.rowcount:
            raise HTTPException(409, "Cấu hình vừa thay đổi. Hãy thử lại.")
    record_admin_event(db, admin.id, "service.activate", service,
                       {"before": previous, "after": payload.profile, "reason": payload.reason})
    commit_or_conflict(db, "Cấu hình vừa thay đổi. Hãy thử lại.")
    return profile_view(service, db.get(ServiceSelection, service))


@router.get("/backups")
def list_backups(admin: Admin):
    return sorted(admin_backup.list_backups(), key=lambda entry: entry["created"], reverse=True)


@router.post("/backups", status_code=201)
def make_backup(payload: ConfirmedOperation, admin: Admin, db: Database):
    check_password(admin, payload.password)
    actor, bind = admin.id, db.get_bind()
    db.rollback()
    try:
        result = admin_backup.create_backup(bind)
    except (OSError, ValueError, TypeError, SQLAlchemyError, BadZipFile, CompressionError) as error:
        raise HTTPException(503, "Không tạo được bản sao. Kiểm tra dung lượng hoặc thử lại.") from error
    record_admin_event(db, actor, "backup.create", result["id"], {"reason": payload.reason})
    try:
        db.commit()
    except SQLAlchemyError as error:
        admin_backup.remove_backup(result["id"])
        raise HTTPException(503, "Không ghi được nhật ký tạo bản sao.") from error
    return result


@router.post("/backups/{backup_id}/rehearse")
def rehearse_backup(backup_id: UUID, payload: ConfirmedOperation, admin: Admin, db: Database):
    check_password(admin, payload.password)
    actor = admin.id
    db.rollback()
    try:
        result = admin_backup.rehearse_backup(str(backup_id))
    except FileNotFoundError as error:
        raise HTTPException(404, "Không tìm thấy bản sao.") from error
    except (OSError, ValueError, KeyError, TypeError, SQLAlchemyError, BadZipFile, CompressionError) as error:
        record_admin_event(db, actor, "backup.invalid", str(backup_id), {"reason": payload.reason})
        db.commit()
        raise HTTPException(409, "Bản sao không vượt qua kiểm tra hoặc diễn tập.") from error
    record_admin_event(db, actor, "backup.rehearse", result["id"], {"reason": payload.reason})
    db.commit()
    return result
