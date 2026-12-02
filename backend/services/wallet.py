from uuid import uuid4

from pymongo import DESCENDING
from pymongo.errors import DuplicateKeyError
from pymongo.read_concern import ReadConcern

from backend.config import settings
from backend.mongo import COLLATION, MAJORITY, utc_now

MICROS_PER_VND = 1_000_000
NEWEST_FIRST = [("created_at", DESCENDING), ("_id", DESCENDING)]


def transaction(db, callback):
    with db.client.start_session() as session:
        return session.with_transaction(callback, read_concern=ReadConcern("snapshot"), write_concern=MAJORITY)


def wallet_balance(db, user_id):
    row = db.wallets.find_one({"_id": user_id}, {"balance_micros": 1})
    return row["balance_micros"] if row else 0


def wallet_history(collection, user_id, offset, limit):
    rows = list(collection.find({"user_id": user_id}, collation=COLLATION)
                .sort(NEWEST_FIRST).skip(offset).limit(limit + 1))
    return rows[:limit], len(rows) > limit


def create_topup(db, user_id, amount_vnd):
    db.wallets.update_one({"_id": user_id}, {"$setOnInsert": {"user_id": user_id, "balance_micros": 0}}, upsert=True)
    code = "QSY" + uuid4().hex[:20].upper()
    order = {
        "_id": code, "id": code, "user_id": user_id, "amount_vnd": amount_vnd,
        "bank": settings.SEPAY_BANK, "account_number": settings.SEPAY_ACCOUNT_NUMBER,
        "virtual_account": settings.SEPAY_VIRTUAL_ACCOUNT or None, "created_at": utc_now(),
    }
    db.wallet_topups.insert_one(order)
    return order


def wallet_entry(entry_id, user_id, amount_micros, kind, details):
    return {"_id": entry_id, "id": entry_id, "user_id": user_id, "amount_micros": amount_micros,
            "kind": kind, "details": details, "created_at": utc_now()}


def confirm_topup(db, code, transaction_id, account_number, virtual_account, amount_vnd):
    entry_id = f"sepay:{transaction_id}"

    def settle(session):
        if db.wallet_entries.find_one({"_id": entry_id}, session=session):
            return "duplicate"
        order = db.wallet_topups.find_one_and_update(
            {"_id": code, "paid_at": None, "account_number": account_number,
             "virtual_account": {"$in": [None, virtual_account]}, "amount_vnd": amount_vnd},
            {"$set": {"paid_at": utc_now(), "sepay_transaction_id": transaction_id}}, session=session,
        )
        if not order:
            return "unmatched"
        amount = amount_vnd * MICROS_PER_VND
        user_id = order["user_id"]
        db.wallet_entries.insert_one(wallet_entry(entry_id, user_id, amount, "TOPUP", {"code": code}), session=session)
        result = db.wallets.update_one({"_id": user_id}, {"$inc": {"balance_micros": amount}}, session=session)
        if result.matched_count != 1:
            raise RuntimeError("Wallet missing for SePay top-up")
        return "paid"

    try:
        return transaction(db, settle)
    except DuplicateKeyError:
        # Another delivery can claim the same transaction ID while processing a different order.
        if db.wallet_entries.find_one({"_id": entry_id}):
            return "duplicate"
        raise
