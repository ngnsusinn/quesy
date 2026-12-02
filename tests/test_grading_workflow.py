from io import BytesIO
from uuid import uuid4

import cv2
import numpy as np
import pymupdf
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook
from backend.mongo import MongoSession as Session

from backend.database import get_db, init_db
from backend.main import app
from backend.models import ExamVariant, ExamVariantItem, Grade, MasterExam, MasterExamItem, Question, Subject, User
from backend.services.omr_engine import answer_bubbles, student_code_bubbles, variant_bubbles


@pytest.fixture
def studio(isolated_database):
    engine = isolated_database.client[f"quesy_test_grading_{uuid4().hex}"]
    init_db(engine)
    with Session(engine) as db:
        grade = Grade(code="12", name="Lớp 12", level=12)
        subject = Subject(code="MATH", name="Toán")
        db.add_all([grade, subject])
        db.flush()
        exam = MasterExam(subject_id=subject.id, grade_id=grade.id, title="Đề kiểm tra", total_questions=3)
        db.add(exam)
        db.flush()
        variant = ExamVariant(master_exam_id=exam.id, variant_code="0101")
        db.add(variant)
        db.flush()
        for section, kind, key, points in [
            (1, "SINGLE_CHOICE", "B", 0.25),
            (2, "TRUE_FALSE_GROUP", "a-Đ, b-S, c-Đ, d-S", 1),
            (3, "SHORT_ANSWER", "-1.2", 0.5),
        ]:
            question = Question(item_format=kind, stem=f"Câu hỏi {section}", cognitive_level="RECOGNITION")
            db.add(question)
            db.flush()
            db.add_all([
                MasterExamItem(master_exam_id=exam.id, question_id=question.id, points=points,
                               section_number=section, question_number=section),
                ExamVariantItem(variant_id=variant.id, question_id=question.id,
                                section_number=section, question_number=section,
                                original_question_number=section, answer_key=key),
            ])
        exam_id = exam.id
        db.commit()

    def isolated_db():
        with Session(engine) as db:
            yield db

    app.dependency_overrides[get_db] = isolated_db
    try:
        yield TestClient(app), engine, exam_id
    finally:
        app.dependency_overrides.pop(get_db)
        engine.client.drop_database(engine.name)


def register(client, name, role="TEACHER"):
    reply = client.post("/api/v1/auth/register", json={
        "email": f"{name}@example.com", "password": "test-password", "full_name": name, "role": role,
    })
    assert reply.status_code == 201, reply.text
    return {"Authorization": f"Bearer {reply.json()['access_token']}"}


def filled_sheet(pdf, perspective=False, angle=0, ambiguous=False):
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        page = doc[0]
        marks = list(zip(student_code_bubbles(), "012001")) + list(zip(variant_bubbles(), "0101"))
        marks += list(zip(answer_bubbles(1, 1), "B"))
        marks += list(zip(answer_bubbles(2, 1), "ĐSĐĐ"))
        marks += list(zip(answer_bubbles(3, 1), "-1,2"))
        if ambiguous:
            marks += list(zip(answer_bubbles(1, 1), "D"))
        for group, symbol in marks:
            page.draw_circle(group[symbol], 3.5, color=(0.2, 0.2, 0.2), fill=(0.2, 0.2, 0.2))
        pixels = page.get_pixmap(matrix=pymupdf.Matrix(2, 2), colorspace=pymupdf.csGRAY)
        sheet = np.frombuffer(pixels.samples, dtype=np.uint8).reshape(pixels.height, pixels.width)
    if perspective:
        height, width = sheet.shape
        source = np.float32([(0, 0), (width, 0), (width, height), (0, height)])
        destination = np.float32([(185, 105), (1155, 37), (1270, 1470), (20, 1550)])
        transform = cv2.getPerspectiveTransform(source, destination)
        sheet = cv2.warpPerspective(sheet, transform, (1300, 1600), borderValue=235)
        sheet = cv2.rotate(sheet, cv2.ROTATE_180)
    if angle:
        height, width = sheet.shape
        expanded = cv2.copyMakeBorder(sheet, 460, 460, 460, 460, cv2.BORDER_CONSTANT, value=235)
        rotation = cv2.getRotationMatrix2D((460 + width / 2, 460 + height / 2), angle, 1)
        sheet = cv2.warpAffine(expanded, rotation, (expanded.shape[1], expanded.shape[0]), borderValue=235)
    return cv2.imencode(".jpg", sheet)[1].tobytes()


