import os
import re
import json
import shutil
import uuid
from functools import partial
from html import escape
from urllib.parse import quote
from pathlib import Path
from typing import List, Optional, Any, Dict
from pydantic import BaseModel, Field, ConfigDict
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, BackgroundTasks, status, Query
from fastapi.responses import FileResponse, HTMLResponse
from sqlalchemy.orm import Session
from sqlalchemy import update
from backend.config import settings
from backend.database import get_db
from backend.models import AIDigitizeJob, Question, QuestionOption, SubStatement, LearningOutcome, User
from backend.services.ai_parser import process_digitize_job, process_digitize_job_2pass, parse_document_file
from backend.services.tagging_service import suggest_auto_tagging
from backend.services.latex_converter import extract_and_convert_docx_content
from backend.services.ai_provider_service import default_ai_provider_service
from backend.services.admin_settings import selected_ai_service
from backend.services.auth_service import get_current_active_user

router = APIRouter(prefix="/api/v1/digitize", tags=["Digitize"])

STORAGE_UPLOADS_DIR = Path(__file__).resolve().parent.parent.parent / "storage" / "uploads"
STORAGE_UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
STORAGE_ASSETS_DIR = Path(__file__).resolve().parent.parent.parent / "storage" / "assets"
STORAGE_ASSETS_DIR.mkdir(parents=True, exist_ok=True)

# In-memory thread-safe progress tracker for real-time frontend status updates
JOB_PROGRESS: Dict[str, Dict[str, Any]] = {}

def get_owned_job(db: Session, job_id: str, user: User) -> AIDigitizeJob:
    job = db.query(AIDigitizeJob).filter(AIDigitizeJob.id == job_id, AIDigitizeJob.owner_id == user.id).first()
    if not job:
        raise HTTPException(404, "Không tìm thấy tác vụ số hóa.")
    return job


def set_job_progress(job_id: str, percent: int, stage_text: str):
    """Updates live progress percentage and description for an AIDigitizeJob."""
    existing = JOB_PROGRESS.get(job_id, {})
    JOB_PROGRESS[job_id] = {
        **existing,
        "percent": max(0, min(100, int(percent))),
        "stage": stage_text
    }


# ==========================================
# PYDANTIC SCHEMAS
# ==========================================

class DigitizeJobResponse(BaseModel):
    id: str
    filename: str
    file_type: str
    subject_id: Optional[str] = None
    grade_id: Optional[str] = None
    status: str
    confidence_score: float
    extracted_questions: List[Dict[str, Any]] = []
    error_message: Optional[str] = None
    preview_url: Optional[str] = None
    preview_images: List[str] = []
    total_pages: int = 1
    ai_provider: Optional[str] = None
    ai_model: Optional[str] = None
    pipeline_mode: Optional[str] = "standard"
    detected_figures: Optional[List[Dict[str, Any]]] = []
    progress_percent: Optional[int] = 0
    progress_stage: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class CommitOptionPayload(BaseModel):
    label: str
    content: str
    is_correct: bool = False
    is_fixed: bool = False
    order_index: int = 0


class CommitSubStatementPayload(BaseModel):
    label: str
    content: str
    is_true: Optional[bool] = None
    correct_answer: Optional[str] = None
    explanation: Optional[str] = None
    order_index: int = 0


class CommitQuestionItem(BaseModel):
    stem: str
    item_format: str = "SINGLE_CHOICE"
    cognitive_level: str = "RECOGNITION"
    learning_outcome_id: Optional[str] = None
    problem_archetype_id: Optional[str] = None
    explanation: Optional[str] = None
    source_reference: Optional[str] = None
    options: Optional[List[CommitOptionPayload]] = []
    sub_statements: Optional[List[CommitSubStatementPayload]] = []
    short_answer_value: Optional[str] = None
    tolerance: float = Field(default=0, ge=0)
    image_urls: List[str] = Field(default_factory=list)


