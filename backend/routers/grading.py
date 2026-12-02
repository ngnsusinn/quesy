from csv import Error as CsvError
from io import BytesIO
from typing import Annotated, Literal
from uuid import UUID
from zipfile import BadZipFile

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from openpyxl.utils.exceptions import InvalidFileException
from pydantic import BaseModel, Field, StringConstraints, ValidationError
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from xml.etree.ElementTree import ParseError

from backend.database import get_db
from backend.models import (
    Classroom, ClassroomOwner, GradedSubmission, GradingSession, MasterExam, Student, User,
)
from backend.services.auth_service import require_role
from backend.services.excel_exporter import (
    export_roster_to_csv_bytes, export_roster_to_xlsx_bytes,
    parse_student_roster_csv, parse_student_roster_xlsx,
)
from backend.services.grading import grade_answers, gradebook_statistics, score_rank, snapshot_answer_keys
from backend.services.omr_engine import draw_sheet, scan_sheet
from backend.services.object_storage import read_staged_file

router = APIRouter(prefix="/api/v1/grading", tags=["Grading"])
Teacher = Annotated[User, Depends(require_role("TEACHER"))]
Database = Annotated[Session, Depends(get_db)]


class NewClassroom(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    academic_year: Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{4}$")]


class StudentInput(BaseModel):
    student_code: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)]
    full_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=150)]
    date_of_birth: str = Field(default="", max_length=20)
    gender: str = Field(default="", max_length=10)


class NewSession(BaseModel):
    classroom_id: str
    master_exam_id: str


class AnswerEntry(BaseModel):
    variant_code: str = Field(min_length=1, max_length=20)
    answers: dict[str, Annotated[str, StringConstraints(max_length=255)]] = Field(max_length=300)


class Submission(AnswerEntry):
    revision: int = Field(default=0, ge=0)


def get_classroom(classroom_id, teacher, db):
    classroom = db.scalar(
        select(Classroom).join(ClassroomOwner).where(
            Classroom.id == classroom_id, ClassroomOwner.user_id == teacher.id,
        )
    )
    if classroom is None:
        raise HTTPException(404, "Không tìm thấy lớp học.")
    return classroom


def get_session(session_id, teacher, db):
    session = db.scalar(
        select(GradingSession).join(
            ClassroomOwner, ClassroomOwner.classroom_id == GradingSession.classroom_id,
        ).where(GradingSession.id == session_id, ClassroomOwner.user_id == teacher.id)
    )
    if session is None:
        raise HTTPException(404, "Không tìm thấy kỳ chấm.")
    return session


def classroom_info(classroom):
    return {"id": classroom.id, "name": classroom.name, "academic_year": classroom.academic_year}


def session_summary(session, exam_title):
    return {"id": session.id, "master_exam_id": session.master_exam_id, "title": exam_title}


def class_results(session, db):
    records = db.execute(
        select(Student, GradedSubmission).outerjoin(
            GradedSubmission,
            (GradedSubmission.student_id == Student.id) & (GradedSubmission.session_id == session.id),
        ).where(Student.classroom_id == session.classroom_id).order_by(Student.student_code)
    )
    return [
        {
            "id": student.id, "student_code": student.student_code, "full_name": student.full_name,
            "submission": {
                "variant_code": submission.variant_code, "answers": submission.answers,
                "result": submission.result, "revision": submission.revision,
            } if submission else None,
        }
        for student, submission in records
    ]


@router.get("/classrooms")
def list_classrooms(teacher: Teacher, db: Database):
    classrooms = db.scalars(
        select(Classroom).join(ClassroomOwner).where(
            ClassroomOwner.user_id == teacher.id,
        ).order_by(Classroom.name, Classroom.academic_year.desc())
    )
    return [classroom_info(classroom) for classroom in classrooms]


@router.post("/classrooms", status_code=201)
def create_classroom(payload: NewClassroom, teacher: Teacher, db: Database):
    classroom = Classroom(**payload.model_dump())
    db.add(classroom)
    db.flush()
    db.add(ClassroomOwner(classroom_id=classroom.id, user_id=teacher.id))
    db.commit()
    return classroom_info(classroom)


def save_roster(classroom, entries, db):
    # Serialize roster updates per class on SQLite and PostgreSQL.
    db.execute(
        update(Classroom).where(Classroom.id == classroom.id).values(name=Classroom.name)
    )
    previous = {student.student_code: student for student in classroom.students}
    if len(entries) != len({entry.student_code for entry in entries}):
        raise HTTPException(422, "Danh sách có số báo danh trùng nhau.")
    for entry in entries:
        values = entry.model_dump()
        student = previous.get(entry.student_code)
        if student:
            for field, value in values.items():
                setattr(student, field, value)
        else:
            db.add(Student(classroom_id=classroom.id, **values))
    db.commit()
    return {"saved": len(entries)}


