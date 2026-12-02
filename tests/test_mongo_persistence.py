from datetime import datetime
from uuid import uuid4

import pytest
from sqlalchemy.exc import IntegrityError

from backend.models import Question, QuestionOption
from backend.mongo import MongoSession


def test_imported_question_is_queryable_and_keeps_microseconds(isolated_database):
    question_id = str(uuid4())
    exact_timestamp = "2026-12-02T04:56:28.688444"
    isolated_database.questions.insert_one({
        "_id": question_id, "id": question_id, "stem": "Câu hỏi đã nhập",
        "question_type": "SHORT_ANSWER", "is_defective": 0, "created_at": exact_timestamp,
        "status": "APPROVED", "cognitive_level": "RECOGNITION",
    })
    with MongoSession(isolated_database) as db:
        question = db.query(Question).filter(Question.id == question_id, Question.is_defective.is_(False)).one()
        assert question.created_at == datetime.fromisoformat(exact_timestamp)
        assert question.item_format == "SHORT_ANSWER"
        assert question.is_defective is False
        question.stem = "Câu hỏi đã chỉnh sửa"
        db.commit()
    with MongoSession(isolated_database) as db:
        assert db.get(Question, question_id).stem == "Câu hỏi đã chỉnh sửa"
        assert isolated_database.questions.find_one({"_id": question_id})["created_at"] == exact_timestamp


def test_invalid_reference_rolls_back_the_whole_write(isolated_database):
    question_id = str(uuid4())
    with pytest.raises(IntegrityError), MongoSession(isolated_database) as db:
        db.add(Question(id=question_id, stem="Câu hỏi hợp lệ"))
        db.flush()
        db.add(QuestionOption(question_id=str(uuid4()), label="A", content="Phương án lạc liên kết"))
        db.commit()
    assert isolated_database.questions.find_one({"_id": question_id}) is None


def test_stale_write_cannot_overwrite_a_saved_edit(isolated_database):
    with MongoSession(isolated_database) as first, MongoSession(isolated_database) as second:
        initial = Question(stem="Đề bài gốc")
        first.add(initial)
        first.commit()
        newest = second.get(Question, initial.id)
        newest.stem = "Đề bài đã lưu"
        second.commit()
        initial.stem = "Đề bài cũ"
        with pytest.raises(IntegrityError):
            first.commit()
    assert isolated_database.questions.find_one({"_id": initial.id})["stem"] == "Đề bài đã lưu"
