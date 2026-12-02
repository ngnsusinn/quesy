import uuid
import logging
import shutil
from pathlib import Path
from tempfile import mkdtemp
from typing import Annotated, List, Optional, Any, Dict
from pydantic import BaseModel, Field, ConfigDict
from fastapi import APIRouter, Depends, HTTPException, Query, status
from starlette.background import BackgroundTask
from backend.mongo import MongoSession as Session
from backend.database import get_db
from backend.config import EXPORTS_DIR
from backend.models import MasterExam, MasterExamItem, ExamVariant, ExamVariantItem, Question, User
from backend.services.downloads import generated_download
from backend.services.auth_service import require_role
from backend.services.matrix_solver import InsufficientInventoryError, solve_and_generate_master_exam
from backend.services.shuffling_engine import (
    generate_shuffled_variants, get_answer_key_matrix, is_anchor_option, question_passage_id, question_passage_content,
)
from backend.services.docx_exporter import (
    export_exam_package_zip, compute_item_analytics, export_single_variant_pdf, published_options
)

router = APIRouter(prefix="/api/v1/exams", tags=["Exams"])
Teacher = Annotated[User, Depends(require_role("TEACHER"))]
logger = logging.getLogger("quesy.exams_router")


# ==========================================
# PYDANTIC SCHEMAS
# ==========================================

class GenerateExamRequest(BaseModel):
    matrix_id: str
    title: Optional[str] = None
    excluded_question_ids: Optional[List[str]] = None
    allow_partial: Optional[bool] = False


class ShuffleExamRequest(BaseModel):
    variant_codes: Optional[List[str]] = ["101", "102", "103", "104"]


class StudentAnswerSubmission(BaseModel):
    student_id: str
    total_score: float
    answers: Dict[str, bool]  # e.g. {"q_1": True, "q_2": False, ...}


class AnalyticsRequest(BaseModel):
    student_scores: List[StudentAnswerSubmission]


class MasterExamItemOut(BaseModel):
    id: str
    question_id: str
    section: int
    order_index: int
    points: float
    stem: Optional[str] = None
    passage_id: Optional[str] = None
    passage_content: Optional[str] = None
    item_format: Optional[str] = None
    cognitive_level: Optional[str] = None
    code: Optional[str] = None
    learning_outcome_id: Optional[str] = None
    learning_outcome_code: Optional[str] = None
    options: List[Any] = []
    sub_statements: List[Any] = []
    has_anchor: bool = False
    short_answer_value: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class SwapQuestionRequest(BaseModel):
    new_question_id: str


class MasterExamOut(BaseModel):
    id: str
    matrix_id: Optional[str]
    title: str
    subject_id: str
    grade_id: str
    total_questions: int
    total_points: float
    duration_minutes: int = 90
    status: str
    items: List[MasterExamItemOut] = []

    model_config = ConfigDict(from_attributes=True)


# ==========================================
# ENDPOINTS
# ==========================================

@router.get("", response_model=List[MasterExamOut])
def list_master_exams(
    teacher: Teacher,
    subject_id: Optional[str] = None,
    grade_id: Optional[str] = None,
    db: Session = Depends(get_db)
):
    """List master exams."""
    query = db.query(MasterExam).filter(MasterExam.owner_id == teacher.id)
    if subject_id:
        query = query.filter(MasterExam.subject_id == subject_id)
    if grade_id:
        query = query.filter(MasterExam.grade_id == grade_id)
    return query.order_by(MasterExam.created_at.desc()).all()


def _owned_exam(db: Session, master_id: str, owner_id: str) -> MasterExam:
    master = db.query(MasterExam).filter_by(id=master_id, owner_id=owner_id).first()
    if not master:
        raise HTTPException(status_code=404, detail="Không tìm thấy đề gốc.")
    return master


def _enrich_master_item(it) -> MasterExamItemOut:
    q = it.question
    variant = isinstance(it, ExamVariantItem)
    options = (published_options(it) if variant else [(o.label, o) for o in q.options]) if q else []
    opts = [
        {
            "label": label,
            "content": o.content,
            "is_correct": o.is_correct,
            "is_fixed": is_anchor_option(o),
        }
        for label, o in options
    ]
    subs = [
        {
            "label": s.label,
            "content": s.content,
            "is_true": s.is_true
        }
        for s in (q.sub_statements if q else [])
    ]
    return MasterExamItemOut(
        id=it.id,
        question_id=it.question_id,
        section=it.section,
        order_index=it.question_number,
        points=0 if variant else it.points,
        stem=q.stem if q else None,
        passage_id=question_passage_id(q),
        passage_content=question_passage_content(q),
        item_format=q.item_format if q else None,
        cognitive_level=q.cognitive_level if q else None,
        code=getattr(q, "code", None) or (q.learning_outcome.code if q and q.learning_outcome else None),
        learning_outcome_id=q.learning_outcome_id if q else None,
        learning_outcome_code=q.learning_outcome.code if (q and q.learning_outcome) else None,
        options=opts,
        sub_statements=subs,
        has_anchor=any(o["is_fixed"] for o in opts),
        short_answer_value=(it.answer_key if variant and q and q.item_format == "SHORT_ANSWER" else
                            (q.short_answer_key or next((s.correct_answer for s in q.sub_statements), None))
                            if q and q.item_format == "SHORT_ANSWER" else None),
    )


