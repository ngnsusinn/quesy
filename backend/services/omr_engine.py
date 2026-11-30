"""Shared layout and optical mark reader for the Quesy A4 answer sheet."""

from io import BytesIO
import re
from string import digits

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError
from reportlab.lib.pagesizes import A4

WIDTH, HEIGHT = A4
MARKERS = [(28, 28), (WIDTH - 28, 28), (WIDTH - 28, HEIGHT - 28), (28, HEIGHT - 28)]
ORIENTATION_MARKER = (54, 28)
RADIUS = 5.2
SCALE = 2
NUMERIC = "-," + digits
PART_CAPACITY = {1: 12, 2: 4, 3: 6}


def columns(xs, y, symbols, step):
    return [{symbol: (x, y + row * step) for row, symbol in enumerate(symbols)} for x in xs]


def student_code_bubbles():
    return columns([310 + 18 * index for index in range(6)], 113, digits, 12)


def variant_bubbles():
    return columns([463 + 18 * index for index in range(4)], 113, digits, 12)


def answer_bubbles(section, position):
    index = position - 1
    if section == 1:
        x = 81 + 256 * (index // 6)
        return [{choice: (x + offset * 27, 276 + (index % 6) * 15)
                 for offset, choice in enumerate("ABCD")}]
    if section == 2:
        return [
            {"Đ": (104 + offset * 117, 402 + index * 19), "S": (130 + offset * 117, 402 + index * 19)}
            for offset in range(4)
        ]
    x = 75 + (index % 3) * 170
    y = 540 + (index // 3) * 148
    return columns([x + offset * 20 for offset in range(4)], y, NUMERIC, 9.7)


def draw_sheet(output, normal_font, bold_font):
    from reportlab.pdfgen.canvas import Canvas

    pdf = Canvas(output, pagesize=A4)

    def text(x, y, value, size=9, bold=False):
        pdf.setFont(bold_font if bold else normal_font, size)
        pdf.drawString(x, HEIGHT - y, value)

    def square(x, y, size):
        pdf.rect(x - size / 2, HEIGHT - y - size / 2, size, size, fill=1, stroke=0)

    def bubbles(groups, print_labels=True, radius=RADIUS):
        pdf.setLineWidth(0.55)
        for group in groups:
            for symbol, (x, y) in group.items():
                pdf.circle(x, HEIGHT - y, radius, fill=0)
                if print_labels:
                    pdf.setFont(normal_font, 4.9)
                    pdf.drawCentredString(x, HEIGHT - y - 1.65, symbol)

    pdf.setTitle("Quesy - Phieu tra loi trac nghiem")
    for x, y in MARKERS:
        square(x, y, 14)
    square(*ORIENTATION_MARKER, 6)
    text(113, 49, "PHIẾU TRẢ LỜI TRẮC NGHIỆM QUESY", size=16, bold=True)
    text(116, 66, "Tô kín ô bằng bút chì. Giữ nguyên bốn mốc đen khi in và chụp.")
    text(45, 105, "Họ và tên: ...........................................................")
    text(45, 129, "Lớp: ..........................  SBD: .............................")
    text(45, 156, "SBD ngắn hơn 6 chữ số: tô từ cột trái.")
    text(45, 172, "Mã đề 3 chữ số: để trống cột cuối.")
    text(306, 95, "SỐ BÁO DANH", bold=True)
    text(455, 95, "MÃ ĐỀ", bold=True)
    bubbles(student_code_bubbles())
    bubbles(variant_bubbles())

    text(45, 253, "PHẦN I. Chọn một phương án cho mỗi câu", bold=True)
    for position in range(1, 13):
        groups = answer_bubbles(1, position)
        x, y = groups[0]["A"]
        text(x - 27, y + 3, str(position))
        bubbles(groups)
    text(45, 374, "PHẦN II. Chọn đúng hoặc sai cho từng ý", bold=True)
    for index, label in enumerate("abcd"):
        text(112 + 117 * index, 390, f"Ý {label}", bold=True)
    for position in range(1, 5):
        groups = answer_bubbles(2, position)
        text(49, groups[0]["Đ"][1] + 3, str(position))
        bubbles(groups)
    text(45, 489, "PHẦN III. Tô kết quả từ cột trái. Bỏ trống các cột không dùng.", bold=True)
    for position in range(1, 7):
        groups = answer_bubbles(3, position)
        x, y = groups[0]["-"]
        text(x - 5, y - 21, f"Câu {position}", bold=True)
        bubbles(groups, radius=4.4)
    pdf.showPage()
    pdf.save()


def align_sheet(gray):
    height, width = gray.shape
    if min(height, width) < 300:
        raise ValueError("Ảnh quá nhỏ. Hãy chụp lại rõ cả bốn góc phiếu.")
    # Find solid, approximately square fiducials on a reduced image.
    factor = min(1, 1200 / max(height, width))
    view = cv2.resize(gray, None, fx=factor, fy=factor, interpolation=cv2.INTER_AREA) if factor < 1 else gray
    _, mask = cv2.threshold(view, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    candidates = []
    for contour in contours:
        (x, y), (w, h), _ = cv2.minAreaRect(contour)
        area = cv2.contourArea(contour)
        if (w >= 6 and h >= 6 and max(w, h) <= min(view.shape) * 0.08
                and 0.58 <= w / h <= 1.72 and area / (w * h) >= 0.75):
            candidates.append((x, y, area))
    if len(candidates) >= 4:
        # The four markers have the same printed size and surround all answer marks.
        largest = max(area for _, _, area in candidates)
        points = np.float32([(x, y) for x, y, area in candidates if area >= largest * 0.25])
        if len(points) >= 4:
            sums = points.sum(axis=1)
            diffs = points[:, 0] - points[:, 1]
            corners = [sums.argmin(), diffs.argmax(), sums.argmax(), diffs.argmin()]
            if len(set(corners)) == 4 and cv2.contourArea(points[corners]) > view.size * 0.16:
                target = np.float32(MARKERS) * SCALE
                for shift in range(4):
                    source = points[np.roll(corners, shift)]
                    matrix = cv2.getPerspectiveTransform(source, target)
                    aligned = cv2.warpPerspective(
                        view, matrix, (round(WIDTH * SCALE), round(HEIGHT * SCALE)),
                        borderValue=255,
                    )
                    if ink_at(aligned, ORIENTATION_MARKER, radius=1.8) > 0.72:
                        return aligned
    raise ValueError("Không nhận ra đủ mốc của phiếu Quesy. Hãy chụp trọn phiếu, tránh bóng và lóa.")


def ink_at(gray, point, radius=2.8):
    x, y = (round(value * SCALE) for value in point)
    inner = round(radius * SCALE)
    outer = round(8 * SCALE)
    patch = gray[y - outer:y + outer + 1, x - outer:x + outer + 1]
    offsets = np.arange(-outer, outer + 1)
    distances = offsets[:, None] ** 2 + offsets ** 2
    background = np.percentile(patch, 85)
    if background < 25:
        return 1.0
    core = patch[distances <= inner ** 2]
    return float(np.mean(np.clip((background - core.astype(float)) / background, 0, 1)))


def read_group(gray, group):
    marks = [(symbol, ink_at(gray, center)) for symbol, center in group.items()]
    selected = [symbol for symbol, ink in marks if ink >= 0.44]
    if len(selected) == 1 and all(ink < 0.30 for symbol, ink in marks if symbol != selected[0]):
        return selected[0], False
    return "", any(ink >= 0.30 for _, ink in marks)


def read_columns(gray, groups):
    marks = [read_group(gray, group) for group in groups]
    value = "".join(mark or " " for mark, _ in marks).rstrip()
    uncertain = " " in value or any(issue for _, issue in marks)
    return value.replace(" ", ""), uncertain


def scan_sheet(data, variants):
    try:
        with Image.open(BytesIO(data)) as image:
            if image.width * image.height > 24_000_000:
                raise ValueError("Ảnh vượt giới hạn 24 megapixel.")
            gray = np.asarray(ImageOps.exif_transpose(image).convert("L"))
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("Không đọc được ảnh phiếu.") from exc
    aligned = align_sheet(gray)
    student_code, student_issue = read_columns(aligned, student_code_bubbles())
    variant_code, variant_issue = read_columns(aligned, variant_bubbles())
    warnings = []
    if student_issue or not student_code:
        warnings.append("Số báo danh chưa rõ. Hãy chọn học sinh để đối chiếu.")
    if variant_issue or variant_code not in variants:
        return {
            "student_code": "" if student_issue else student_code, "variant_code": "",
            "answers": {}, "warnings": warnings + ["Mã đề chưa rõ hoặc không thuộc kỳ chấm."],
        }
    questions = variants[variant_code]
    if any(question["section_position"] > PART_CAPACITY[question["section"]] for question in questions):
        raise ValueError("Mã đề có nhiều câu hơn sức chứa của mẫu phiếu Quesy.")
    answers = {}
    for question in questions:
        section = question["section"]
        position = question["section_position"]
        groups = answer_bubbles(section, position)
        if section == 3:
            answer, issue = read_columns(aligned, groups)
            if answer and not re.fullmatch(r"-?(?:\d+(?:,\d+)?|,\d+)", answer):
                answer, issue = "", True
        else:
            marks = [read_group(aligned, group) for group in groups]
            issue = any(review for _, review in marks)
            answer = "".join(mark or "-" for mark, _ in marks).rstrip("-")
        if issue:
            warnings.append(f"Phần {section}, câu {position} có ô tô cần xem lại.")
        if answer:
            answers[str(question["number"])] = answer
    return {
        "student_code": "" if student_issue else student_code, "variant_code": variant_code,
        "answers": answers, "warnings": warnings,
    }
