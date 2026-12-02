import re
import random
import uuid
from typing import List, Dict, Any, Optional, Tuple
from backend.mongo import MongoSession as Session
from backend.models import MasterExam, MasterExamItem, ExamVariant, ExamVariantItem, Question, QuestionOption


# =========================================================================
# RULE-01: True/False 4-substatement progressive grading
# (Decision 764/QĐ-BGDĐT)
# =========================================================================

RULE_01_SCALE = {
    0: 0.0,
    1: 0.10,
    2: 0.25,
    3: 0.50,
    4: 1.00,
}


def calculate_rule01_score(
    student_answers: Dict[str, bool],
    correct_answers: Dict[str, bool],
    max_points: float = 1.0,
) -> float:
    """RULE-01: True/False 4-substatement progressive grading logic.
    Conforms strictly to Decision 764/QĐ-BGDĐT:
    - 1 correct sub-statement: 0.10 points (10%)
    - 2 correct sub-statements: 0.25 points (25%)
    - 3 correct sub-statements: 0.50 points (50%)
    - 4 correct sub-statements: 1.00 points (100%)
    - 0 correct sub-statements: 0.00 points (0%)

    Args:
        student_answers: Student responses {'a': True, 'b': False, ...}
        correct_answers: Ground truth {'a': True, 'b': True, ...}
        max_points: Total points for the question (default 1.0)

    Returns:
        Progressive score scaled to max_points.
    """
    if not correct_answers:
        return 0.0

    correct_count = 0
    for label, expected_val in correct_answers.items():
        clean_lbl = str(label).strip().lower()
        # Find matching student key case-insensitively
        for s_lbl, s_val in student_answers.items():
            if str(s_lbl).strip().lower() == clean_lbl:
                if bool(s_val) == bool(expected_val):
                    correct_count += 1
                break

    base_score = RULE_01_SCALE.get(correct_count, 0.0)
    return round(base_score * max_points, 4)


calculate_true_false_score = calculate_rule01_score


# =========================================================================
# RULE-02: Option Anchor Rule
# =========================================================================

ANCHOR_KEYWORD_PATTERNS = [
    r"\bcả\s+[ab]\s+và\s+[bc]\b",
    r"\bcả\s+[abc],\s+[bc]\s+và\s+[cd]\b",
    r"\bcả\s+[a-d]\s+và\s+[a-d]\b",
    r"\bcả\s+(?:3|ba)\s+(?:đáp\s+án|phương\s+án|ý)\s+trên\b",
    r"\btất\s+cả\s+(?:các\s+)?(?:đáp\s+án|phương\s+án|ý)\s+trên\b",
    r"\btất\s+cả\s+phương\s+án\s+trên\b",
    r"\btất\s+cả\s+đáp\s+án\s+trên\b",
    r"\btất\s+cả\s+đều\s+(?:đúng|sai)\b",
    r"\bkhông\s+có\s+(?:đáp\s+án|phương\s+án|giá\s+trị)(?:\s+nào)?(?:\s+(?:đúng|thỏa\s+mãn))?\b",
    r"\bkhông\s+tồn\s+tại\b",
]

ANCHOR_REGEX = re.compile("|".join(ANCHOR_KEYWORD_PATTERNS), re.IGNORECASE)
OPTION_REFERENCES = re.compile(r"\bcả\s+([A-F](?:\s*,\s*[A-F])*)\s+và\s+([A-F])\b", re.IGNORECASE)


def is_anchor_option(opt: Any) -> bool:
    """Check if an option must be locked to position D (RULE-02)."""
    if getattr(opt, "is_fixed", False):
        return True
    content = getattr(opt, "content", "") or ""
    if ANCHOR_REGEX.search(content.strip()):
        return True
    return False