class CommitJobRequest(BaseModel):
    questions: Optional[List[CommitQuestionItem]] = None
    default_learning_outcome_id: Optional[str] = None
    status: str = "APPROVED"


class CommitJobResponse(BaseModel):
    job_id: str
    committed_count: int
    question_ids: List[str]
    message: str


class RenderTikzRequest(BaseModel):
    tikz_code: str


class RenderTikzResponse(BaseModel):
    success: bool
    svg: str
    cached: bool = False
    error: Optional[str] = None


# ==========================================
# ENDPOINTS
# ==========================================

@router.post("/render-tikz", response_model=RenderTikzResponse)
def render_tikz_endpoint(payload: RenderTikzRequest):
    """Compiles LaTeX TikZ code to SVG vector graphic."""
    from backend.services.tikz_renderer import render_tikz_to_svg
    res = render_tikz_to_svg(payload.tikz_code)
    return RenderTikzResponse(
        success=res.get("success", False),
        svg=res.get("svg", ""),
        cached=res.get("cached", False),
        error=res.get("error")
    )

@router.post("/upload", status_code=status.HTTP_202_ACCEPTED)
async def upload_document(
    background_tasks: BackgroundTasks,
    file: Optional[UploadFile] = File(None),
    files: Optional[List[UploadFile]] = File(None),
    subject_id: Optional[str] = Form(None),
    grade_id: Optional[str] = Form(None),
    pipeline_mode: str = Form("standard"),
    sync: bool = Form(False),  # Option to run synchronously if testing
    db: Session = Depends(get_db),
    user: User = Depends(get_current_active_user)
):
    """Upload DOCX/PDF/Image or multiple image pages, create AIDigitizeJob, trigger AI parsing worker.
    POST /api/v1/digitize/upload
    """
    uploaded_files: List[UploadFile] = []
    if files:
        uploaded_files.extend([f for f in files if f and f.filename])
    elif file and file.filename:
        uploaded_files.append(file)

    if not uploaded_files:
        raise HTTPException(
            status_code=400,
            detail="Vui lòng chọn ít nhất một tệp (.docx, .pdf, .png, .jpg, .jpeg, .webp) để tải lên."
        )
    if pipeline_mode not in {"standard", "test_2pass", "local"}:
        raise HTTPException(422, "Chế độ số hóa không hợp lệ.")
    if sum(f.size or 0 for f in uploaded_files) > settings.MAX_UPLOAD_SIZE_MB * 1024 * 1024:
        raise HTTPException(413, f"Tổng dung lượng tệp vượt quá {settings.MAX_UPLOAD_SIZE_MB} MB.")

    # Validate extensions
    allowed = ["docx", "doc", "pdf", "png", "jpg", "jpeg", "webp", "txt"]
    for f in uploaded_files:
        f_ext = Path(f.filename or "").suffix.lower().replace(".", "")
        if f_ext not in allowed:
            raise HTTPException(
                status_code=400,
                detail=f"Định dạng tệp không được hỗ trợ: '{f.filename}'. Hỗ trợ: .docx, .doc, .pdf, .png, .jpg, .jpeg, .webp"
            )

    primary_file = uploaded_files[0]
    primary_ext = Path(primary_file.filename or "").suffix.lower().replace(".", "")

    is_multi_image = len(uploaded_files) > 1 and all(
        Path(f.filename or "").suffix.lower().replace(".", "") in ["png", "jpg", "jpeg", "webp"]
        for f in uploaded_files
    )
    if len(uploaded_files) > 1 and not is_multi_image:
        raise HTTPException(400, "Chỉ có thể gửi nhiều tệp trong cùng lượt khi tất cả là ảnh.")

    display_name = f"{len(uploaded_files)} trang ảnh đề thi" if is_multi_image else (primary_file.filename or "unknown")
    job_type = "images" if is_multi_image else primary_ext

    # Create job in database
    job = AIDigitizeJob(
        owner_id=user.id,
        filename=display_name,
        file_path="",
        file_type=job_type,
        subject_id=subject_id,
        grade_id=grade_id,
        status="PENDING",
        confidence_score=0.0
    )
    db.add(job)
    db.flush()

    if is_multi_image:
        job_dir = STORAGE_UPLOADS_DIR / job.id
        job_dir.mkdir(parents=True, exist_ok=True)
        saved_paths = []
        for idx, f in enumerate(uploaded_files):
            safe_name = f"{idx + 1:02d}_{Path(f.filename or 'page').name}"
            target_p = job_dir / safe_name
            with open(target_p, "wb") as buffer:
                shutil.copyfileobj(f.file, buffer)
            saved_paths.append(str(target_p))
        job.file_path = saved_paths[0] if saved_paths else ""
    else:
        target_filename = f"{job.id}_{Path(primary_file.filename or 'upload').name}"
        target_path = STORAGE_UPLOADS_DIR / target_filename
        with open(target_path, "wb") as buffer:
            shutil.copyfileobj(primary_file.file, buffer)
        job.file_path = str(target_path)

    db.commit()

    # Route worker task based on pipeline_mode
    worker_fn = (
        process_digitize_job_2pass if pipeline_mode == "test_2pass"
        else partial(process_digitize_job, local_only=True) if pipeline_mode == "local"
        else process_digitize_job
    )

    JOB_PROGRESS[job.id] = {
        "percent": 0,
        "stage": "Chờ xử lý",
        "pipeline_mode": pipeline_mode
    }

    if sync:
        worker_fn(job.id)
    else:
        background_tasks.add_task(worker_fn, job.id)

    return {
        "job_id": job.id,
        "filename": job.filename,
        "status": "PROCESSING" if sync else "PENDING",
        "file_type": job.file_type,
        "pipeline_mode": pipeline_mode,
        "preview_url": f"/api/v1/digitize/jobs/{job.id}/preview",
        "message": f"File uploaded successfully. AI digitization worker initiated ({pipeline_mode})."
    }


