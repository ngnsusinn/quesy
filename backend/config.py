import os
from pathlib import Path
from typing import List
from dotenv import load_dotenv

# Base Directory of the Project
BASE_DIR = Path(__file__).resolve().parent.parent

# Load environment variables from .env if present
load_dotenv(BASE_DIR / ".env")

# Storage Directories
SERVERLESS = os.getenv("QUESY_SERVERLESS", os.getenv("VERCEL", "")) == "1"
OBJECT_BUCKET = os.getenv("QUESY_S3_BUCKET", "").strip()
STORAGE_DIR = Path(os.getenv(
    "QUESY_STORAGE_DIR", "/tmp/quesy" if SERVERLESS else str(BASE_DIR / "storage")
)).resolve()
UPLOADS_DIR = STORAGE_DIR / "uploads"
ASSETS_DIR = STORAGE_DIR / "assets"
EXPORTS_DIR = STORAGE_DIR / "exports"

# Ensure all critical storage paths exist
for _path in [STORAGE_DIR, UPLOADS_DIR, ASSETS_DIR, EXPORTS_DIR]:
    _path.mkdir(parents=True, exist_ok=True)


class Settings:
    """Application Configuration Settings for Quesy."""

    # Application Information
    APP_NAME: str = "Quesy"
    APP_VERSION: str = "2.0.0"
    API_V1_PREFIX: str = "/api/v1"
    DESCRIPTION: str = (
        "AI-Powered Exam Management & Standardization Platform conforming to "
        "Vietnam MoET Circular 32/2018/TT-BGDDT and Decision 764/QD-BGDDT (2025 format)."
    )

    # Environment & Security
    ENVIRONMENT: str = os.getenv("ENVIRONMENT", "development")
    DEBUG: bool = os.getenv("DEBUG", "true").lower() in ("true", "1", "yes")
    SECRET_KEY: str = os.getenv("SECRET_KEY", "")
    ENABLE_DEMO_ACCOUNTS: bool = os.getenv("ENABLE_DEMO_ACCOUNTS", "false").lower() in ("true", "1", "yes")

    # Database Configuration
    DATABASE_URL: str = os.getenv("DATABASE_URL", "").strip()
    DATABASE_SSL_CA_PEM: str = os.getenv("DATABASE_SSL_CA_PEM", "")
    DATABASE_SSL_VERIFY_IDENTITY: bool = os.getenv("DATABASE_SSL_VERIFY_IDENTITY", "true").lower() != "false"

    # Storage Paths
    BASE_DIR: Path = BASE_DIR
    STORAGE_DIR: Path = STORAGE_DIR
    UPLOADS_DIR: Path = UPLOADS_DIR
    ASSETS_DIR: Path = ASSETS_DIR
    EXPORTS_DIR: Path = EXPORTS_DIR

    # Uploads & Assets Limits
    MAX_UPLOAD_SIZE_MB: int = int(os.getenv("MAX_UPLOAD_SIZE_MB", "50"))
    ALLOWED_EXTENSIONS: List[str] = [
        ".docx",
        ".doc",
        ".pdf",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
    ]

    # AI & Vector Embeddings
    EMBEDDING_MODEL: str = os.getenv("EMBEDDING_MODEL", "text-embedding-3-small")
    EMBEDDING_DIM: int = 1536
    SIMILARITY_WARN_THRESHOLD: float = 0.80
    SIMILARITY_BLOCK_THRESHOLD: float = 0.90

    # Online AI Provider Configuration (Loaded from .env)
    # Supported: openai | gemini | anthropic | openrouter | custom
    # Default: High-performance local cluster armbian:8317 with gemini-3.8-flash-high & key 123
    AI_PROVIDER: str = os.getenv("AI_PROVIDER", "custom").lower()
    AI_API_KEY: str = (
        os.getenv("AI_API_KEY", "")
        or os.getenv("GEMINI_API_KEY", "")
        or os.getenv("OPENAI_API_KEY", "")
        or os.getenv("ANTHROPIC_API_KEY", "")
        or os.getenv("OPENROUTER_API_KEY", "")
    )
    AI_MODEL: str = os.getenv("AI_MODEL", "gemini-3.8-flash-high")
    AI_BASE_URL: str = os.getenv("AI_BASE_URL", "http://armbian:8317/v1")
    AI_MAX_TOKENS: int = int(os.getenv("AI_MAX_TOKENS", "8192"))
    AI_TEMPERATURE: float = float(os.getenv("AI_TEMPERATURE", "0.1"))
    AI_TIMEOUT: float = float(os.getenv("AI_TIMEOUT", "60.0"))

    # MathJax LaTeX Engine settings
    USE_MATHJAX: bool = os.getenv("USE_MATHJAX", "true").lower() in ("true", "1", "yes")

    # Decision 764/QĐ-BGDĐT Stepwise Scoring Rule for True/False 4-Statement Questions
    # 1 correct = 0.1, 2 correct = 0.25, 3 correct = 0.5, 4 correct = 1.0 (per 1.0 point scale)
    TF_STEPWISE_POINTS: dict = {
        1: 0.10,
        2: 0.25,
        3: 0.50,
        4: 1.00,
    }


settings = Settings()