@router.post("/classrooms/{classroom_id}/students")
def upsert_student(classroom_id: str, payload: StudentInput, teacher: Teacher, db: Database):
    return save_roster(get_classroom(classroom_id, teacher, db), [payload], db)


class DirectFileInput(BaseModel):
    upload_id: UUID
    filename: str = Field(min_length=1, max_length=255)


@router.post("/classrooms/{classroom_id}/import-direct")
def import_roster_direct(classroom_id: str, teacher: Teacher, db: Database, payload: DirectFileInput):
    classroom = get_classroom(classroom_id, teacher, db)
    data = read_staged_file(teacher.id, "roster", payload.upload_id, payload.filename)
    return import_roster_data(classroom, db, payload.filename, data)


@router.post("/classrooms/{classroom_id}/import")
def import_roster(classroom_id: str, teacher: Teacher, db: Database, file: UploadFile = File(...)):
    classroom = get_classroom(classroom_id, teacher, db)
    data = file.file.read(5 * 1024 * 1024 + 1)
    return import_roster_data(classroom, db, file.filename or "", data)


def import_roster_data(classroom: Classroom, db: Session, filename: str, data: bytes):
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(413, "Tệp danh sách lớp vượt quá 5 MB.")
    name = filename.lower()
    try:
        if name.endswith(".xlsx"):
            entries = parse_student_roster_xlsx(data)
        elif name.endswith((".csv", ".tsv")):
            entries = parse_student_roster_csv(data)
        else:
            raise HTTPException(415, "Chọn tệp .xlsx, .csv hoặc .tsv.")
        if not entries:
            raise ValueError("Cần cột Số báo danh và Họ và tên cùng ít nhất một học sinh.")
        if len(entries) > 2000:
            raise ValueError("Mỗi tệp chỉ chứa tối đa 2.000 học sinh.")
        validated = []
        for index, entry in enumerate(entries, 1):
            try:
                validated.append(StudentInput.model_validate(entry))
            except ValidationError as exc:
                raise ValueError(f"Dòng học sinh thứ {index} thiếu hoặc có thông tin không hợp lệ.") from exc
    except (BadZipFile, InvalidFileException, KeyError, ParseError, OSError, CsvError) as exc:
        raise HTTPException(422, "Không đọc được tệp danh sách lớp.") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return save_roster(classroom, validated, db)


@router.get("/classrooms/{classroom_id}/sessions")
def list_sessions(classroom_id: str, teacher: Teacher, db: Database):
    get_classroom(classroom_id, teacher, db)
    rows = db.execute(
        select(GradingSession, MasterExam.title).join(MasterExam).where(
            GradingSession.classroom_id == classroom_id,
        ).order_by(MasterExam.title)
    )
    return [session_summary(session, title) for session, title in rows]


@router.post("/sessions", status_code=201)
def create_session(payload: NewSession, teacher: Teacher, db: Database):
    classroom = get_classroom(payload.classroom_id, teacher, db)
    existing_query = select(GradingSession).where(
        GradingSession.classroom_id == classroom.id, GradingSession.master_exam_id == payload.master_exam_id,
    )
    existing = db.scalar(existing_query)
    if existing:
        return session_summary(existing, db.get(MasterExam, existing.master_exam_id).title)
    master = db.scalar(select(MasterExam).where(MasterExam.id == payload.master_exam_id, MasterExam.owner_id == teacher.id))
    if master is None:
        raise HTTPException(404, "Không tìm thấy đề gốc.")
    try:
        keys = snapshot_answer_keys(master)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    session = GradingSession(classroom_id=classroom.id, master_exam_id=master.id, answer_keys=keys)
    db.add(session)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        session = db.scalar(existing_query)
        if session is None:
            raise
    return session_summary(session, master.title)


@router.get("/sessions/{session_id}")
def get_gradebook(session_id: str, teacher: Teacher, db: Database):
    session = get_session(session_id, teacher, db)
    students = class_results(session, db)
    return {
        **session_summary(session, db.get(MasterExam, session.master_exam_id).title),
        "variants": {
            code: [
                {name: question[name] for name in ("number", "section", "section_position", "kind", "points")}
                for question in questions
            ]
            for code, questions in session.answer_keys.items()
        },
        "students": students,
        "statistics": gradebook_statistics(students, session.answer_keys),
    }


def grade_entry(session, payload):
    questions = session.answer_keys.get(payload.variant_code)
    if questions is None:
        raise HTTPException(422, "Mã đề không có trong kỳ chấm đã chọn.")
    try:
        answers, result = grade_answers(questions, payload.answers)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    result["rank"] = score_rank(result["total_score"])
    return answers, result