@router.post("/generate", response_model=MasterExamOut, status_code=status.HTTP_201_CREATED)
def generate_master_exam(payload: GenerateExamRequest, teacher: Teacher, db: Session = Depends(get_db)):
    """POST /api/v1/exams/generate
    Solves matrix constraints and generates MasterExam with items.
    """
    try:
        master_exam = solve_and_generate_master_exam(
            matrix_id=payload.matrix_id,
            db=db,
            owner_id=teacher.id,
            title=payload.title,
            excluded_question_ids=payload.excluded_question_ids,
            allow_partial=bool(payload.allow_partial)
        )

        items_out = [_enrich_master_item(it) for it in master_exam.items]

        return MasterExamOut(
            id=master_exam.id,
            matrix_id=master_exam.matrix_id,
            title=master_exam.title,
            subject_id=master_exam.subject_id,
            grade_id=master_exam.grade_id,
            total_questions=master_exam.total_questions,
            total_points=master_exam.total_points,
            duration_minutes=master_exam.duration_minutes,
            status=master_exam.status,
            items=items_out
        )
    except InsufficientInventoryError as e:
        detail = e.report.get("warnings") or [str(e)]
        raise HTTPException(status_code=400, detail=" ".join(detail[:3]))
    except ValueError as e:
        if "not found" in str(e).lower():
            raise HTTPException(status_code=404, detail=str(e))
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/{master_id}", response_model=MasterExamOut)
def get_master_exam(master_id: str, teacher: Teacher, db: Session = Depends(get_db)):
    master = _owned_exam(db, master_id, teacher.id)

    db.prefetch([master], "items.question.options", "items.question.sub_statements")
    items_out = [_enrich_master_item(it) for it in master.items]

    return MasterExamOut(
        id=master.id,
        matrix_id=master.matrix_id,
        title=master.title,
        subject_id=master.subject_id,
        grade_id=master.grade_id,
        total_questions=master.total_questions,
        total_points=master.total_points,
        duration_minutes=master.duration_minutes,
        status=master.status,
        items=items_out
    )


@router.get("/{master_id}/items/{item_id}/replacement-candidates")
def get_replacement_candidates(
    master_id: str,
    item_id: str,
    teacher: Teacher,
    db: Session = Depends(get_db)
):
    """Finds equivalent questions in Question Bank for in-place item swap."""
    master_item = _get_master_item(db, master_id, item_id, teacher.id)
    candidates = _replacement_questions(db, master_item).limit(15).all()
    db.prefetch(candidates, "learning_outcome", "options", "sub_statements")

    return [
        {
            "id": c.id,
            "code": getattr(c, "code", None) or (c.learning_outcome.code if c and c.learning_outcome else None),
            "stem": c.stem,
            "cognitive_level": c.cognitive_level,
            "learning_outcome_id": c.learning_outcome_id,
            "item_format": c.item_format,
            "options": [{"label": o.label, "content": o.content, "is_correct": o.is_correct} for o in c.options],
            "sub_statements": [{"label": s.label, "content": s.content, "is_true": s.is_true} for s in c.sub_statements],
            "short_answer_key": c.short_answer_key,
        }
        for c in candidates
    ]


def _get_master_item(db: Session, master_id: str, item_id: str, owner_id: str) -> MasterExamItem:
    _owned_exam(db, master_id, owner_id)
    item = db.query(MasterExamItem).filter_by(id=item_id, master_exam_id=master_id).first()
    if not item:
        raise HTTPException(status_code=404, detail="Không tìm thấy câu hỏi trong đề gốc này.")
    return item