def shuffle_options_with_anchor_rule(
    options: List[QuestionOption],
    rng: Optional[random.Random] = None,
) -> Tuple[List[QuestionOption], Dict[str, str], str]:
    """Applies Option Anchor Rule (RULE-02):
    - Any option with is_fixed=True or containing position-dependent phrases
      ('Cả A và B', 'Tất cả các đáp án trên', 'Không có đáp án nào') is LOCKED at position D (the last slot).
    - Other options are randomly permuted across the remaining slots.

    Returns:
    - new_ordered_options: list of options in new order
    - option_mapping: dict mapping original label -> new label
    - correct_variant_label: the label of the correct option in this variant
    """
    labels = ["A", "B", "C", "D", "E", "F"][:len(options)]
    _rnd = rng or random

    fixed_options = []
    movable_options = []

    for opt in options:
        if is_anchor_option(opt):
            fixed_options.append(opt)
        else:
            movable_options.append(opt)

    # Preserve the options referenced by an anchor such as "Cả A và B".
    referenced = set()
    for opt in fixed_options:
        match = OPTION_REFERENCES.search(opt.content or "")
        if match:
            referenced.update(label.strip().upper() for label in match[1].split(","))
            referenced.add(match[2].upper())
    free_labels = labels[:len(movable_options)]
    locked = {opt.label: opt for opt in movable_options if opt.label in referenced}
    if locked.keys() - set(free_labels):
        variant_options = sorted(options, key=lambda opt: opt.label)
    else:
        movable_options = [opt for opt in movable_options if opt.label not in locked]
        _rnd.shuffle(movable_options)
        shuffled = iter(movable_options)
        variant_options = [locked[label] if label in locked else next(shuffled) for label in free_labels]
        variant_options.extend(fixed_options)

    option_mapping: Dict[str, str] = {}
    correct_variant_label = ""

    for idx, opt in enumerate(variant_options):
        new_label = labels[idx] if idx < len(labels) else str(idx + 1)
        orig_label = opt.label
        option_mapping[orig_label] = new_label
        if opt.is_correct:
            correct_variant_label = new_label

    return variant_options, option_mapping, correct_variant_label


def question_answer_key(question):
    if question.item_format == "SINGLE_CHOICE":
        return next((option.label for option in question.options if option.is_correct), "")
    if question.item_format == "TRUE_FALSE_GROUP":
        return ", ".join(f"{sub.label}-{'Đ' if sub.is_true else 'S'}" for sub in question.sub_statements)
    if question.item_format == "SHORT_ANSWER":
        return question.short_answer_key or (
            question.sub_statements[0].correct_answer if question.sub_statements else ""
        )
    return ""


def question_passage_id(question) -> Optional[str]:
    return getattr(question, "passage_id", None) or getattr(question, "parent_id", None)


def question_passage_content(question) -> Optional[str]:
    content = getattr(question, "passage_content", None)
    parent = getattr(question, "parent", None)
    if content or not parent:
        return content
    return parent.passage_content or re.sub(
        r"^\*{0,2}Ngữ liệu[^\n]*\bcho [Cc]âu[^\n]*:\*{0,2}\s*", "", parent.stem,
        count=1,
    )


