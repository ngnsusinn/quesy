import hashlib
import hmac
import logging
import re
import time
from datetime import UTC
from typing import Annotated, Literal
from urllib.parse import urlencode
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from backend.config import settings
from backend.database import get_database, get_db
from backend.models import User
from backend.mongo import MongoSession
from backend.services.ai_billing import BillingError, ai_rate
from backend.services.auth_service import get_current_active_user, require_admin
from backend.services.wallet import confirm_topup, create_topup, wallet_balance, wallet_history

router = APIRouter(prefix="/api/v1", tags=["Wallet"])
logger = logging.getLogger(__name__)
Account = Annotated[User, Depends(get_current_active_user)]
Admin = Annotated[User, Depends(require_admin)]
Database = Annotated[MongoSession, Depends(get_db)]
PAYMENT_CODE = re.compile(r"(?<![A-Z0-9])QSY[A-F0-9]{20}(?![A-Z0-9])")
MIN_TOPUP_VND = 10_000
MAX_TOPUP_VND = 50_000_000


class TopupRequest(BaseModel):
    amount_vnd: int = Field(strict=True, ge=MIN_TOPUP_VND, le=MAX_TOPUP_VND)


class SePayTransaction(BaseModel):
    id: int = Field(strict=True, ge=0, lt=2**63)
    accountNumber: str = Field(max_length=40)
    subAccount: str | None = Field(default=None, max_length=40)
    transferType: Literal["in", "out"]
    transferAmount: int = Field(strict=True, gt=0, lt=2**63)
    code: str | None = Field(default=None, max_length=128)
    content: str = Field(default="", max_length=8192)


def _topup_enabled():
    return bool(settings.SEPAY_BANK and settings.SEPAY_ACCOUNT_NUMBER and settings.SEPAY_WEBHOOK_SECRET)


def _topup_view(order):
    result = {key: order[key] for key in ("amount_vnd", "bank")}
    result["account_number"] = order.get("virtual_account") or order["account_number"]
    result.update(code=order["_id"], created_at=order["created_at"].replace(tzinfo=UTC))
    if paid_at := order.get("paid_at"):
        result.update(status="PAID", paid_at=paid_at.replace(tzinfo=UTC))
    else:
        params = urlencode({"acc": result["account_number"], "bank": order["bank"],
                            "amount": order["amount_vnd"], "des": order["_id"]})
        result.update(status="PENDING", qr_url=f"https://vietqr.app/img?{params}")
    return result


def _wallet_view(db, user_id, offset, limit):
    rows, has_more = wallet_history(db.wallet_entries, user_id, offset, limit)
    entries = []
    for row in rows:
        details = row["details"]
        if row["kind"] == "AI_USAGE":
            total_tokens = details.get("total_tokens")
            if total_tokens is None:
                total_tokens = details.get("input_tokens", 0) + details.get("output_tokens", 0)
            details = {"model": details["model"], "total_tokens": total_tokens}
        entries.append({"kind": row["kind"], "amount_micros": row["amount_micros"], "details": details,
                        "id": row["_id"], "created_at": row["created_at"].replace(tzinfo=UTC)})
    return {"balance_micros": wallet_balance(db, user_id), "entries": entries, "has_more": has_more}


@router.get("/wallet")
def get_wallet(user: Account, db: Database, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    result = _wallet_view(db.database, user.id, offset, limit)
    rate = None
    if settings.AI_BILLING_ENABLED:
        try:
            rate = ai_rate()
        except BillingError:
            pass
    return {**result, "billing_enabled": settings.AI_BILLING_ENABLED, "vnd_per_million_tokens": rate,
            "topup_enabled": _topup_enabled(), "min_topup_vnd": MIN_TOPUP_VND, "max_topup_vnd": MAX_TOPUP_VND}


@router.get("/wallet/topups")
def get_topups(user: Account, db: Database, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    rows, has_more = wallet_history(db.database.wallet_topups, user.id, offset, limit)
    return {"items": [_topup_view(row) for row in rows], "has_more": has_more}


@router.post("/wallet/topups", status_code=201)
def new_topup(data: TopupRequest, user: Account, db: Database):
    if not _topup_enabled():
        raise HTTPException(503, "Chưa cấu hình nạp tiền qua SePay.")
    return _topup_view(create_topup(db.database, user.id, data.amount_vnd))


@router.get("/wallet/topups/{code}")
def get_topup(code: str, user: Account, db: Database):
    order = db.database.wallet_topups.find_one({"_id": code, "user_id": user.id})
    if not order:
        raise HTTPException(404, "Không tìm thấy yêu cầu nạp tiền.")
    return _topup_view(order)


@router.get("/admin/accounts/{user_id}/wallet")
def admin_wallet(user_id: UUID, admin: Admin, db: Database,
                 offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    user = db.get(User, str(user_id))
    if user is None:
        raise HTTPException(404, "Không tìm thấy tài khoản.")
    return _wallet_view(db.database, user.id, offset, limit)


@router.post("/wallet/sepay/webhook")
async def sepay_webhook(request: Request):
    if not settings.SEPAY_WEBHOOK_SECRET:
        raise HTTPException(503, "Chưa cấu hình webhook SePay.")
    timestamp = request.headers.get("X-SePay-Timestamp", "")
    signature = request.headers.get("X-SePay-Signature", "")
    if not re.fullmatch(r"[0-9]{1,12}", timestamp) or abs(time.time() - int(timestamp)) > 300:
        raise HTTPException(401, "Thời điểm ký webhook không hợp lệ.")
    if not re.fullmatch(r"sha256=[0-9a-f]{64}", signature):
        raise HTTPException(401, "Chữ ký webhook không hợp lệ.")

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 32 * 1024:
            raise HTTPException(413, "Webhook quá lớn.")
        body.extend(chunk)
    signing_input = timestamp.encode("ascii") + b"." + body
    expected = hmac.new(settings.SEPAY_WEBHOOK_SECRET.encode(), signing_input, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, "sha256=" + expected):
        raise HTTPException(401, "Chữ ký webhook không hợp lệ.")
    try:
        payment = SePayTransaction.model_validate_json(body)
    except ValidationError:
        raise HTTPException(422, "Dữ liệu webhook SePay không hợp lệ.") from None

    if payment.id and payment.transferType == "in":
        codes = set(PAYMENT_CODE.findall(payment.content.upper()))
        if payment.code and PAYMENT_CODE.fullmatch(payment.code.upper()):
            codes.add(payment.code.upper())
        if len(codes) == 1:
            code = codes.pop()

            def settle():
                return confirm_topup(get_database(), code, str(payment.id), payment.accountNumber,
                                     payment.subAccount, payment.transferAmount)

            result = await run_in_threadpool(settle)
            if result == "unmatched":
                logger.warning("Unmatched SePay wallet transaction %s", payment.id)
        elif codes:
            logger.warning("Ambiguous SePay wallet transaction %s", payment.id)
    return {"success": True}