def _replacement_questions(db: Session, item: MasterExamItem):
    q = item.question
    used_ids = [value for value, in db.query(MasterExamItem.question_id).filter_by(master_exam_id=item.master_exam_id)]
    query = db.query(Question).filter(
        Question.status == "APPROVED",
        Question.learning_outcome_id == q.learning_outcome_id,
        Question.cognitive_level == q.cognitive_level,
        Question.item_format == q.item_format,
        Question.passage_id == q.passage_id,
        Question.parent_id == q.parent_id,
        Question.is_defective.is_(False),
        ~Question.id.in_(used_ids),
    )
    matrix = item.master_exam.matrix
    if q.problem_archetype_id and matrix and any(
        cell.problem_archetype_id == q.problem_archetype_id
        and cell.cognitive_level == q.cognitive_level and cell.item_format == q.item_format
        for cell in matrix.items
    ):
        query = query.filter(Question.problem_archetype_id == q.problem_archetype_id)
    return query


@router.post("/{master_id}/items/{item_id}/swap", response_model=MasterExamItemOut)
def swap_master_question(
    master_id: str,
    item_id: str,
    payload: SwapQuestionRequest,
    teacher: Teacher,
    db: Session = Depends(get_db)
):
    """Swaps question in MasterExamItem and clears existing variants."""
    master_item = _get_master_item(db, master_id, item_id, teacher.id)
    db.lock(f"exam:{master_id}")
    master_item = _get_master_item(db, master_id, item_id, teacher.id)
    new_q = _replacement_questions(db, master_item).filter(Question.id == payload.new_question_id).first()
    if not new_q:
        raise HTTPException(status_code=400, detail="Câu thay thế phải tương đương và chưa được dùng trong đề.")

    master_item.question_id = new_q.id
    db.query(ExamVariant).filter(ExamVariant.master_exam_id == master_id).delete()
    db.commit()
    db.refresh(master_item)

    return _enrich_master_item(master_item)


class DirectExamShuffleRequest(BaseModel):
    title: str = "Đề thi"
    questions: List[Dict[str, Any]]
    num_variants: int = 4
    variant_codes: Optional[List[str]] = None


@router.post("/shuffle")
def direct_shuffle_exam(payload: DirectExamShuffleRequest):
    """POST /api/v1/exams/shuffle
    Generates N safe variants directly from question list, enforcing RULE-02 and RULE-03.
    """
    from backend.schemas import Question, Option, SubStatement
    from backend.services.shuffling import generate_exam_variants

    parsed_questions: List[Question] = []
    for q_data in payload.questions:
        opts = [
            Option(
                label=o["label"],
                content=o["content"],
                is_correct=o.get("is_correct", False),
                is_fixed=o.get("is_fixed", False),
            )
            for o in q_data.get("options", [])
        ]
        subs = [
            SubStatement(
                label=s["label"],
                content=s["content"],
                is_true=s.get("is_true", False),
                explanation=s.get("explanation"),
            )
            for s in q_data.get("sub_statements", [])
        ]
        parsed_questions.append(
            Question(
                id=q_data.get("id", str(uuid.uuid4())),
                stem=q_data["stem"],
                subject_id=q_data.get("subject_id", "subj-default"),
                grade_id=q_data.get("grade_id", "grade-default"),
                learning_outcome_id=q_data.get("learning_outcome_id", "TOAN12.GT.01"),
                cognitive_level=q_data.get("cognitive_level", "RECOGNITION"),
                item_format=q_data.get("item_format", "SINGLE_CHOICE"),
                passage_id=q_data.get("passage_id"),
                options=opts if opts else [],
                sub_statements=subs if subs else [],
            )
        )

    variants = generate_exam_variants(
        exam_title=payload.title,
        questions=parsed_questions,
        num_variants=payload.num_variants,
        variant_codes=payload.variant_codes,
    )

    return {
        "exam_id": str(uuid.uuid4()),
        "title": payload.title,
        "variants": [v.model_dump() for v in variants],
    }


