from contextvars import ContextVar
from copy import copy
import json
import os

from sqlalchemy import select

from backend.models import ServiceSelection

DEFAULT = "default"
_active_profiles = ContextVar("active_service_profiles", default={})


def configured_profiles(service):
    if service == "ai":
        models = os.getenv("QUESY_AI_MODELS", "").split(",")
        return {name: name for raw in models if (name := raw.strip()) and name != DEFAULT}
    try:
        endpoints = json.loads(os.getenv("QUESY_TECTONIC_ENDPOINTS", "{}"))
    except ValueError:
        return {}
    if not isinstance(endpoints, dict):
        return {}
    return {name: url for name, url in endpoints.items()
            if name != DEFAULT and isinstance(url, str) and url.startswith(("http://", "https://"))}


def load_service_profiles(db):
    return {entry.service: entry.active_profile for entry in db.scalars(select(ServiceSelection))}


def set_service_profiles(profiles):
    return _active_profiles.set(profiles)


def reset_service_profiles(token):
    _active_profiles.reset(token)


def selected_ai_service(service):
    profile = _active_profiles.get().get("ai")
    model = configured_profiles("ai").get(profile)
    if model is None or model == service.model:
        return service
    selected = copy(service)
    selected.model = model
    return selected


def tectonic_url(profile=None):
    name = profile if profile is not None else _active_profiles.get().get("tectonic")
    configured = configured_profiles("tectonic").get(name)
    return configured or os.getenv("LATEX_API_URL") or os.getenv("TECTONIC_API_URL")