@router.post("/upload-test", status_code=status.HTTP_202_ACCEPTED)
async def upload_document_test(
    background_tasks: BackgroundTasks,
    file: Optional[UploadFile] = File(None),
    files: Optional[List[UploadFile]] = File(None),
    subject_id: Optional[str] = Form(None),
    grade_id: Optional[str] = Form(None),
    sync: bool = Form(False),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_active_user)
):
    """Direct upload endpoint for Experimental 2-Pass Decoupled AI Digitization (Số hoá AI test).
    POST /api/v1/digitize/upload-test
    """
    return await upload_document(
        background_tasks=background_tasks,
        file=file,
        files=files,
        subject_id=subject_id,
        grade_id=grade_id,
        pipeline_mode="test_2pass",
        sync=sync,
        db=db,
        user=user,
    )


@router.get("/assets/{filename}")
def get_cropped_asset(filename: str):
    """Serves cropped diagram/table asset images generated by 2-Pass pipeline.
    GET /api/v1/digitize/assets/:filename
    """
    target = STORAGE_ASSETS_DIR / filename
    if not target.exists():
        raise HTTPException(status_code=404, detail=f"Asset not found: {filename}")
    media_type = "image/webp" if target.suffix.lower() == ".webp" else "image/jpeg"
    return FileResponse(target, media_type=media_type)


