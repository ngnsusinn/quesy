"""Grant ADMIN to an existing, active Quesy account in the configured database."""
import argparse

from backend.database import SessionLocal
from backend.models import AccountRevision, User
from backend.services.admin_audit import record_admin_event
from backend.services.auth_service import DEMO_EMAILS


def grant_admin(db, email: str) -> bool:
    email = email.strip().lower()
    if email in DEMO_EMAILS:
        raise ValueError("Không cấp quyền theo cách này cho tài khoản mẫu.")
    db.lock("admin:accounts")
    user = db.query(User).filter(User.email == email).first()
    if not user or user.email.strip().lower() != email or not user.is_active or not user.hashed_password:
        raise ValueError("Cần có tài khoản đang hoạt động và có thể đăng nhập.")
    if user.role == "ADMIN":
        return False
    previous_role = user.role
    user.role = "ADMIN"
    revision = db.get(AccountRevision, user.id)
    if revision:
        revision.revision += 1
    else:
        db.add(AccountRevision(user_id=user.id, revision=1))
    record_admin_event(db, "system", "account.grant_admin", user.id,
                       {"before": {"role": previous_role}, "after": {"role": "ADMIN"}})
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("email")
    args = parser.parse_args()
    try:
        with SessionLocal.begin() as db:
            changed = grant_admin(db, args.email)
    except ValueError as error:
        raise SystemExit(str(error)) from None
    message = "Đã cấp quyền ADMIN" if changed else "Tài khoản đã có quyền ADMIN"
    print(f"{message} cho {args.email.strip().lower()}.")


if __name__ == "__main__":
    main()
