import logging
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import timedelta
from uuid import uuid4

from pymongo.errors import PyMongoError

from backend.config import settings
from backend.database import get_database
from backend.mongo import utc_now
from backend.services.wallet import transaction, wallet_balance, wallet_entry

logger = logging.getLogger(__name__)
_billing_user = ContextVar("billing_user", default=None)


class BillingError(RuntimeError):
    def __init__(self, status_code, message):
        super().__init__(message)
        self.status_code = status_code


@contextmanager
def bill_ai_for(user_id):
    token = _billing_user.set(user_id)
    try:
        yield
    finally:
        _billing_user.reset(token)


def _count(value):
    if type(value) is not int or not 0 <= value <= 100_000_000:
        raise BillingError(502, "Nhà cung cấp AI không trả số token hợp lệ.")
    return value


def token_usage(result, usage_format):
    if not isinstance(result, dict):
        raise BillingError(502, "Nhà cung cấp AI không trả số token hợp lệ.")
    # Some compatible gateways forward Gemini's native result.
    if usage_format == "openai" and "usage" not in result and "usageMetadata" in result:
        usage_format = "gemini"
    usage = result.get("usageMetadata" if usage_format == "gemini" else "usage")
    if not isinstance(usage, dict):
        raise BillingError(502, "Nhà cung cấp AI không trả số token hợp lệ.")
    if usage_format == "gemini":
        return _count(usage.get("totalTokenCount"))
    if usage_format == "anthropic":
        cached = sum(_count(usage.get(key) or 0) for key in ("cache_read_input_tokens", "cache_creation_input_tokens"))
        return cached + _count(usage.get("input_tokens")) + _count(usage.get("output_tokens"))
    if "total_tokens" in usage:
        return _count(usage["total_tokens"])
    return _count(usage.get("prompt_tokens")) + _count(usage.get("completion_tokens"))


def ai_rate():
    rate = settings.AI_VND_PER_MILLION
    if not 0 < rate <= 1_000_000_000:
        raise BillingError(503, "Bảng giá AI chưa được cấu hình.")
    return rate


def _charge(db, user_id, call_id, total_tokens, provider, model, rate):
    # The tariff is VND per million tokens. Multiplication gives millionths of one VND.
    amount = total_tokens * rate
    details = {"provider": provider, "model": model, "total_tokens": total_tokens, "vnd_per_million_tokens": rate}
    entry = wallet_entry(f"ai:{call_id}", user_id, -amount, "AI_USAGE", details)

    def settle(session):
        db.wallet_entries.insert_one(entry, session=session)
        payment = db.wallets.update_one({"_id": user_id}, {"$inc": {"balance_micros": -amount}}, session=session)
        if payment.matched_count != 1:
            raise BillingError(503, "Chưa ghi được chi phí AI vào ví.")

    transaction(db, settle)


def request_ai(client, url, *, payload, provider, model=None, usage_format="openai", **kwargs):
    user_id = _billing_user.get()
    if not settings.AI_BILLING_ENABLED or user_id is None:
        response = client.post(url, json=payload, **kwargs)
        return response, response.json() if response.status_code == 200 else None

    if not user_id:
        raise BillingError(403, "Tác vụ AI cần có tài khoản sử dụng.")
    rate = ai_rate()
    db = get_database()
    call_id = str(uuid4())
    now = utc_now()
    # The lease serializes requests for one wallet and expires if a worker stops unexpectedly.
    until = now + timedelta(seconds=max(600, settings.AI_TIMEOUT * 2))
    try:
        claim = db.wallets.update_one(
            {"_id": user_id, "balance_micros": {"$gt": 0},
             "$or": [{"ai_call_until": None}, {"ai_call_until": {"$lte": now}}]},
            {"$set": {"ai_call_id": call_id, "ai_call_until": until}},
        )
        if not claim.matched_count:
            if wallet_balance(db, user_id) <= 0:
                raise BillingError(402, "Số dư ví đã hết. Hãy nạp tiền để tiếp tục sử dụng AI.")
            raise BillingError(409, "Đang có yêu cầu AI sử dụng ví này. Hãy thử lại sau khi yêu cầu hoàn tất.")

        try:
            response = client.post(url, json=payload, **kwargs)
            if response.status_code != 200:
                return response, None
            try:
                result = response.json()
            except ValueError as error:
                raise BillingError(502, "Nhà cung cấp AI không trả số token hợp lệ.") from error
            total_tokens = token_usage(result, usage_format)
            _charge(db, user_id, call_id, total_tokens, provider, model or payload["model"], rate)
            return response, result
        finally:
            try:
                db.wallets.update_one({"_id": user_id, "ai_call_id": call_id},
                                      {"$unset": {"ai_call_id": "", "ai_call_until": ""}})
            except PyMongoError:
                logger.warning("Could not release AI wallet lease %s", call_id)
    except PyMongoError as error:
        logger.error("AI billing storage error for %s (%s)", call_id, type(error).__name__)
        raise BillingError(503, "Chưa ghi được chi phí AI vào ví. Hãy thử lại sau.") from error