@router.get("/jobs/{job_id}", response_model=DigitizeJobResponse)
def get_job_status(job_id: str, db: Session = Depends(get_db),
                  user: User = Depends(get_current_active_user)):
    """Poll job status, confidence score, extracted JSON and preview URL.
    GET /api/v1/digitize/jobs/:job_id
    """
    job = get_owned_job(db, job_id, user)

    extracted_list = []
    if job.extracted_data:
        if isinstance(job.extracted_data, list):
            extracted_list = job.extracted_data
        elif isinstance(job.extracted_data, str):
            try:
                parsed = json.loads(job.extracted_data)
                if isinstance(parsed, str):
                    parsed = json.loads(parsed)
                extracted_list = parsed if isinstance(parsed, list) else []
            except Exception:
                extracted_list = []

    preview_images: List[str] = []
    job_p = Path(job.file_path)
    parent_d = job_p.parent
    if parent_d.name == job.id and parent_d.exists():
        for f in sorted(parent_d.glob("*.*")):
            if f.suffix.lower() in [".png", ".jpg", ".jpeg", ".webp"]:
                preview_images.append(f"/api/v1/digitize/jobs/{job.id}/files/{quote(f.name, safe='')}")

    total_pages = 1
    if preview_images:
        total_pages = len(preview_images)
    elif job.file_type.lower() == "pdf" and job_p.exists():
        try:
            import pypdf
            reader = pypdf.PdfReader(str(job_p))
            total_pages = max(1, len(reader.pages))
        except Exception:
            total_pages = 1

    prog = JOB_PROGRESS.get(job.id, {})
    mode = prog.get("pipeline_mode", "standard")
    provenance = extracted_list[0] if extracted_list and isinstance(extracted_list[0], dict) else {}
    mode = provenance.get("_pipeline_mode", mode)
    active_ai = selected_ai_service(default_ai_provider_service)
    provider = provenance.get("_ai_provider")
    if not provider:
        provider = active_ai.provider if mode != "local" and active_ai.is_configured() else "local_fallback"

    detected_figures = []
    for asset_f in sorted(STORAGE_ASSETS_DIR.glob(f"crop_{job.id}_*.*")):
        detected_figures.append({
            "filename": asset_f.name,
            "url": f"/api/v1/digitize/assets/{asset_f.name}"
        })

    # Retrieve live progress metrics
    default_pct = 100 if job.status == "EXTRACTED" else (0 if job.status == "PENDING" else 45)
    progress_percent = prog.get("percent", default_pct)
    default_stg = "Hoàn tất bóc tách!" if job.status == "EXTRACTED" else ("Đang xử lý đề thi..." if job.status == "PROCESSING" else "Chờ xử lý")
    progress_stage = prog.get("stage", default_stg)

    return DigitizeJobResponse(
        id=job.id,
        filename=job.filename,
        file_type=job.file_type,
        subject_id=job.subject_id,
        grade_id=job.grade_id,
        status=job.status,
        confidence_score=job.confidence_score,
        extracted_questions=extracted_list,
        error_message=job.error_message,
        preview_url=f"/api/v1/digitize/jobs/{job.id}/preview",
        preview_images=preview_images,
        total_pages=total_pages,
        ai_provider=provider,
        ai_model=active_ai.model if provider != "local_fallback" else "offline_rule_engine",
        pipeline_mode=mode,
        detected_figures=detected_figures,
        progress_percent=progress_percent,
        progress_stage=progress_stage
    )


