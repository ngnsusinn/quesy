"""Grading services for Quesy examination system according to Circular 32/2018
and Decision 764/QD-BGDDT (2025 format).
"""
from decimal import Decimal
import re
from statistics import median, pstdev

from backend.services.shuffling_engine import calculate_rule01_score

from backend.services.shuffling_engine import RULE_01_SCALE as PROGRESSIVE_SCORE_SCALE

calculate_true_false_score = calculate_rule01_score

SECTION_FORMATS = {
    1: "SINGLE_CHOICE",
    2: "TRUE_FALSE_GROUP",
    3: "SHORT_ANSWER",
}


def snapshot_answer_keys(master):
    """Capture published answer keys and scoring weights at the start of grading."""
    originals = {item.question_number: item for item in master.items}
    variants = {}
    for variant in master.variants:
        code = variant.variant_code
        if code in variants:
            raise ValueError(f"Mã đề {code} bị trùng.")
        questions = []
        positions = {section: 0 for section in SECTION_FORMATS}
        for item in variant.items:
            original = originals.get(item.original_question_number)
            section = item.section_number
            kind = item.question.item_format
            if not original or original.question_id != item.question_id or original.section != section:
                raise ValueError(f"Mã đề {code} đã lệch với đề gốc. Hãy trộn lại trước khi lập kỳ chấm.")
            if SECTION_FORMATS.get(section) != kind:
                raise ValueError(f"Mã đề {code} có thể thức chưa hỗ trợ tại câu {item.question_number}.")
            key = (item.answer_key or "").strip()
            if kind == "TRUE_FALSE_GROUP":
                pairs = re.findall(r"([a-d])\s*-\s*([ĐDS])", key, re.IGNORECASE)
                key = {label.lower(): value.upper() != "S" for label, value in pairs}
                valid = set(key) == set("abcd")
            elif kind == "SINGLE_CHOICE":
                valid = key in {"A", "B", "C", "D"}
            else:
                # Older variants used a placeholder even when a short answer was configured.
                if key == "Đáp án tự luận/ngắn":
                    key = (item.question.short_answer_key or "").strip()
                valid = bool(key)
            if not valid:
                raise ValueError(f"Mã đề {code} thiếu đáp án hợp lệ ở câu {item.question_number}.")
            positions[section] += 1
            questions.append({
                "number": item.question_number,
                "section": section,
                "section_position": positions[section],
                "kind": kind,
                "key": key,
                "points": original.points,
                "tolerance": item.question.tolerance or 0.0,
                "original_number": original.question_number,
            })
        if not questions or len(questions) != len(originals) or len({q["original_number"] for q in questions}) != len(originals):
            raise ValueError(f"Mã đề {code} chưa có câu hỏi.")
        variants[code] = questions
    if not variants:
        raise ValueError("Hãy trộn ít nhất một mã đề trước khi lập kỳ chấm.")
    return variants


def normalize_short_answer(value):
    return value.strip().removeprefix("$").removesuffix("$").strip().replace("−", "-").replace(",", ".")


def short_answer_matches(answer, key, tolerance):
    answer = normalize_short_answer(answer)
    key = normalize_short_answer(key)
    numeric = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)"
    if re.fullmatch(numeric, answer) and re.fullmatch(numeric, key):
        return abs(Decimal(answer) - Decimal(key)) <= Decimal(str(tolerance))
    return answer.casefold() == key.casefold()


def grade_answers(questions, answers):
    numbers = {str(question["number"]) for question in questions}
    if answers.keys() - numbers:
        raise ValueError("Có câu trả lời nằm ngoài mã đề đã chọn.")
    section_scores = dict.fromkeys(SECTION_FORMATS, 0.0)
    normalized = {}
    details = {}
    for question in questions:
        number = str(question["number"])
        answer = answers.get(number, "").strip().upper()
        key = question["key"]
        kind = question["kind"]
        points = question["points"]
        if kind == "TRUE_FALSE_GROUP":
            answer = "".join(answer.split()).replace("D", "Đ").replace("T", "Đ").replace("F", "S")
            if not re.fullmatch(r"[ĐS-]{0,4}", answer):
                raise ValueError(f"Câu {number}: nhập tối đa 4 ký tự Đ/S, dùng - cho ý bỏ trống.")
            choices = {label: mark == "Đ" for label, mark in zip("abcd", answer) if mark != "-"}
            awarded = calculate_rule01_score(choices, key, points)
        else:
            if kind == "SINGLE_CHOICE" and answer not in {"", "A", "B", "C", "D"}:
                raise ValueError(f"Câu {number}: nhập A, B, C hoặc D.")
            matched = answer == key if kind == "SINGLE_CHOICE" else short_answer_matches(answer, key, question["tolerance"])
            awarded = points if answer and matched else 0.0
        if answer:
            normalized[number] = answer
        section_scores[question["section"]] += awarded
        details[str(question["original_number"])] = round(awarded, 4)
    result = {f"score_part_{part}": round(score, 4) for part, score in section_scores.items()}
    result["total_score"] = round(sum(section_scores.values()), 4)
    result["item_scores"] = details
    return normalized, result


SCORE_BANDS = ((8, "Giỏi"), (6.5, "Khá"), (5, "Trung bình"), (0, "Chưa đạt"))


def score_rank(score):
    return next(label for threshold, label in SCORE_BANDS if score >= threshold)


def score_statistics(scores):
    bins = [0] * 11
    ranks = {label: 0 for _, label in SCORE_BANDS}
    for score in scores:
        bins[min(10, int(score))] += 1
        ranks[score_rank(score)] += 1
    return {
        "count": len(scores),
        "mean": round(sum(scores) / len(scores), 2) if scores else None,
        "median": round(median(scores), 2) if scores else None,
        "stddev": round(pstdev(scores), 2) if scores else None,
        "histogram": bins,
        "ranks": ranks,
    }


def gradebook_statistics(rows, variants):
    results = [row["submission"]["result"] for row in rows if row["submission"]]
    stats = score_statistics([result["total_score"] for result in results])
    stats["items"] = []
    if len(results) >= 4:
        ordered = sorted(results, key=lambda result: result["total_score"], reverse=True)
        size = max(1, round(len(results) * 0.27))
        by_number = sorted(next(iter(variants.values())), key=lambda item: item["original_number"])
        for item in by_number:
            number = str(item["original_number"])
            full_credit = [
                result["item_scores"].get(number, -1) == round(item["points"], 4) for result in ordered
            ]
            difference = round((sum(full_credit[:size]) - sum(full_credit[-size:])) / size, 3)
            stats["items"].append({
                "number": item["original_number"],
                "difficulty": round(sum(full_credit) / len(results), 3),
                "discrimination": difference,
                "review": difference < 0.20,
            })
    return stats