@router.post("/sessions/{session_id}/preview")
def preview_score(session_id: str, payload: AnswerEntry, teacher: Teacher, db: Database):
    _, result = grade_entry(get_session(session_id, teacher, db), payload)
    return result


@router.put("/sessions/{session_id}/students/{student_id}")
def save_submission(session_id: str, student_id: str, payload: Submission, teacher: Teacher, db: Database):
    session = get_session(session_id, teacher, db)
    student = db.get(Student, student_id)
    if student is None or student.classroom_id != session.classroom_id:
        raise HTTPException(404, "Không tìm thấy học sinh trong lớp.")
    answers, result = grade_entry(session, payload)
    values = {
        "variant_code": payload.variant_code, "answers": answers,
        "result": result, "revision": payload.revision + 1,
    }
    conflict = HTTPException(409, "Bài đã được cập nhật. Hãy tải lại kỳ chấm trước khi lưu lại.")
    if payload.revision:
        changed = db.execute(
            update(GradedSubmission).where(
                GradedSubmission.session_id == session.id,
                GradedSubmission.student_id == student.id,
                GradedSubmission.revision == payload.revision,
            ).values(**values)
        )
        if changed.rowcount != 1:
            raise conflict
    else:
        db.add(GradedSubmission(session_id=session.id, student_id=student.id, **values))
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise conflict from exc
    return {**values, "statistics": gradebook_statistics(class_results(session, db), session.answer_keys)}


@router.get("/sessions/{session_id}/export")
def export_gradebook(session_id: str, teacher: Teacher, db: Database, format: Literal["csv", "xlsx"] = "xlsx"):
    session = get_session(session_id, teacher, db)
    classroom = db.get(Classroom, session.classroom_id)
    exam = db.get(MasterExam, session.master_exam_id)
    results = [
        {
            "student_code": row["student_code"], "full_name": row["full_name"],
            "variant_code": row["submission"]["variant_code"], **row["submission"]["result"],
        }
        for row in class_results(session, db) if row["submission"]
    ]
    if format == "csv":
        data = export_roster_to_csv_bytes(results, classroom.name, exam.title)
        media_type = "text/csv; charset=utf-8"
    else:
        data = export_roster_to_xlsx_bytes(results, classroom.name, exam.title)
        media_type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    return Response(data, media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="Bang_diem.{format}"',
        "Cache-Control": "no-store",
    })


@router.get("/omr-sheet")
def download_omr_sheet(teacher: Teacher):
    from reportlab.pdfbase import pdfmetrics
    from backend.services.docx_exporter import register_vietnamese_fonts

    register_vietnamese_fonts()
    fonts = pdfmetrics.getRegisteredFontNames()
    normal = "TimesNewRoman" if "TimesNewRoman" in fonts else "Helvetica"
    bold = "TimesNewRoman-Bold" if "TimesNewRoman-Bold" in fonts else "Helvetica-Bold"
    output = BytesIO()
    draw_sheet(output, normal, bold)
    return Response(output.getvalue(), media_type="application/pdf", headers={
        "Content-Disposition": 'attachment; filename="Phieu_tra_loi_Quesy.pdf"',
    })


class DirectScanInput(DirectFileInput):
    session_id: str


@router.post("/scan-omr-direct")
def scan_answer_sheet_direct(teacher: Teacher, db: Database, payload: DirectScanInput):
    session = get_session(payload.session_id, teacher, db)
    data = read_staged_file(teacher.id, "omr", payload.upload_id, payload.filename)
    return scan_answer_sheet_data(session, db, data)


@router.post("/scan-omr")
def scan_answer_sheet(
    teacher: Teacher, db: Database, session_id: str = Form(...), file: UploadFile = File(...),
):
    session = get_session(session_id, teacher, db)
    data = file.file.read(12 * 1024 * 1024 + 1)
    return scan_answer_sheet_data(session, db, data)


def scan_answer_sheet_data(session: GradingSession, db: Session, data: bytes):
    if len(data) > 12 * 1024 * 1024:
        raise HTTPException(413, "Ảnh phiếu vượt quá 12 MB.")
    try:
        scan = scan_sheet(data, session.answer_keys)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    student = db.scalar(
        select(Student).where(
            Student.classroom_id == session.classroom_id,
            Student.student_code == scan["student_code"],
        )
    ) if scan["student_code"] else None
    if student is None and scan["student_code"]:
        scan["warnings"].append("Số báo danh đọc được chưa có trong danh sách lớp.")
    scan["student_id"] = student.id if student else None
    scan["result"] = grade_entry(session, AnswerEntry(**scan))[1] if scan["variant_code"] else None
    return scan