def generate_shuffled_variants(
    master_exam_id: str,
    db: Session,
    variant_codes: Optional[List[str]] = None,
    seed: Optional[int] = None,
) -> List[ExamVariant]:
    """Generates N safe exam variants adhering to 4 core principles:
    1. Section Integrity: questions remain within their respective section (Part I, Part II, Part III).
    2. Passage Integrity (RULE-03): passage parent and child questions remain strictly contiguous.
    3. Option Anchor Rule (RULE-02): position-dependent options locked at last position (D).
    4. Key Generator: derives exact answer key matrix across all variants.
    """
    db.lock(f"exam:{master_exam_id}")
    master_exam = db.get(MasterExam, master_exam_id)
    if not master_exam:
        raise ValueError(f"MasterExam with id '{master_exam_id}' not found.")

    if not variant_codes:
        variant_codes = ["101", "102", "103", "104"]

    if len(set(variant_codes)) != len(variant_codes):
        raise ValueError("Mã đề phải khác nhau.")
    if any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,19}", code) for code in variant_codes):
        raise ValueError("Mã đề chỉ gồm chữ cái, chữ số, dấu gạch ngang hoặc gạch dưới (tối đa 20 ký tự).")
    db.prefetch([master_exam], "items.question.options", "items.question.sub_statements")
    if not master_exam.items:
        raise ValueError("Đề gốc chưa có câu hỏi để trộn.")

    # Delete existing variants if re-shuffling
    db.query(ExamVariant).filter(ExamVariant.master_exam_id == master_exam_id).delete()

    master_items = master_exam.items  # Ordered by section and order_index

    # Group items by section (Section 1: SINGLE_CHOICE, 2: TRUE_FALSE, 3: SHORT_ANSWER, 4: OTHER)
    sections_dict: Dict[int, List[MasterExamItem]] = {}
    for item in master_items:
        sections_dict.setdefault(item.section, []).append(item)

    created_variants: List[ExamVariant] = []

    for v_idx, code in enumerate(variant_codes):
        # Create deterministic RNG per variant if seed provided
        variant_rng = random.Random(seed + v_idx) if seed is not None else random.Random()

        variant = ExamVariant(
            id=str(uuid.uuid4()),
            master_exam_id=master_exam.id,
            variant_code=str(code)
        )
        db.add(variant)

        variant_order_index = 1

        for sec_num in sorted(sections_dict.keys()):
            sec_items = sections_dict[sec_num]

            # Group by passage to preserve Passage Integrity (RULE-03)
            # Standalone items form 1-item blocks; passage child questions form multi-item blocks
            blocks: List[List[MasterExamItem]] = []
            passage_groups: Dict[str, List[MasterExamItem]] = {}

            for it in sec_items:
                pid = question_passage_id(it.question)
                if pid:
                    passage_groups.setdefault(pid, []).append(it)
                else:
                    blocks.append([it])

            # Append passage blocks (preserving inner child question order)
            for p_items in passage_groups.values():
                blocks.append(p_items)

            # Shuffle blocks within section (Section Integrity + Passage Integrity)
            variant_rng.shuffle(blocks)

            # Flatten blocks: child questions in each passage block remain strictly contiguous
            shuffled_sec_items: List[MasterExamItem] = []
            for blk in blocks:
                shuffled_sec_items.extend(blk)

            # Process each question in this section
            for item in shuffled_sec_items:
                q = item.question
                opt_mapping = None
                ans_key_str = question_answer_key(q)

                if q.item_format == "SINGLE_CHOICE" and q.options:
                    _, opt_mapping, correct_lbl = shuffle_options_with_anchor_rule(list(q.options), rng=variant_rng)
                    ans_key_str = correct_lbl

                var_item = ExamVariantItem(
                    id=str(uuid.uuid4()),
                    variant_id=variant.id,
                    question_id=q.id,
                    section_number=sec_num,
                    question_number=variant_order_index,
                    original_question_number=item.question_number if hasattr(item, "question_number") else item.order_index,
                    option_mapping=opt_mapping if opt_mapping else None,
                    answer_key=ans_key_str
                )
                db.add(var_item)
                variant_order_index += 1

        created_variants.append(variant)

    db.commit()
    return created_variants


def answer_key_rows(master: MasterExam, variants: List[ExamVariant]) -> List[Dict[str, Any]]:
    """Return keys in printed question order with both global and in-section positions."""
    indexed_variants = {
        variant.variant_code: {item.variant_order_index: item.answer_key for item in variant.items}
        for variant in variants
    }
    rows = []
    section_positions: Dict[int, int] = {}
    for item in master.items:
        index = item.order_index
        section = item.section
        section_positions[section] = section_positions.get(section, 0) + 1
        row = {
            "master_question_index": index,
            "section": section,
            "question_in_section": section_positions[section],
            "item_format": item.question.item_format,
            "master_answer_key": question_answer_key(item.question),
        }
        for code, keys in indexed_variants.items():
            row[f"variant_{code}"] = keys.get(index) or "-"
        rows.append(row)
    return rows


def get_answer_key_matrix(master_exam_id: str, db: Session) -> Dict[str, Any]:
    """Generate the answer key matrix comparing the master and all saved variants."""
    master = db.get(MasterExam, master_exam_id)
    if not master:
        raise ValueError(f"MasterExam with id '{master_exam_id}' not found.")

    db.prefetch([master], "variants.items", "items.question.options", "items.question.sub_statements")
    variants = master.variants
    rows = answer_key_rows(master, variants)
    return {
        "master_exam_id": master.id,
        "master_title": master.title,
        "variant_codes": [variant.variant_code for variant in variants],
        "key_matrix": rows,
        "quick_keys": {
            variant.variant_code: {
                row["master_question_index"]: row[f"variant_{variant.variant_code}"] for row in rows
            }
            for variant in variants
        },
    }
