"""
Pytest global test configuration and fixtures.
Ensures deterministic environment variables for AI provider across local and CI runner environments.
"""

import os
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

# Match .github/workflows/ci.yml environment variables
os.environ.setdefault("AI_PROVIDER", "gemini")
os.environ.setdefault("AI_API_KEY", "")
os.environ.setdefault("ENABLE_DEMO_ACCOUNTS", "true")
os.environ.setdefault("PYTHONPATH", ".")

# Set the test database before importing any module that loads the app configuration.
_test_database = None
os.environ["ENVIRONMENT"] = "test"
if not os.environ.get("QUESY_TEST_DATABASE_URL"):
    _test_database = TemporaryDirectory(prefix="quesy-pytest-")
    db_path = Path(_test_database.name) / "quesy.db"
    os.environ["QUESY_TEST_DATABASE_URL"] = f"sqlite:///{db_path.as_posix()}"

from backend.database import SessionLocal, init_db
from backend.seed_data import seed_database
from backend.services.ai_provider_service import default_ai_provider_service


def pytest_configure(config):
    init_db()
    with SessionLocal() as db:
        seed_database(db)


def pytest_unconfigure(config):
    if _test_database:
        from backend.database import engine

        engine.dispose()
        _test_database.cleanup()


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