@router.get("/jobs/{job_id}/preview")
def preview_job_document(job_id: str, db: Session = Depends(get_db),
                  user: User = Depends(get_current_active_user)):
    """Serves the actual uploaded document directly for web browser preview.
    - PDF: native browser PDF streaming viewer with zoom and page controls.
    - Image: direct image stream.
    - DOCX: clean styled HTML preview with KaTeX mathematical formulas.
    GET /api/v1/digitize/jobs/:job_id/preview
    """
    job = get_owned_job(db, job_id, user)

    file_p = Path(job.file_path)
    if not file_p.is_file():
        raise HTTPException(status_code=404, detail="Uploaded file not found on disk")

    ext = job.file_type.lower().replace(".", "")

    if ext == "pdf":
        return FileResponse(
            path=str(file_p),
            media_type="application/pdf",
            filename=Path(job.filename or 'document.pdf').name, content_disposition_type='inline'
        )

    if ext in ["png", "jpg", "jpeg", "webp"]:
        media_type = "image/jpeg" if ext == "jpg" else f"image/{ext}"
        return FileResponse(
            path=str(file_p),
            media_type=media_type,
            filename=Path(job.filename or 'image').name, content_disposition_type='inline'
        )

    if ext in ["docx", "doc"]:
        try:
            raw_content = extract_and_convert_docx_content(str(file_p))
        except Exception:
            raw_content = "Không thể đọc nội dung file Word DOCX."

        body_html = []
        for line in raw_content.splitlines():
            line_str = line.strip()
            if not line_str:
                continue
            if line_str.startswith("PHẦN ") or line_str.startswith("BÀI THI:") or line_str.startswith("KỲ THI"):
                body_html.append(f"<h3 style='margin: 18px 0 8px 0; color: #1e3a8a; font-size: 15px; font-weight: bold;'>{escape(line_str)}</h3>")
            elif re.match(r"^Câu\s+\d+[\.\:]", line_str):
                body_html.append(f"<div style='margin-top: 14px; font-weight: bold; color: #0f172a;'>{escape(line_str)}</div>")
            elif re.match(r"^[A-D]\.", line_str):
                body_html.append(f"<div style='margin-left: 18px; margin-top: 4px; color: #334155;'>{escape(line_str)}</div>")
            else:
                body_html.append(f"<p style='margin: 6px 0; color: #1e293b;'>{escape(line_str)}</p>")

        html_page = f"""<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <title>{job.filename or 'Xem trước đề thi Word'}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.8/dist/katex.min.css">
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.8/dist/katex.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.8/dist/contrib/auto-render.min.js" onload="renderMathInElement(document.body, {{delimiters: [{{left: '$', right: '$', display: false}}, {{left: '$$', right: '$$', display: true}}]}});"></script>
  <style>
    body {{
      font-family: 'Times New Roman', Times, serif;
      font-size: 14px;
      line-height: 1.6;
      background: #ffffff;
      color: #0f172a;
      padding: 30px 40px;
      max-width: 820px;
      margin: 0 auto;
      box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1);
    }}
  </style>
</head>
<body>
  {"".join(body_html)}
</body>
</html>"""
        return HTMLResponse(content=html_page, media_type="text/html")

    return FileResponse(path=str(file_p), media_type="text/plain; charset=utf-8")