def test_private_gradebook_import_scan_save_and_export(studio):
    client, engine, exam_id = studio
    prefix = "/api/v1/grading"
    teacher = register(client, "teacher")
    other = register(client, "other")
    with Session(engine) as db:
        db.get(MasterExam, exam_id).owner_id = db.query(User.id).filter_by(email="teacher@example.com").scalar()
        db.commit()
    assert TestClient(app).get(prefix + "/classrooms").status_code == 401
    student = register(client, "student", "STUDENT")
    assert client.get(prefix + "/classrooms", headers=student).status_code == 403
    classroom = client.post(prefix + "/classrooms", headers=teacher, json={
        "name": "12A1", "academic_year": "2026-2027",
    }).json()["id"]
    url = f"{prefix}/classrooms/{classroom}"
    assert client.get(url + "/sessions", headers=other).status_code == 404

    workbook = Workbook()
    workbook.active.append(["Số báo danh", "Họ và tên"])
    workbook.active.append(["012001", "Nguyễn An"])
    roster = BytesIO()
    workbook.save(roster)
    imported = client.post(url + "/import", headers=teacher, files={"file": ("lop.xlsx", roster.getvalue())})
    assert imported.status_code == 200, imported.text
    session = client.post(prefix + "/sessions", headers=teacher, json={
        "classroom_id": classroom, "master_exam_id": exam_id,
    })
    assert session.status_code == 201, session.text
    session_id = session.json()["id"]
    session_url = f"{prefix}/sessions/{session_id}"
    assert client.get(session_url, headers=other).status_code == 404
    assert client.get(session_url + "/export", headers=other).status_code == 404
    book = client.get(session_url, headers=teacher).json()
    assert book["statistics"]["count"] == 0
    assert "key" not in book["variants"]["0101"][0]
    sid = book["students"][0]["id"]

    pdf = client.get(prefix + "/omr-sheet", headers=teacher).content
    for variant_image in (filled_sheet(pdf), filled_sheet(pdf, perspective=True), filled_sheet(pdf, angle=30)):
        scan = client.post(prefix + "/scan-omr", headers=teacher, data={"session_id": session_id}, files={
            "file": ("phieu.jpg", variant_image, "image/jpeg"),
        })
        assert scan.status_code == 200, scan.text
        marked = scan.json()
        assert marked["student_id"] == sid
        assert marked["variant_code"] == "0101"
        assert marked["warnings"] == []
        assert marked["answers"] == {"1": "B", "2": "ĐSĐĐ", "3": "-1,2"}
        assert marked["result"]["total_score"] == 1.25
    ambiguous = client.post(prefix + "/scan-omr", headers=teacher, data={"session_id": session_id}, files={
        "file": ("phieu.jpg", filled_sheet(pdf, ambiguous=True), "image/jpeg"),
    }).json()
    assert ambiguous["warnings"] and "1" not in ambiguous["answers"]
    assert client.get(session_url, headers=teacher).json()["statistics"]["count"] == 0

    # A key update after the grading session was opened must leave grading unchanged.
    with Session(engine) as db:
        db.query(ExamVariantItem).filter_by(question_number=1).one().answer_key = "D"
        db.commit()
    payload = {"variant_code": marked["variant_code"], "answers": marked["answers"], "revision": 0}
    item_url = f"{session_url}/students/{sid}"
    saved = client.put(item_url, headers=teacher, json=payload)
    assert saved.status_code == 200, saved.text
    assert saved.json()["result"]["total_score"] == 1.25
    assert saved.json()["statistics"]["histogram"][1] == 1
    assert client.put(item_url, headers=teacher, json=payload).status_code == 409
    report = client.get(session_url + "/export?format=xlsx", headers=teacher).content
    with BytesIO(report) as file:
        worksheet = load_workbook(file).active
        assert worksheet["B4"].value == "012001" and worksheet["H4"].value == 1.25

    assert client.post("/api/v1/auth/logout", headers=teacher).status_code == 200
    assert client.get(session_url, headers=teacher).status_code == 401
