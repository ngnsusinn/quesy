"""Excel & CSV Roster Import/Export Service for Quesy
Supports teacher grade sheet export with UTF-8 BOM encoding for seamless Microsoft Excel compatibility.
Conforms to MoET Circular 32/2018/TT-BGDĐT and Circular 22/2021/TT-BGDĐT grading rules.
"""

import csv
import io
import unicodedata
from typing import List, Dict, Any, Union
from openpyxl import Workbook, load_workbook

from backend.services.grading import score_rank

HEADERS = [
    "STT", "Số Báo Danh (SBD)", "Họ và Tên", "Mã Đề",
    "Điểm Phần I (TN 4 lựa chọn)", "Điểm Phần II (Đúng/Sai)",
    "Điểm Phần III (Trả lời ngắn)", "Tổng Điểm (Thang 10)", "Xếp Loại",
]


def score_rows(students):
    for idx, student in enumerate(students, 1):
        scores = [
            float(student.get(f"score_part_{part}", 0.0)) for part in range(1, 4)
        ]
        total = round(student.get("total_score", sum(scores)), 2)
        yield [
            idx, student.get("student_code", f"{idx:04d}"),
            student.get("full_name", f"Học sinh {idx}"),
            student.get("variant_code", "101"), *scores, total, score_rank(total),
        ]


def csv_text_cell(value):
    if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")):
        return "'" + value
    return value


def export_roster_to_csv_bytes(
    students: List[Dict[str, Any]],
    classroom_name: str = "12A1",
    exam_title: str = "Khảo sát chất lượng Toán 12"
) -> bytes:
    """Exports student scores and roster to a CSV with UTF-8 BOM for Microsoft Excel."""
    output = io.StringIO()
    # Write UTF-8 BOM so Excel opens it with Vietnamese diacritics rendered perfectly
    output.write('\ufeff')

    writer = csv.writer(output, delimiter=',', quoting=csv.QUOTE_MINIMAL)

    # Title & Metadata
    writer.writerow([f"BẢNG ĐIỂM CHI TIẾT - {exam_title.upper()}"])
    writer.writerow([f"Lớp: {classroom_name}", f"Tổng số học sinh: {len(students)}"])
    writer.writerow([])

    writer.writerow(HEADERS)
    for row in score_rows(students):
        writer.writerow([
            csv_text_cell(value) if isinstance(value, str) else
            f"{value:.2f}" if isinstance(value, float) else value
            for value in row
        ])

    return output.getvalue().encode('utf-8')


def parse_student_roster_csv(csv_text_or_bytes: Union[str, bytes]) -> List[Dict[str, str]]:
    """Parses an uploaded student list CSV or TSV file."""
    text = (
        csv_text_or_bytes.decode("utf-8-sig")
        if isinstance(csv_text_or_bytes, bytes) else csv_text_or_bytes.lstrip("\ufeff")
    )
    for delimiter in (",", ";", "\t"):
        students = parse_roster_rows(csv.reader(io.StringIO(text), delimiter=delimiter))
        if students:
            return students
    return []


def parse_roster_rows(rows):
    aliases = {
        "student_code": {"sbd", "so bao danh", "so bao danh (sbd)", "ma hoc sinh", "student_code"},
        "full_name": {"ho va ten", "ho ten", "ten hoc sinh", "full_name"},
        "date_of_birth": {"ngay sinh", "date_of_birth"},
        "gender": {"gioi", "gioi tinh", "gender"},
    }
    positions = {}
    students = []
    for row in rows:
        values = [str(value).strip() if value is not None else "" for value in row]
        if not any(values):
            continue
        if not positions:
            headers = [
                "".join(c for c in unicodedata.normalize("NFD", value.lower())
                        if not unicodedata.combining(c)).replace("đ", "d")
                for value in values
            ]
            found = {
                field: index for field, names in aliases.items()
                for index, name in enumerate(headers) if name in names
            }
            if {"student_code", "full_name"} <= found.keys():
                positions = found
            continue
        student = {
            field: values[index] if (index := positions.get(field, len(values))) < len(values) else ""
            for field in aliases
        }
        if student["student_code"] or student["full_name"]:
            students.append(student)
    return students


def parse_student_roster_xlsx(data):
    workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    try:
        return parse_roster_rows(workbook.active.iter_rows(values_only=True))
    finally:
        workbook.close()


def export_roster_to_xlsx_bytes(students, classroom_name, exam_title):
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Bảng điểm"
    sheet.append([f"Bảng điểm - {exam_title}"])
    sheet.append([f"Lớp: {classroom_name}"])
    sheet.append(HEADERS)
    for row in score_rows(students):
        sheet.append(row)
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"
            elif isinstance(cell.value, float):
                cell.number_format = "0.00"
    sheet.freeze_panes = "D4"
    for column, width in zip("ABCDEFGHI", (7, 23, 32, 14, 30, 30, 32, 27, 16)):
        sheet.column_dimensions[column].width = width
    output = io.BytesIO()
    workbook.save(output)
    return output.getvalue()