@router.get("/jobs/{job_id}/files/{filename}")
def serve_job_file(job_id: str, filename: str, db: Session = Depends(get_db),
                   user: User = Depends(get_current_active_user)):
    """Serve a page image from the requesting user's digitization."""
    job = get_owned_job(db, job_id, user)
    source = Path(job.file_path).resolve()
    root = STORAGE_UPLOADS_DIR.resolve()
    target_p = (source.parent / filename).resolve()
    if (source.parent.name != job.id or not source.is_relative_to(root)
            or target_p.parent != source.parent or not target_p.is_file()
            or target_p.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp"}):
        raise HTTPException(404, "Không tìm thấy ảnh trang.")

    ext = target_p.suffix.lower().replace(".", "")
    media_type = "image/jpeg" if ext == "jpg" else f"image/{ext}"
    return FileResponse(path=str(target_p), media_type=media_type)


@router.post("/jobs/{job_id}/commit", response_model=CommitJobResponse)
def commit_reviewed_questions(
    job_id: str,
    payload: Optional[CommitJobRequest] = None,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_active_user)
):
    """Commit reviewed questions from HITL studio into item bank with assigned YCCDs.
    POST /api/v1/digitize/jobs/:job_id/commit
    """
    job = get_owned_job(db, job_id, user)

    if job.status != "EXTRACTED":
        raise HTTPException(409, "Tài liệu phải ở trạng thái chờ hậu kiểm trước khi lưu.")
    items_to_commit: List[Dict[str, Any]] = []

    if payload and payload.questions is not None:
        items_to_commit = [q.model_dump() for q in payload.questions]
    elif job.extracted_data:
        try:
            items_to_commit = json.loads(job.extracted_data) if isinstance(job.extracted_data, str) else job.extracted_data
        except json.JSONDecodeError:
            items_to_commit = []

    if not items_to_commit:
        raise HTTPException(
            status_code=400,
            detail="Chọn ít nhất một câu hỏi để lưu vào ngân hàng."
        )

    # Find a default YCCĐ if not specified
    fallback_yccd = db.query(LearningOutcome).first()
    default_yccd_id = payload.default_learning_outcome_id if payload else None
    if not default_yccd_id and fallback_yccd:
        default_yccd_id = fallback_yccd.id

    committed_ids = []
    q_status = payload.status if payload and payload.status else "APPROVED"
    claimed = db.execute(
        update(AIDigitizeJob).where(AIDigitizeJob.id == job_id, AIDigitizeJob.status == "EXTRACTED")
        .values(status="COMPLETED")
    )
    if claimed.rowcount != 1:
        raise HTTPException(409, "Lượt số hóa này đã được lưu.")

    for index, item in enumerate(items_to_commit, 1):
        yccd_id = item.get("learning_outcome_id") or default_yccd_id
        if yccd_id:
            outcome = db.query(LearningOutcome).filter(
                (LearningOutcome.id == yccd_id) | (LearningOutcome.code == yccd_id)
            ).first()
            if not outcome:
                raise HTTPException(422, f"Câu {index} có mã yêu cầu cần đạt không tồn tại.")
            yccd_id = outcome.id
        archetype_id = item.get("problem_archetype_id")
        cog_level = item.get("cognitive_level", "RECOGNITION")
        fmt = item.get("item_format", "SINGLE_CHOICE")
        stem = item.get("stem", "")
        exp = item.get("explanation", "")
        source_ref = item.get("source_reference") or f"Số hóa từ {job.filename}"
        if not isinstance(stem, str) or not stem.strip():
            raise HTTPException(422, f"Câu {index} cần nội dung đề bài.")
        raw_options = (item.get("options") or []) if fmt == "SINGLE_CHOICE" else []
        raw_sub = (item.get("sub_statements") or []) if fmt == "TRUE_FALSE_GROUP" else []
        short_answer = item.get("short_answer_value") or item.get("short_answer_key") or item.get("expected_answer")
        if fmt == "SINGLE_CHOICE" and (
            len(raw_options) != 4 or any(not (option.get("content") or "").strip() for option in raw_options)
            or sum(bool(option.get("is_correct")) for option in raw_options) != 1
        ):
            raise HTTPException(422, f"Câu {index} cần 4 phương án và một đáp án đúng.")
        if fmt == "TRUE_FALSE_GROUP" and (
            len(raw_sub) != 4 or any(not (sub.get("content") or "").strip()
                                      or not isinstance(sub.get("is_true"), bool) for sub in raw_sub)
        ):
            raise HTTPException(422, f"Câu {index} cần hậu kiểm đủ 4 mệnh đề Đúng/Sai.")
        if fmt == "SHORT_ANSWER" and not str(short_answer or "").strip():
            raise HTTPException(422, f"Câu {index} cần đáp án trả lời ngắn.")

        q = Question(
            subject_id=job.subject_id,
            grade_id=job.grade_id,
            learning_outcome_id=yccd_id,
            problem_archetype_id=archetype_id,
            cognitive_level=cog_level,
            item_format=fmt,
            stem=stem,
            short_answer_key=short_answer if fmt == "SHORT_ANSWER" else None,
            tolerance=item.get("tolerance", 0),
            image_urls=json.dumps(item.get("image_urls") or [], ensure_ascii=False),
            explanation=exp,
            source_reference=source_ref,
            status=q_status
        )
        db.add(q)
        db.flush()
        committed_ids.append(q.id)

        # Options
        for idx, opt in enumerate(raw_options):
            db.add(QuestionOption(
                question_id=q.id,
                label=opt.get("label", "A"),
                content=opt.get("content", ""),
                is_correct=opt.get("is_correct", False),
                is_fixed=opt.get("is_fixed", False),
                order_index=opt.get("order_index", idx + 1)
            ))

        # Sub-statements
        for idx, sub in enumerate(raw_sub):
            db.add(SubStatement(
                question_id=q.id,
                label=sub.get("label", "a"),
                content=sub.get("content", ""),
                is_true=sub.get("is_true", False),
                correct_answer=sub.get("correct_answer"),
                explanation=sub.get("explanation"),
                order_index=sub.get("order_index", idx + 1)
            ))

    db.commit()

    return CommitJobResponse(
        job_id=job.id,
        committed_count=len(committed_ids),
        question_ids=committed_ids,
        message=f"Successfully committed {len(committed_ids)} reviewed questions into the item bank."
    )


