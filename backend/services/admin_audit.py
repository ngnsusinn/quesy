from backend.models import AdminEvent


def record_admin_event(db, actor_id, action, target_id, details):
    db.add(AdminEvent(actor_id=actor_id, action=action, target_id=target_id, details=details))