@router.post("/{master_id}/shuffle")
def shuffle_exam(
    master_id: str,
    teacher: Teacher,
    payload: Optional[ShuffleExamRequest] = None,
    db: Session = Depends(get_db)
):
    """POST /api/v1/exams/:master_id/shuffle
    Generates N safe variants with Answer Key Matrix.
    """
    master_id = _owned_exam(db, master_id, teacher.id).id

    variant_codes = payload.variant_codes if payload and payload.variant_codes else ["101", "102", "103", "104"]
    try:
        variants = generate_shuffled_variants(
            master_exam_id=master_id,
            db=db,
            variant_codes=variant_codes
        )
        key_matrix = get_answer_key_matrix(master_id, db)

        return {
            "master_exam_id": master_id,
            "generated_variants_count": len(variants),
            "variant_codes": [v.variant_code for v in variants],
            "answer_key_matrix": key_matrix["key_matrix"]
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/{master_id}/key-matrix")
def get_key_matrix(master_id: str, teacher: Teacher, db: Session = Depends(get_db)):
    """Retrieves Answer Key Matrix for a master exam and its shuffled variants."""
    master_id = _owned_exam(db, master_id, teacher.id).id

    try:
        return get_answer_key_matrix(master_id, db)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.get("/{master_id}/variants")
def list_exam_variants(master_id: str, teacher: Teacher, db: Session = Depends(get_db)):
    master = _owned_exam(db, master_id, teacher.id)
    key_matrix = get_answer_key_matrix(master.id, db)
    db.prefetch([master], "variants.items.question.options", "variants.items.question.sub_statements")
    return {
        "variants": {
            variant.variant_code: [_enrich_master_item(item) for item in variant.items]
            for variant in master.variants
        },
        "variant_codes": key_matrix["variant_codes"],
        "answer_key_matrix": key_matrix["key_matrix"],
    }


@router.get("/{master_id}/export-zip")
def export_zip(
    master_id: str,
    teacher: Teacher,
    format: Optional[str] = Query("pdf", description="Export format: 'pdf'"),
    db: Session = Depends(get_db)
):
    """GET /api/v1/exams/:master_id/export-zip
    Downloads ZIP package containing PDF variants, detailed solutions, answer sheets, and CSV key matrix.
    """
    temp_dir = None
    try:
        master = _owned_exam(db, master_id, teacher.id)
        master_id = master.id
        if not master.variants:
            from backend.services.shuffling_engine import generate_shuffled_variants
            generate_shuffled_variants(master_id, db, ["101", "102", "103", "104"])

        temp_dir = Path(mkdtemp(prefix="quesy-download-", dir=EXPORTS_DIR))
        zip_path_str = export_exam_package_zip(master_id, db, output_dir=temp_dir)
        zip_path = Path(zip_path_str)
        if not zip_path.exists():
            raise HTTPException(status_code=500, detail="Failed to locate generated ZIP package")

        return generated_download(
            path=zip_path,
            filename=zip_path.name,
            media_type="application/zip",
            background=BackgroundTask(shutil.rmtree, temp_dir, ignore_errors=True),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        logger.exception(f"Export ZIP failed: {e}")
        raise HTTPException(status_code=500, detail=f"Export failed: {str(e)}")
    finally:
        if temp_dir and not any(temp_dir.glob("*.zip")):
            shutil.rmtree(temp_dir, ignore_errors=True)


@router.get("/{master_id}/export-pdf")
def export_variant_pdf(
    master_id: str,
    teacher: Teacher,
    variant_code: str = Query("101", description="Variant code e.g. 101, 102"),
    db: Session = Depends(get_db)
):
    """GET /api/v1/exams/:master_id/export-pdf
    Directly exports and downloads a single variant as a standalone PDF file.
    """
    m = _owned_exam(db, master_id, teacher.id)
    master_id = m.id

    variant = db.query(ExamVariant).filter(
        ExamVariant.master_exam_id == master_id,
        ExamVariant.variant_code == variant_code
    ).first()
    if not variant and not m.variants and variant_code in {"101", "102", "103", "104"}:
        from backend.services.shuffling_engine import generate_shuffled_variants
        generate_shuffled_variants(master_id, db, ["101", "102", "103", "104"])
        variant = db.query(ExamVariant).filter(
            ExamVariant.master_exam_id == master_id,
            ExamVariant.variant_code == variant_code
        ).first()

    if not variant:
        raise HTTPException(status_code=404, detail=f"Mã đề {variant_code} không tồn tại trong đề thi này.")

    temp_dir = Path(mkdtemp(prefix="quesy-download-", dir=EXPORTS_DIR))
    pdf_path = temp_dir / f"De_Thi_Ma_{variant_code}.pdf"

    try:
        export_single_variant_pdf(variant, pdf_path)
    except Exception as e:
        shutil.rmtree(temp_dir, ignore_errors=True)
        logger.exception("Export PDF failed")
        raise HTTPException(status_code=500, detail=f"Không thể tạo PDF cho mã đề {variant_code}.") from e

    return generated_download(
        path=pdf_path,
        filename=pdf_path.name,
        media_type="application/pdf",
        background=BackgroundTask(shutil.rmtree, temp_dir, ignore_errors=True),
    )


@router.post("/{master_id}/analytics")
def analyze_exam_results(
    master_id: str,
    payload: AnalyticsRequest,
    teacher: Teacher,
    db: Session = Depends(get_db)
):
    """POST /api/v1/exams/:master_id/analytics
    Calculates p-value (difficulty) and D-index (discrimination) from student score results.
    Flags defective questions if D < 0.20.
    """
    master_id = _owned_exam(db, master_id, teacher.id).id
    student_scores = [s.dict() for s in payload.student_scores]
    try:
        report = compute_item_analytics(
            master_exam_id=master_id,
            student_scores=student_scores,
            db=db
        )
        return report
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
