"""
Pytest global test configuration and fixtures.
Ensures deterministic environment variables for AI provider across local and CI runner environments.
"""

import os
from uuid import uuid4

import pytest

# Match .github/workflows/ci.yml environment variables
os.environ.setdefault("AI_PROVIDER", "gemini")
os.environ.setdefault("AI_API_KEY", "")
os.environ.setdefault("ENABLE_DEMO_ACCOUNTS", "true")
os.environ.setdefault("PYTHONPATH", ".")

# Never use the configured application database for tests.
os.environ["ENVIRONMENT"] = "test"
os.environ["QUESY_AI_BILLING_ENABLED"] = "false"
os.environ["QUESY_TEST_MONGODB_DATABASE"] = f"quesy_test_{uuid4().hex}"

from backend.database import SessionLocal, get_database, init_db
from backend.seed_data import seed_database
from backend.services.ai_provider_service import default_ai_provider_service


def pytest_configure(config):
    init_db()
    with SessionLocal() as db:
        seed_database(db)


def pytest_unconfigure(config):
    database = get_database()
    database.client.drop_database(database.name)
    database.client.close()


@pytest.fixture(scope="module")
def isolated_database():
    database = get_database().client[f"quesy_test_{uuid4().hex}"]
    init_db(database)
    try:
        yield database
    finally:
        database.client.drop_database(database.name)


@pytest.fixture(autouse=True)
def reset_default_ai_provider_env(monkeypatch):
    """Ensure tests run with unconfigured AI provider unless test explicitly mocks or configures it."""
    # Check if this test specifically mocks default_ai_provider_service
    # If not, ensure clean defaults
    if not os.environ.get("USE_LIVE_AI"):
        monkeypatch.setattr(default_ai_provider_service, "api_key", os.environ.get("AI_API_KEY", ""))
        monkeypatch.setattr(default_ai_provider_service, "provider", os.environ.get("AI_PROVIDER", "gemini"))
        if default_ai_provider_service.provider == "gemini":
            monkeypatch.setattr(default_ai_provider_service, "base_url", "")

    yield
