import logging
from typing import Optional
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath
from fastapi import BackgroundTasks, FastAPI, UploadFile, File, Form, Depends, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from pymongo.errors import PyMongoError
from sqlalchemy.exc import IntegrityError
from backend.mongo import MongoSession as Session

from backend.config import SERVERLESS, STORAGE_DIR

from backend.database import init_db, SessionLocal, get_db
from backend.models import User
from backend.seed_data import seed_database
from backend.routers import taxonomy, questions, digitize, matrix, exams, composer, auth, grading, admin, wallet
from backend.services.ai_billing import bill_ai_for
from backend.services.auth_service import get_current_active_user
from backend.services.hosted_jobs import router as jobs_router
from backend.services.object_storage import IMAGE_TYPES, object_store, router as uploads_router
from backend.services.admin_settings import load_service_profiles, reset_service_profiles, set_service_profiles

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger("quesy")

from fastapi.responses import FileResponse, JSONResponse, Response

# Workspace paths
BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_STATIC_DIR = BASE_DIR / "frontend" / "static"
KATEX_DIST_DIR = BASE_DIR / "node_modules" / "katex" / "dist"

def initialize_local_database():
    init_db()
    with SessionLocal() as db:
        seed_database(db)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize MongoDB collections and seed initial data for local deployments."""
    if SERVERLESS:
        from backend.services.hosted_jobs import validate_hosted_settings

        validate_hosted_settings()
    else:
        logger.info("Initializing Quesy MongoDB collections...")
        await run_in_threadpool(initialize_local_database)

    yield
    logger.info("Quesy API shutting down...")


app = FastAPI(
    title="QUESY Exam Management & AI Digitization API",
    description="Hệ thống Quản lý Đề thi & Ngân hàng Câu hỏi Tích hợp AI Số hoá theo Thông tư 32/2018/TT-BGDĐT",
    version="2.0.0",
    lifespan=lifespan
)


@app.exception_handler(IntegrityError)
async def database_conflict(request: Request, error: IntegrityError):
    return JSONResponse(status_code=409, content={"detail": "Dữ liệu vừa thay đổi hoặc có liên kết không hợp lệ."})


@app.exception_handler(PyMongoError)
async def database_unavailable(request: Request, error: PyMongoError):
    logger.error("MongoDB operation failed (%s)", type(error).__name__)
    return JSONResponse(status_code=503, content={"detail": "Cơ sở dữ liệu chưa sẵn sàng."})


# CORS Middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Public UI assets
if KATEX_DIST_DIR.is_dir():
    app.mount("/static/vendor/katex", StaticFiles(directory=KATEX_DIST_DIR), name="katex")
if FRONTEND_STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_STATIC_DIR)), name="static")

async def use_service_profiles(db: Session = Depends(get_db)):
    # Keep the selection stable for this request and the work it schedules.
    profiles = await run_in_threadpool(load_service_profiles, db)
    token = set_service_profiles(profiles)
    try:
        yield
    finally:
        reset_service_profiles(token)


async def use_billing_account(user: User = Depends(get_current_active_user)):
    with bill_ai_for(user.id):
        yield


session_required = [Depends(get_current_active_user)]
service_required = [*session_required, Depends(use_service_profiles)]
for router in (taxonomy.router, matrix.router, matrix.router_singular, grading.router):
    app.include_router(router, dependencies=session_required)
for router in (digitize.router, exams.router):
    app.include_router(router, dependencies=service_required)
app.include_router(questions.router, dependencies=[Depends(use_billing_account)])
app.include_router(composer.router, dependencies=[Depends(use_billing_account), Depends(use_service_profiles)])
app.include_router(auth.router)
app.include_router(admin.router)
app.include_router(wallet.router)
app.include_router(uploads_router)
app.include_router(jobs_router)


@app.middleware("http")
async def prevent_private_caching(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith(("/api/v1/", "/storage/assets/", "/assets/")):
        response.headers["Cache-Control"] = "private, no-store"
    return response


@app.api_route("/assets/{asset_path:path}", methods=["GET", "HEAD"],
               dependencies=session_required, include_in_schema=False)
@app.api_route("/storage/assets/{asset_path:path}", methods=["GET", "HEAD"],
               dependencies=session_required, name="storage_assets", include_in_schema=False)
def get_storage_asset(asset_path: str, request: Request):
    if SERVERLESS:
        path = PurePosixPath(asset_path)
        if path.is_absolute() or ".." in path.parts or path.suffix.lower() not in IMAGE_TYPES:
            raise HTTPException(404, "Asset not found")
        key = f"assets/{path.as_posix()}"
        store = object_store()
        if not store.info(key):
            raise HTTPException(404, "Asset not found")
        return store.redirect(key, method=request.method)

    root = (STORAGE_DIR / "assets").resolve()
    try:
        target = (root / asset_path).resolve()
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail="Asset not found")
    if not target.is_relative_to(root) or not target.is_file():
        raise HTTPException(status_code=404, detail="Asset not found")
    return FileResponse(target)


@app.post("/api/v1/upload", status_code=status.HTTP_201_CREATED, tags=["Digitize"],
          dependencies=service_required)
async def direct_upload_endpoint(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    subject_id: Optional[str] = Form(None),
    grade_id: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_active_user)
):
    result = await digitize.upload_document(
        background_tasks=background_tasks, file=file, files=None,
        subject_id=subject_id, grade_id=grade_id, pipeline_mode="standard", sync=False, db=db, user=user,
    )
    return {**result, "questions_count": 0}


@app.get("/health", tags=["Health"])
@app.get("/api/v1/health", tags=["Health"])
def health_check(db: Session = Depends(get_db)):
    """Health check endpoint to verify API and database readiness."""
    try:
        db.database.command("ping")
        if not db.database.list_collection_names(filter={"name": "ai_digitize_jobs"}):
            raise HTTPException(503, "Cơ sở dữ liệu chưa được khởi tạo.")
        db.database["ai_digitize_jobs"].find_one({}, {"_id": 1})
    except PyMongoError:
        raise HTTPException(503, "Cơ sở dữ liệu chưa sẵn sàng.")
    return {
        "status": "healthy",
        "service": "quesy-api",
        "database": "mongodb",
        "version": "2.0.0",
        "standard": "Circular 32/2018/TT-BGDĐT & Decision 764/QĐ-BGDĐT"
    }


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return Response(status_code=204)


@app.get("/manifest.json", include_in_schema=False)
def get_manifest():
    p = BASE_DIR / "frontend" / "manifest.json"
    if p.exists():
        return FileResponse(p, media_type="application/manifest+json")
    return Response(status_code=404)


@app.get("/sw.js", include_in_schema=False)
def get_service_worker():
    p = BASE_DIR / "frontend" / "sw.js"
    if p.exists():
        return FileResponse(
            p,
            media_type="application/javascript",
            headers={"Cache-Control": "no-cache, no-store, must-revalidate"}
        )
    return Response(status_code=404)


@app.get("/", tags=["Frontend"])
@app.get("/dashboard", tags=["Frontend"])
@app.get("/composer", tags=["Frontend"])
@app.get("/soan-de", tags=["Frontend"])
@app.get("/digitize", tags=["Frontend"])
@app.get("/digitize-test", tags=["Frontend"])
@app.get("/bank", tags=["Frontend"])
@app.get("/itembank", tags=["Frontend"])
@app.get("/matrix", tags=["Frontend"])
@app.get("/shuffler", tags=["Frontend"])
@app.get("/grading", tags=["Frontend"])
@app.get("/admin", tags=["Frontend"])
@app.get("/wallet", tags=["Frontend"])
def root():
    index_file = BASE_DIR / "frontend" / "index.html"
    if index_file.exists():
        return FileResponse(
            index_file,
            headers={"Cache-Control": "no-cache, no-store, must-revalidate"}
        )
    return {
        "name": "QUESY Exam Management & AI Digitization API",
        "version": "2.0.0",
        "docs_url": "/docs",
        "health_url": "/health",
        "taxonomy_tree_url": "/api/v1/taxonomy/tree"
    }


@app.get("/api", tags=["Root"])
def api_root():
    return {
        "name": "QUESY Exam Management & AI Digitization API",
        "version": "2.0.0",
        "docs_url": "/docs",
        "health_url": "/health",
        "taxonomy_tree_url": "/api/v1/taxonomy/tree"
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("backend.main:app", host="0.0.0.0", port=8000, reload=True)