class ExportPdfPayload(BaseModel):
    title: Optional[str] = "Đề thi số hóa"
    questions: Optional[List[Dict[str, Any]]] = None
    math_format: Optional[str] = "latex"


@router.post("/export-pdf")
def export_digitized_exam_pdf_endpoint(payload: ExportPdfPayload, db: Session = Depends(get_db)):
    """POST /api/v1/digitize/export-pdf
    Exports given digitized questions into a formatted high-fidelity PDF document (.pdf).
    """
    from backend.services.docx_exporter import generate_digitized_exam_pdf
    from backend.config import EXPORTS_DIR

    qs = payload.questions or []
    if not qs:
        raise HTTPException(status_code=400, detail="Không có câu hỏi nào để xuất đề thi.")

    title = payload.title or "Đề thi số hóa"
    clean_title = re.sub(r'[^\w\s-]', '', title).strip().replace(" ", "_")
    output_filename = f"{clean_title}_{uuid.uuid4().hex[:8]}.pdf"
    output_path = EXPORTS_DIR / output_filename

    success = generate_digitized_exam_pdf(
        questions=qs,
        output_pdf=output_path,
        title=title,
        school_name="SỞ GIÁO DỤC VÀ ĐÀO TẠO",
        subject_name="Toán học",
        grade="12",
        variant_code="101",
        math_format=payload.math_format or "latex"
    )

    if not output_path.exists() or output_path.stat().st_size < 500:
        raise HTTPException(status_code=500, detail="Không thể tạo file PDF đề thi.")

    return FileResponse(
        path=str(output_path),
        filename=output_filename,
        media_type="application/pdf"
    )


@router.get("/jobs/{job_id}/export-pdf")
def export_job_to_pdf_endpoint(
    job_id: str,
    math_format: str = Query("latex", description="latex math format"),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_active_user)
):
    """GET /api/v1/digitize/jobs/:job_id/export-pdf
    Exports questions extracted in a specific digitize job to PDF.
    """
    from backend.services.docx_exporter import generate_digitized_exam_pdf
    from backend.config import EXPORTS_DIR

    job = get_owned_job(db, job_id, user)

    questions = []
    if job.extracted_data:
        if isinstance(job.extracted_data, list):
            questions = job.extracted_data
        elif isinstance(job.extracted_data, str):
            try:
                parsed = json.loads(job.extracted_data)
                if isinstance(parsed, str):
                    parsed = json.loads(parsed)
                questions = parsed if isinstance(parsed, list) else []
            except Exception:
                questions = []

    if not questions:
        raise HTTPException(status_code=400, detail="Tác vụ chưa có câu hỏi nào được bóc tách.")

    base_name = Path(job.filename or "De_Thi_So_Hoa").stem
    clean_title = re.sub(r'[^\w\s-]', '', base_name).strip().replace(" ", "_")
    output_filename = f"{clean_title}.pdf"
    output_path = EXPORTS_DIR / f"{job_id}_{output_filename}"

    success = generate_digitized_exam_pdf(
        questions=questions,
        output_pdf=output_path,
        title=base_name,
        school_name="SỞ GIÁO DỤC VÀ ĐÀO TẠO",
        subject_name="Toán học",
        grade="12",
        variant_code="101",
        math_format=math_format
    )

    if not output_path.exists() or output_path.stat().st_size < 500:
        raise HTTPException(status_code=500, detail="Không thể tạo file PDF đề thi.")

    return FileResponse(
        path=str(output_path),
        filename=output_filename,
        media_type="application/pdf"
    )
