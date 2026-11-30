import os
import io
import re
import sys
import shutil
import zipfile
import json
import csv
from concurrent.futures import ThreadPoolExecutor
from html import escape
import subprocess
import logging
from tempfile import TemporaryDirectory
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple, Union

from sqlalchemy.orm import Session
from backend.models import MasterExam, ExamVariant, Question, ExamVariantItem
from backend.services.composer_service import compile_latex_to_pdf
from backend.services.latex_converter import sanitize_latex_for_xetex
from backend.services.shuffling_engine import answer_key_rows, question_passage_id, question_passage_content

logger = logging.getLogger("quesy.docx_exporter")

STORAGE_EXPORTS_DIR = Path(__file__).resolve().parent.parent.parent / "storage" / "exports"
STORAGE_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

STORAGE_MATH_CACHE = Path(__file__).resolve().parent.parent.parent / "storage" / "math_cache"
STORAGE_MATH_CACHE.mkdir(parents=True, exist_ok=True)




def clean_math_expr(text: str) -> str:
    """Strips math delimiters ($...$, $$...$$, ${...}$, $${...}$$) and single outer enclosing braces."""
    if not text:
        return ""
    s = text.strip()
    # Strip any enclosing single or double quotes (e.g. "'${...}'")
    while (s.startswith("'") and s.endswith("'")) or (s.startswith('"') and s.endswith('"')):
        s = s[1:-1].strip()
    if s.startswith("${") and s.endswith("}$"):
        s = s[2:-2].strip()
    elif s.startswith("$$") and s.endswith("$$"):
        s = s[2:-2].strip()
    elif s.startswith("$") and s.endswith("$"):
        s = s[1:-1].strip()
    while s.startswith("{") and s.endswith("}"):
        depth = 0
        is_enclosing = True
        for idx, ch in enumerate(s):
            if ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
                if depth == 0 and idx < len(s) - 1:
                    is_enclosing = False
                    break
        if is_enclosing and depth == 0:
            s = s[1:-1].strip()
        else:
            break
    # Promote \frac to \dfrac for full-size professional math exam display
    s = re.sub(r"(?<![a-zA-Z\\])\\frac(?![a-zA-Z])", r"\\dfrac", s)
    return s


# ---------------------------------------------------------------------------
# PDF Conversion & Multi-format Export (3-Tier Resilient Engine)
# ---------------------------------------------------------------------------

logger = logging.getLogger("quesy.docx_exporter")

EDGE_BROWSER_PATHS = [
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
    Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
]


def find_browser_executable() -> Optional[Path]:
    """Finds available Edge or Chrome or Chromium executable cross-platform (Windows, Linux, macOS)."""
    # 1. System PATH lookup (Linux, macOS, standard Windows PATH)
    for name in ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge", "edge"]:
        found = shutil.which(name)
        if found:
            return Path(found)

    # 2. Linux standard locations
    linux_paths = [
        Path("/usr/bin/google-chrome"),
        Path("/usr/bin/google-chrome-stable"),
        Path("/usr/bin/chromium"),
        Path("/usr/bin/chromium-browser"),
        Path("/snap/bin/chromium"),
    ]
    for p in linux_paths:
        if p.exists():
            return p

    # 3. Windows standard locations
    windows_paths = [
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    ]
    for p in windows_paths:
        if p.exists():
            return p

    # 4. macOS standard locations
    mac_paths = [
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    ]
    for p in mac_paths:
        if p.exists():
            return p

    return None


def convert_html_to_pdf_browser(html_path: Path, pdf_path: Path) -> bool:
    """Renders HTML directly into high-fidelity vector PDF via headless Edge or Chrome."""
    browser_exe = find_browser_executable()
    if not browser_exe:
        return False
    try:
        with TemporaryDirectory(prefix="quesy-chromium-", ignore_cleanup_errors=True) as profile:
            cmd = [
                str(browser_exe),
                "--headless",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-gpu",
                "--no-sandbox",
                "--disable-dev-shm-usage",
                "--no-pdf-header-footer",
                f"--user-data-dir={profile}",
                f"--print-to-pdf={pdf_path.resolve()}",
                html_path.resolve().as_uri()
            ]
            res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
            if res.returncode:
                logger.warning("Browser exited with status %s: %s", res.returncode, res.stderr[-800:])
            return res.returncode == 0 and _valid_pdf(pdf_path)
    except Exception as e:
        logger.warning(f"Browser HTML-to-PDF conversion failed: {e}")
        return False


def _valid_pdf(path: Path) -> bool:
    from pypdf import PdfReader

    try:
        with path.open("rb") as stream:
            return stream.read(5) == b"%PDF-" and bool(PdfReader(stream).pages)
    except Exception as e:
        logger.warning("Invalid PDF %s: %s", path.name, e)
        return False


def published_options(item):
    mapping = item.option_mapping
    if isinstance(mapping, str):
        mapping = json.loads(mapping)
    mapping = mapping or {}
    options = [(mapping.get(option.label, option.label), option) for option in item.question.options]
    return sorted(options, key=lambda pair: pair[0])


def items_with_passages(items):
    passages = {}
    for item in items:
        question = item.question
        pid = question_passage_id(question)
        content = question_passage_content(question)
        if pid and content:
            passages.setdefault(pid, content)
    previous = None
    for item in items:
        passage_id = question_passage_id(item.question)
        current = (getattr(item, "section_number", None), passage_id)
        yield item, passages.get(passage_id) if current != previous else None
        previous = current


def generate_variant_html(v: ExamVariant, output_html: Path, is_solution: bool = False) -> Path:
    """Build the print document directly from the saved variant and its answer mapping."""
    from backend.services.latex_pdf_exporter import get_cmu_font_css, render_exam_content_html

    master = v.master_exam
    subject = getattr(getattr(master, "subject", None), "name", None) or "Toán học"
    title = getattr(master, "title", None) or "ĐỀ THI"
    duration = getattr(master, "duration_minutes", None) or 90
    code = escape(str(v.variant_code))
    heading = "HƯỚNG DẪN GIẢI CHI TIẾT" if is_solution else "ĐỀ THI"
    parts = [f"""<!doctype html><html lang="vi"><head><meta charset="utf-8">
<title>{heading} - Mã đề {code}</title>
<style>
{get_cmu_font_css()}
@page {{ size: A4; margin: 16mm;
  @bottom-right {{ content: "Trang " counter(page) " / " counter(pages); font-size: 9pt; }}
}}
body {{ font: 11pt/1.45 'CMU Serif', 'Times New Roman', serif; color: #111; margin: 0; }}
header {{ text-align: center; border-bottom: 1px solid; padding-bottom: 9pt; }}
h1 {{ font-size: 14pt; margin: 0 0 4pt; }}
.code {{ display: inline-block; padding: 1pt 8pt; margin-top: 4pt; border: 1px solid; }}
.student {{ margin: 8pt 0; }}
h2 {{ font-size: 11pt; margin: 12pt 0 4pt; break-after: avoid; }}
.question {{ margin-bottom: 7pt; break-inside: avoid; overflow-wrap: anywhere; }}
.passage {{ margin: 6pt 0; break-after: avoid; }}
.stem, .option, .explanation, .passage {{ white-space: pre-line; }}
.options {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3pt 12pt; }}
.options, .statement, .explanation {{ margin: 3pt 0 0 12pt; }}
.exam-table, .variation-table {{ border-collapse: collapse; margin: 6pt auto; max-width: 100%; }}
.exam-table td, .variation-table td {{ border: 1px solid #777; padding: 2pt 7pt; text-align: center; }}
.exam-diagram svg {{ display: block; max-width: 100%; height: auto; margin: 6pt auto; }}
.math-svg svg {{ max-width: 100%; overflow: visible; }}
footer {{ text-align: center; margin-top: 10pt; break-inside: avoid; }}
</style></head><body>
<header><h1>{escape(title.upper())}</h1>
<div>{heading} · {escape(subject)}</div><div>Thời gian làm bài: {duration} phút</div>
<strong class="code">Mã đề: {code}</strong></header>"""]
    if not is_solution:
        parts.append('<div class="student">Họ và tên thí sinh: .................................................... '
                     'Số báo danh: ........................</div>')

    section_titles = {
        1: "I. Trắc nghiệm nhiều phương án. Mỗi câu chỉ chọn một phương án.",
        2: "II. Trắc nghiệm đúng/sai. Chọn đúng hoặc sai cho từng ý.",
        3: "III. Trắc nghiệm trả lời ngắn.",
        4: "IV. Tự luận.",
    }
    section_positions = {}
    items = sorted(v.items, key=lambda item: item.variant_order_index)
    for it, passage in items_with_passages(items):
        q = it.question
        if not q:
            continue
        section = it.section_number
        position = section_positions.get(section, 0) + 1
        section_positions[section] = position
        if position == 1:
            parts.append(f'<h2>PHẦN {section_titles.get(section, section)}</h2>')
        if passage:
            parts.append(f'<div class="passage"><strong>Ngữ liệu chung.</strong> '
                         f'{render_exam_content_html(passage)}</div>')
        stem = re.sub(r"^Câu\s*\d+\s*[.:]\s*", "", q.stem or "")
        parts.append(f'<article class="question"><div class="stem"><strong>Câu {position}.</strong> '
                     f'{render_exam_content_html(stem)}</div>')

        if q.item_format == "SINGLE_CHOICE":
            parts.append('<div class="options">')
            for label, option in published_options(it):
                parts.append(f'<div class="option"><strong>{escape(label)}.</strong> '
                             f'{render_exam_content_html(option.content or "")}</div>')
            parts.append('</div>')
        elif q.item_format == "TRUE_FALSE_GROUP":
            for sub in q.sub_statements:
                parts.append(f'<div class="statement"><strong>{escape(sub.label)})</strong> '
                             f'{render_exam_content_html(sub.content or "")}</div>')
        elif q.item_format == "SHORT_ANSWER" and not is_solution:
            parts.append('<div class="statement">Đáp số: ....................................................</div>')

        if is_solution:
            if it.answer_key:
                parts.append(f'<div class="explanation"><strong>Đáp án:</strong> '
                             f'{render_exam_content_html(it.answer_key)}</div>')
            if q.explanation:
                parts.append(f'<div class="explanation">{render_exam_content_html(q.explanation)}</div>')
            if q.item_format == "TRUE_FALSE_GROUP":
                for sub in q.sub_statements:
                    if sub.explanation:
                        parts.append(f'<div class="explanation"><strong>{escape(sub.label)})</strong> '
                                     f'{render_exam_content_html(sub.explanation)}</div>')
        parts.append('</article>')

    parts.append('<footer><strong>--- HẾT ---</strong></footer></body></html>')
    output_html.write_text("\n".join(parts), encoding="utf-8")
    return output_html


def generate_solution_html(v: ExamVariant, output_html: Path) -> Path:
    return generate_variant_html(v, output_html, is_solution=True)


def generate_answer_sheet_html(master: MasterExam, variants: List[ExamVariant], output_html: Path) -> Path:
    """Generates clean HTML for answer key matrix."""
    html = f"""<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <title>Bảng Đáp Án Tổng Hợp</title>
  <style>
    @page {{ size: A4; margin: 15mm; }}
    body {{ font-family: 'Times New Roman', serif; font-size: 11pt; color: #111; }}
    .header {{ text-align: center; font-weight: bold; font-size: 13pt; margin-bottom: 12px; }}
    table {{ width: 100%; border-collapse: collapse; text-align: center; }}
    th, td {{ border: 1px solid #444; padding: 6px; }}
    th {{ background: #f1f5f9; }}
  </style>
</head>
<body>
  <div class="header">BẢNG ĐÁP ÁN TỔNG HỢP CÁC MÃ ĐỀ THI</div>
  <table>
    <tr>
      <th>Phần</th>
      <th>Câu</th>
      {"".join([f"<th>Mã {v.variant_code}</th>" for v in variants])}
    </tr>
"""
    for row in answer_key_rows(master, variants):
        html += f"<tr><td>{row['section']}</td><td>{row['question_in_section']}</td>"
        for v in variants:
            ans = escape(row[f"variant_{v.variant_code}"])
            html += f"<td><b>{ans}</b></td>"
        html += "</tr>"

    html += "</table></body></html>"
    with open(output_html, "w", encoding="utf-8") as f:
        f.write(html)
    return output_html


def register_vietnamese_fonts():
    """Register Times New Roman or the bundled Vietnamese-capable CMU Serif."""
    try:
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        
        fallback = Path(__file__).resolve().parents[2] / "frontend" / "static" / "fonts" / "cmu-serif"
        fonts_to_register = [
            ('TimesNewRoman', r'C:\Windows\Fonts\times.ttf', "cmu-serif-500-roman.ttf"),
            ('TimesNewRoman-Bold', r'C:\Windows\Fonts\timesbd.ttf', "cmu-serif-700-roman.ttf"),
            ('TimesNewRoman-Italic', r'C:\Windows\Fonts\timesi.ttf', "cmu-serif-500-italic.ttf"),
        ]
        for name, windows_font, bundled_file in fonts_to_register:
            path = Path(windows_font)
            if not path.is_file():
                path = fallback / bundled_file
            if path.is_file() and name not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont(name, str(path)))
        if 'TimesNewRoman' in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFontFamily('TimesNewRoman', normal='TimesNewRoman',
                                          bold='TimesNewRoman-Bold', italic='TimesNewRoman-Italic')
    except Exception as e:
        logger.warning(f"Could not register system TTF fonts: {e}")


def generate_pdf_reportlab(variant: ExamVariant, output_pdf: Path) -> bool:
    """Ultra-fast pure Python PDF generator using ReportLab with Times New Roman Unicode."""
    try:
        register_vietnamese_fonts()
        from reportlab.pdfbase import pdfmetrics
        from reportlab.lib.pagesizes import A4
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle
        from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
        from reportlab.lib import colors

        doc = SimpleDocTemplate(str(output_pdf), pagesize=A4, rightMargin=36, leftMargin=36, topMargin=36, bottomMargin=36)
        
        font_main = 'TimesNewRoman' if 'TimesNewRoman' in pdfmetrics.getRegisteredFontNames() else 'Helvetica'
        font_bold = 'TimesNewRoman-Bold' if 'TimesNewRoman-Bold' in pdfmetrics.getRegisteredFontNames() else 'Helvetica-Bold'
        
        style_norm = ParagraphStyle('Norm', fontName=font_main, fontSize=11, leading=14)
        style_bold = ParagraphStyle('Bold', fontName=font_bold, fontSize=11, leading=14)
        style_center = ParagraphStyle('Center', fontName=font_bold, fontSize=12, leading=15, alignment=1)
        style_sec = ParagraphStyle('Sec', fontName=font_bold, fontSize=11, leading=15, textColor=colors.HexColor('#002244'))

        story = []
        master = variant.master_exam
        title = master.title if master else "KỲ THI TỐT NGHIỆP THPT"
        sub_name = master.subject.name if (master and master.subject) else "Toán học"

        header_data = [
            [
                Paragraph("<b>SỞ GIÁO DỤC VÀ ĐÀO TẠO</b><br/>TRƯỜNG THPT CHUYÊN", style_norm),
                Paragraph(f"<b>{title.upper()}</b><br/><b>MÔN: {sub_name.upper()} - MÃ ĐỀ: {variant.variant_code}</b>", style_center)
            ]
        ]
        t = Table(header_data, colWidths=[240, 280])
        t.setStyle(TableStyle([
            ('VALIGN', (0,0), (-1,-1), 'TOP'),
            ('ALIGN', (0,0), (-1,-1), 'CENTER'),
            ('LINEBELOW', (0,0), (-1,-1), 1.5, colors.black),
            ('BOTTOMPADDING', (0,0), (-1,-1), 8),
        ]))
        story.append(t)
        story.append(Spacer(1, 12))

        curr_sec = None
        items = sorted(variant.items, key=lambda x: x.variant_order_index)
        section_positions = {}
        for it, passage in items_with_passages(items):
            q = it.question
            if not q: continue
            
            if q.item_format == "SINGLE_CHOICE" and curr_sec != 1:
                story.append(Paragraph("<b>PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn.</b>", style_sec))
                story.append(Spacer(1, 4))
                curr_sec = 1
            elif q.item_format == "TRUE_FALSE_GROUP" and curr_sec != 2:
                story.append(Paragraph("<b>PHẦN II. Câu trắc nghiệm đúng sai.</b>", style_sec))
                story.append(Spacer(1, 4))
                curr_sec = 2
            elif q.item_format == "SHORT_ANSWER" and curr_sec != 3:
                story.append(Paragraph("<b>PHẦN III. Câu trắc nghiệm trả lời ngắn.</b>", style_sec))
                story.append(Spacer(1, 4))
                curr_sec = 3

            section = it.section_number
            section_positions[section] = section_positions.get(section, 0) + 1
            if passage:
                story.append(Paragraph(escape(passage), style_norm))
            story.append(Paragraph(f"<b>Câu {section_positions[section]}:</b> {escape(q.stem)}", style_norm))
            story.append(Spacer(1, 4))
            
            if q.item_format == "SINGLE_CHOICE":
                opts_rendered = [
                    Paragraph(f"<b>{label}.</b> {escape(option.content)}", style_norm)
                    for label, option in published_options(it)
                ]
                if opts_rendered:
                    col_w = 520 / len(opts_rendered)
                    t_opts = Table([opts_rendered], colWidths=[col_w]*len(opts_rendered))
                    story.append(t_opts)
                    story.append(Spacer(1, 6))
            elif q.item_format == "TRUE_FALSE_GROUP" and q.sub_statements:
                for sub in q.sub_statements:
                    clean_sub = sub.content.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                    story.append(Paragraph(f"&nbsp;&nbsp;&nbsp;&nbsp;<b>{sub.label})</b> {clean_sub}", style_norm))
                story.append(Spacer(1, 6))
            elif q.item_format == "SHORT_ANSWER":
                story.append(Paragraph("&nbsp;&nbsp;&nbsp;&nbsp;<i>Đáp số: ....................................................</i>", style_norm))
                story.append(Spacer(1, 6))

        doc.build(story)
        return output_pdf.exists() and output_pdf.stat().st_size > 1000
    except Exception as e:
        logger.warning(f"ReportLab generation failed: {e}")
        return False


def generate_variant_latex(variant: ExamVariant, is_solution: bool = False) -> str:
    items = sorted(variant.items, key=lambda x: x.variant_order_index)
    
    sec1 = [it for it in items if (it.question and it.question.item_format == "SINGLE_CHOICE")]
    sec2 = [it for it in items if (it.question and it.question.item_format == "TRUE_FALSE_GROUP")]
    sec3 = [it for it in items if (it.question and it.question.item_format == "SHORT_ANSWER")]
    sec4 = [it for it in items if it.question and it.question.item_format not in {
        "SINGLE_CHOICE", "TRUE_FALSE_GROUP", "SHORT_ANSWER"
    }]

    n1 = len(sec1)
    n2 = len(sec2)
    n3 = len(sec3)

    master = variant.master_exam
    title = sanitize_latex_for_xetex(getattr(master, "title", None) or "ĐỀ THI")
    subject = sanitize_latex_for_xetex(getattr(getattr(master, "subject", None), "name", None) or "Toán học")
    duration = getattr(master, "duration_minutes", None) or 90
    exam_or_sol_title = r"\textbf{ĐỀ THI}" if not is_solution else r"\textbf{HƯỚNG DẪN GIẢI CHI TIẾT}"
    latex_lines = [
        r"\begin{minipage}[t]{0.38\textwidth}",
        r"  \centering",
        r"  \textbf{SỞ GIÁO DỤC VÀ ĐÀO TẠO}\\",
        r"  \textbf{TRƯỜNG THPT CHUYÊN}\\",
        rf"  {exam_or_sol_title}",
        r"\end{minipage}",
        r"\hfill",
        r"\begin{minipage}[t]{0.58\textwidth}",
        r"  \centering",
        rf"  \textbf{{{title}}}\\",
        rf"  \textbf{{Môn: {subject}}}\\",
        rf"  \textit{{Thời gian làm bài: {duration} phút}}",
        r"\end{minipage}",
        r"\vspace{0.25cm}",
        r"\noindent Họ và tên thí sinh: \dotfill\ Số báo danh: \dotfill\ \hfill \framebox{\textbf{Mã đề: " + str(variant.variant_code) + r"}}",
        r"\vspace{0.1cm}\noindent" + chr(92) + "rule{" + chr(92) + "textwidth}{0.5pt}" + chr(92) + "vspace{0.3cm}"
    ]

    def add_question(question, passage):
        if passage:
            latex_lines.extend([r"\noindent " + sanitize_latex_for_xetex(passage), r"\par\smallskip"])
        stem = re.sub(r'^(?:Câu\s*\d+[\.:]?\s*)', '', question.stem or "")
        stem = re.sub(r'(?<=\w )#(?=\d)', r'\\#', stem)
        latex_lines.extend([r"\begin{ex}", sanitize_latex_for_xetex(stem)])

    if n1 > 0:
        latex_lines.append(rf"\noindent\textbf{{PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn.}} \textit{{Thí sinh trả lời từ câu 1 đến câu {n1}. Mỗi câu hỏi thí sinh chỉ chọn một phương án.}}")
        latex_lines.append(r"\vspace{0.3em}")
        for it, passage in items_with_passages(sec1):
            q = it.question
            if not q: continue
            add_question(q, passage)
            
            opts = dict(published_options(it))
            choice_parts = []
            for lbl in ["A", "B", "C", "D"]:
                opt_obj = opts.get(lbl)
                content = opt_obj.content if opt_obj else f"Phương án {lbl}"
                content = re.sub(r'^[A-D]\)[\.\s]*', '', content)
                content = sanitize_latex_for_xetex(content)
                is_corr = (lbl == it.answer_key) if it.answer_key else bool(opt_obj and opt_obj.is_correct)
                prefix = r"\True " if is_solution and is_corr else ""
                choice_parts.append(f"{prefix}{content}")
            
            if len(choice_parts) >= 4:
                latex_lines.append(rf"\choice{{{choice_parts[0]}}}{{{choice_parts[1]}}}{{{choice_parts[2]}}}{{{choice_parts[3]}}}")
            
            if is_solution:
                latex_lines.append(r"\begin{loigiai}")
                exp = sanitize_latex_for_xetex(q.explanation or "Hướng dẫn giải chi tiết đang cập nhật.")
                latex_lines.append(exp)
                latex_lines.append(r"\end{loigiai}")
            latex_lines.append(r"\end{ex}")
            latex_lines.append(r"\vspace{0.2em}")

    if n2 > 0:
        latex_lines.append(r"\setcounter{ex}{0}")
        latex_lines.append(rf"\noindent\textbf{{PHẦN II. Câu trắc nghiệm đúng sai.}} \textit{{Thí sinh trả lời từ câu 1 đến câu {n2}. Trong mỗi ý a), b), c), d) ở mỗi câu, thí sinh chọn đúng hoặc sai.}}")
        latex_lines.append(r"\vspace{0.3em}")
        for it, passage in items_with_passages(sec2):
            q = it.question
            if not q: continue
            add_question(q, passage)
            subs = q.sub_statements or []
            choice_tf_lines = [r"\choiceTF[1]"]
            for sub in subs:
                is_t = sub.is_true if hasattr(sub, 'is_true') else (sub.is_correct if hasattr(sub, 'is_correct') else True)
                prefix = r"\True " if is_solution and is_t else ""
                content = sub.content or ""
                content = re.sub(r'^[a-d]\)\s*', '', content)
                content = sanitize_latex_for_xetex(content)
                choice_tf_lines.append(rf"{{{prefix}{content}}}")
            while len(choice_tf_lines) < 5:
                choice_tf_lines.append(r"{}")
            latex_lines.append("\n".join(choice_tf_lines))
            
            if is_solution:
                latex_lines.append(r"\begin{loigiai}")
                latex_lines.append(r"\begin{itemchoice}")
                for sub in subs:
                    exp = sanitize_latex_for_xetex(sub.explanation or "Giải thích chi tiết.")
                    latex_lines.append(rf"\itemch {exp}")
                latex_lines.append(r"\end{itemchoice}")
                latex_lines.append(r"\end{loigiai}")
            latex_lines.append(r"\end{ex}")
            latex_lines.append(r"\vspace{0.2em}")

    if n3 > 0:
        latex_lines.append(r"\setcounter{ex}{0}")
        latex_lines.append(rf"\noindent\textbf{{PHẦN III. Câu trắc nghiệm trả lời ngắn.}} \textit{{Thí sinh trả lời từ câu 1 đến câu {n3}.}}")
        latex_lines.append(r"\vspace{0.3em}")
        for it, passage in items_with_passages(sec3):
            q = it.question
            if not q: continue
            ans_key = sanitize_latex_for_xetex(it.answer_key or q.short_answer_key or "")
            add_question(q, passage)
            latex_lines.append(rf"\shortans{{{ans_key if is_solution else ''}}}")
            
            if is_solution:
                latex_lines.append(r"\begin{loigiai}")
                exp = sanitize_latex_for_xetex(q.explanation or f"Đáp số: {ans_key}")
                latex_lines.append(exp)
                latex_lines.append(r"\end{loigiai}")
            latex_lines.append(r"\end{ex}")
            latex_lines.append(r"\vspace{0.2em}")

    if sec4:
        latex_lines.extend([r"\setcounter{ex}{0}", r"\noindent\textbf{PHẦN IV. Tự luận.}"])
        for it, passage in items_with_passages(sec4):
            add_question(it.question, passage)
            if is_solution and it.question.explanation:
                latex_lines.extend([r"\begin{loigiai}", sanitize_latex_for_xetex(it.question.explanation),
                                    r"\end{loigiai}"])
            latex_lines.append(r"\end{ex}")

    latex_lines.append(r"\vspace{1em}")
    latex_lines.append(r"\begin{center}\textbf{--- HẾT ---}\end{center}")
    return "\n".join(latex_lines)


def _prepare_variant_document(variant: ExamVariant, output_pdf: Path, is_solution: bool) -> Optional[Path]:
    """Compile with Tectonic or prepare a standalone document for browser printing."""
    mode = "loigiai" if is_solution else "dethi"
    heading = "Lời giải" if is_solution else "Đề thi"
    try:
        success, error, _ = compile_latex_to_pdf(
            generate_variant_latex(variant, is_solution), output_pdf,
            title=f"{heading} mã {variant.variant_code}", mode=mode, allow_chromium=False,
        )
        if success and _valid_pdf(output_pdf):
            return None
        logger.debug("Tectonic could not render %s: %s", heading, error)
    except Exception:
        logger.warning("Tectonic PDF generation failed", exc_info=True)
    output_pdf.unlink(missing_ok=True)
    return generate_variant_html(variant, output_pdf.with_suffix(".html"), is_solution)


def _generate_variant_document(variant: ExamVariant, output_pdf: Path, is_solution: bool) -> bool:
    output_pdf.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="quesy-print-", dir=output_pdf.parent) as work_dir:
        rendered_pdf = Path(work_dir) / "document.pdf"
        try:
            html_path = _prepare_variant_document(variant, rendered_pdf, is_solution)
            if html_path is None or convert_html_to_pdf_browser(html_path, rendered_pdf):
                rendered_pdf.replace(output_pdf)
                return True
        except Exception:
            logger.warning("Browser exam PDF generation failed", exc_info=True)
    return False


def generate_variant_pdf(variant: ExamVariant, output_pdf: Path) -> bool:
    return _generate_variant_document(variant, output_pdf, is_solution=False)


def generate_solution_pdf(variant: ExamVariant, output_pdf: Path) -> bool:
    return _generate_variant_document(variant, output_pdf, is_solution=True)


def _legacy_generate_solution_pdf_reportlab(variant: ExamVariant, output_pdf: Path) -> bool:
    """Generates solution PDF using ultra-fast ReportLab with browser fallback."""
    try:
        register_vietnamese_fonts()
        from reportlab.pdfbase import pdfmetrics
        from reportlab.lib.pagesizes import A4
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer
        from reportlab.lib.styles import ParagraphStyle
        from reportlab.lib import colors

        doc = SimpleDocTemplate(str(output_pdf), pagesize=A4, leftMargin=40, rightMargin=40, topMargin=36, bottomMargin=36)
        font_main = 'TimesNewRoman' if 'TimesNewRoman' in pdfmetrics.getRegisteredFontNames() else 'Helvetica'
        font_bold = 'TimesNewRoman-Bold' if 'TimesNewRoman-Bold' in pdfmetrics.getRegisteredFontNames() else 'Helvetica-Bold'
        font_italic = 'TimesNewRoman-Italic' if 'TimesNewRoman-Italic' in pdfmetrics.getRegisteredFontNames() else 'Helvetica-Oblique'

        style_norm = ParagraphStyle('Norm', fontName=font_main, fontSize=10.5, leading=14)
        style_bold = ParagraphStyle('Bold', fontName=font_bold, fontSize=10.5, leading=14)
        style_title = ParagraphStyle('Title', fontName=font_bold, fontSize=13, leading=16, alignment=1)
        style_sub = ParagraphStyle('Sub', fontName=font_italic, fontSize=10, leading=13, alignment=1)
        style_exp = ParagraphStyle('Exp', fontName=font_main, fontSize=10, leading=13, backColor=colors.HexColor('#f8fafc'), borderPadding=6)

        story = [
            Paragraph(f"<b>HƯỚNG DẪN GIẢI CHI TIẾT - MÃ ĐỀ THI {variant.variant_code}</b>", style_title),
            Paragraph("<i>BÀI THI: TOÁN HỌC • CHUẨN ĐỊNH DẠNG BỘ GIÁO DỤC 2025</i>", style_sub),
            Spacer(1, 12)
        ]

        for it in sorted(variant.items, key=lambda x: x.variant_order_index):
            q = it.question
            if not q: continue
            clean_stem = q.stem.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            story.append(Paragraph(f"<b>Câu {it.variant_order_index}:</b> {clean_stem}", style_bold))
            story.append(Paragraph(f"<b>Đáp án đúng:</b> <font color='#0066cc'><b>{it.answer_key or 'A'}</b></font>", style_norm))
            clean_exp = (q.explanation or "Đang cập nhật hướng dẫn giải chi tiết.").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            story.append(Paragraph(f"<b>Lời giải chi tiết:</b><br/>{clean_exp}", style_exp))
            story.append(Spacer(1, 8))

        doc.build(story)
        if output_pdf.exists() and output_pdf.stat().st_size > 1000:
            return True
    except Exception as e:
        logger.warning(f"ReportLab solution PDF failed: {e}")

    # Fallback to browser
    temp_html = output_pdf.with_suffix(".temp.html")
    try:
        generate_solution_html(variant, temp_html)
        if convert_html_to_pdf_browser(temp_html, output_pdf):
            return True
    except Exception as e:
        logger.warning(f"Browser solution PDF failed: {e}")
    finally:
        if temp_html.exists():
            try:
                temp_html.unlink()
            except Exception:
                pass
    return False


def generate_answer_sheet_pdf(master: MasterExam, variants: List[ExamVariant], output_pdf: Path) -> bool:
    """Generates answer key matrix PDF using ultra-fast ReportLab with browser fallback."""
    try:
        register_vietnamese_fonts()
        from reportlab.pdfbase import pdfmetrics
        from reportlab.lib.pagesizes import A4
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle
        from reportlab.lib.styles import ParagraphStyle
        from reportlab.lib import colors

        doc = SimpleDocTemplate(str(output_pdf), pagesize=A4, leftMargin=40, rightMargin=40, topMargin=36, bottomMargin=36)
        font_main = 'TimesNewRoman' if 'TimesNewRoman' in pdfmetrics.getRegisteredFontNames() else 'Helvetica'
        font_bold = 'TimesNewRoman-Bold' if 'TimesNewRoman-Bold' in pdfmetrics.getRegisteredFontNames() else 'Helvetica-Bold'

        style_title = ParagraphStyle('Title', fontName=font_bold, fontSize=13, leading=16, alignment=1)

        story = [
            Paragraph("<b>BẢNG ĐÁP ÁN TỔNG HỢP CÁC MÃ ĐỀ THI</b>", style_title),
            Spacer(1, 10)
        ]
        cell_style = ParagraphStyle("KeyCell", fontName=font_main, fontSize=9.5, leading=11, alignment=1)
        data = [["Phần", "Câu"] + [f"Mã {v.variant_code}" for v in variants]]
        for row in answer_key_rows(master, variants):
            data.append([row["section"], row["question_in_section"], *(
                Paragraph(escape(row[f"variant_{v.variant_code}"]), cell_style) for v in variants
            )])

        col_w = [38, 38] + [(505 - 76) / len(variants)] * len(variants)
        t_mat = Table(data, colWidths=col_w, repeatRows=1)
        t_mat.setStyle(TableStyle([
            ('GRID', (0,0), (-1,-1), 0.5, colors.HexColor('#888888')),
            ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#e2e8f0')),
            ('FONTNAME', (0,0), (-1,-1), font_main),
            ('FONTSIZE', (0,0), (-1,-1), 9.5),
            ('ALIGN', (0,0), (-1,-1), 'CENTER'),
        ]))
        story.append(t_mat)
        doc.build(story)
        if output_pdf.exists() and output_pdf.stat().st_size > 1000:
            return True
    except Exception as e:
        logger.warning(f"ReportLab answer sheet PDF failed: {e}")

    # Fallback to browser
    temp_html = output_pdf.with_suffix(".temp.html")
    try:
        generate_answer_sheet_html(master, variants, temp_html)
        if convert_html_to_pdf_browser(temp_html, output_pdf):
            return True
    except Exception as e:
        logger.warning(f"Answer sheet PDF generation failed: {e}")
    finally:
        if temp_html.exists():
            try:
                temp_html.unlink()
            except Exception:
                pass
    return False


def generate_omr_bubble_sheet_pdf(output_pdf: Path) -> bool:
    from backend.services.omr_engine import draw_sheet
    from reportlab.pdfbase import pdfmetrics

    try:
        register_vietnamese_fonts()
        fonts = pdfmetrics.getRegisteredFontNames()
        normal = "TimesNewRoman" if "TimesNewRoman" in fonts else "Helvetica"
        bold = "TimesNewRoman-Bold" if "TimesNewRoman-Bold" in fonts else "Helvetica-Bold"
        draw_sheet(str(output_pdf), normal, bold)
        return output_pdf.is_file() and output_pdf.stat().st_size > 1000
    except Exception:
        logger.exception("Could not generate the OMR answer sheet")
        return False


def export_single_variant_pdf(variant: ExamVariant, output_path: Path) -> Path:
    """Generates an official PDF directly for a single exam variant."""
    if not generate_variant_pdf(variant, output_path):
        raise RuntimeError(f"Không thể kết xuất PDF cho mã đề {variant.variant_code}.")
    return output_path


def export_exam_package_zip(
    master_exam_id: str,
    db: Session,
    include_pdf: bool = True,
    export_format: str = "pdf",
    *,
    output_dir: Optional[Path] = None,
) -> str:
    """Creates a comprehensive PDF export package containing:
    - De_{code}.pdf for all variants
    - LoiGiai_{code}.pdf for all variants
    - BangDapAn_TongHop.pdf and BangDapAn_TongHop.csv
    - Phieu_Tra_Loi_Trac_Nghiem_2025.pdf
    Returns the absolute path to the generated zip file.
    """
    master = db.query(MasterExam).filter(MasterExam.id == master_exam_id).first()
    if not master:
        raise ValueError(f"MasterExam with id '{master_exam_id}' not found.")

    variants = master.variants
    if not variants:
        raise ValueError("No exam variants found. Please shuffle the exam first.")

    destination = (output_dir or STORAGE_EXPORTS_DIR)
    destination.mkdir(parents=True, exist_ok=True)
    zip_filename = f"Goi_DeThi_{master.subject.code if master.subject else 'MON'}_{master.id[:8]}.zip"
    zip_path = destination / zip_filename

    with TemporaryDirectory(prefix="quesy-package-", dir=destination) as work_dir:
        work = Path(work_dir)
        files = []
        # Keep database reads and math rendering in this thread. Only print finished
        # HTML files in parallel, with an isolated browser profile for each file.
        with ThreadPoolExecutor(max_workers=2) as printers:
            pending = {}
            for variant in variants:
                for prefix, is_solution in (("De", False), ("LoiGiai", True)):
                    pdf = work / f"{prefix}_{variant.variant_code}.pdf"
                    html = _prepare_variant_document(variant, pdf, is_solution)
                    if html is not None:
                        pending[pdf] = printers.submit(convert_html_to_pdf_browser, html, pdf)
                    files.append(pdf)
            for pdf, job in pending.items():
                if not job.result():
                    raise RuntimeError(f"Không thể kết xuất tệp {pdf.name}.")

        csv_file = work / "BangDapAn_TongHop.csv"
        with csv_file.open("w", newline="", encoding="utf-8-sig") as file:
            writer = csv.writer(file)
            writer.writerow(["Câu", "Thể thức", "Đề gốc", *(f"Mã {v.variant_code}" for v in variants),
                             "Phần", "Câu trong phần"])
            for row in answer_key_rows(master, variants):
                writer.writerow([
                    row["master_question_index"], row["item_format"], row.get("master_answer_key"),
                    *(row[f"variant_{v.variant_code}"] for v in variants),
                    row["section"], row["question_in_section"],
                ])

        matrix_pdf = work / "BangDapAn_TongHop.pdf"
        if not generate_answer_sheet_pdf(master, variants, matrix_pdf):
            raise RuntimeError("Không thể kết xuất bảng đáp án.")
        omr_pdf = work / "Phieu_Tra_Loi_Trac_Nghiem_2025.pdf"
        if not generate_omr_bubble_sheet_pdf(omr_pdf):
            raise RuntimeError("Không thể kết xuất phiếu trả lời.")

        temporary_zip = work / zip_filename
        with zipfile.ZipFile(temporary_zip, "w", zipfile.ZIP_DEFLATED) as zipf:
            for file_path in [*files, csv_file, matrix_pdf, omr_pdf]:
                zipf.write(file_path, arcname=file_path.name)
        temporary_zip.replace(zip_path)

    return str(zip_path)


def compute_item_analytics(
    master_exam_id: str,
    student_scores: List[Dict[str, Any]],
    db: Session
) -> Dict[str, Any]:
    """Calculates psychometric metrics:
    - Item difficulty p = R / N (Proportion of students answering correctly)
    - Item discrimination D = P_H - P_L (Upper 27% correct rate minus lower 27% correct rate)
    - Flags defective questions if D < 0.20
    Updates Question records in the database.
    """
    master = db.query(MasterExam).filter(MasterExam.id == master_exam_id).first()
    if not master:
        raise ValueError(f"MasterExam with id '{master_exam_id}' not found.")

    N = len(student_scores)
    if N < 4:
        raise ValueError("At least 4 student score records are required for psychometric calculations.")

    # Sort students by total_score descending
    sorted_students = sorted(student_scores, key=lambda s: s.get("total_score", 0.0), reverse=True)
    cutoff = max(1, int(round(0.27 * N)))

    high_group = sorted_students[:cutoff]
    low_group = sorted_students[-cutoff:]
    n_group = cutoff

    items_report = []
    defective_count = 0

    # Collect all questions in master exam
    for master_item in master.items:
        q = master_item.question
        q_id = q.id
        q_key = f"q_{master_item.order_index}"

        # Total correct
        total_correct = sum(1 for s in sorted_students if s.get("answers", {}).get(q_key, False) or s.get("answers", {}).get(q_id, False))
        p_val = round(total_correct / N, 3)

        # High group correct
        high_correct = sum(1 for s in high_group if s.get("answers", {}).get(q_key, False) or s.get("answers", {}).get(q_id, False))
        p_high = high_correct / n_group

        # Low group correct
        low_correct = sum(1 for s in low_group if s.get("answers", {}).get(q_key, False) or s.get("answers", {}).get(q_id, False))
        p_low = low_correct / n_group

        d_val = round(p_high - p_low, 3)

        # Defective rule: D < 0.2
        is_defective = d_val < 0.20
        if is_defective:
            defective_count += 1

        # Update question record in database
        q.difficulty_p = p_val
        q.discrimination_d = d_val
        q.is_defective = is_defective
        db.add(q)

        items_report.append({
            "order_index": master_item.order_index,
            "question_id": q.id,
            "stem": q.stem[:80] + "..." if len(q.stem) > 80 else q.stem,
            "difficulty_p": p_val,
            "discrimination_d": d_val,
            "is_defective": is_defective,
            "status": "DEFECTIVE_FLAGGED" if is_defective else "ACCEPTABLE"
        })

    db.commit()

    return {
        "master_exam_id": master.id,
        "total_candidates": N,
        "high_group_size": cutoff,
        "low_group_size": cutoff,
        "defective_questions_count": defective_count,
        "items": items_report
    }


def generate_digitized_exam_pdf(
    questions: List[Dict[str, Any]],
    output_pdf: Path,
    title: str = "ĐỀ THI KHẢO THÍ",
    school_name: str = "SỞ GIÁO DỤC VÀ ĐÀO TẠO",
    subject_name: str = "Toán học",
    grade: str = "12",
    variant_code: str = "101",
    duration: int = 90,
    math_format: str = "latex"
) -> bool:
    """Generates an official high-fidelity print-quality PDF for digitized questions via LaTeX engine."""
    output_pdf = Path(output_pdf).resolve()
    from backend.services.latex_pdf_exporter import generate_digitized_exam_latex_pdf
    ok = generate_digitized_exam_latex_pdf(
        questions=questions,
        output_pdf=output_pdf,
        title=title,
        school_name=school_name,
        subject_name=subject_name,
        grade=grade,
        variant_code=variant_code,
        duration=duration
    )
    return bool(ok and output_pdf.exists() and output_pdf.stat().st_size > 1000)


# ===========================================================================
# Retired Word / docx stubs for backwards compatibility
# ===========================================================================

def generate_variant_docx(*args, **kwargs):
    """Retired: Word (.docx) export has been replaced by pure Vector PDF (LaTeX ex_test.sty)."""
    raise NotImplementedError("Word (.docx) export has been retired in favor of pure Vector PDF.")


def generate_solution_docx(*args, **kwargs):
    """Retired: Word (.docx) export has been replaced by pure Vector PDF (LaTeX ex_test.sty)."""
    raise NotImplementedError("Word (.docx) export has been retired in favor of pure Vector PDF.")


def generate_answer_sheet_docx(*args, **kwargs):
    """Retired: Word (.docx) export has been replaced by pure Vector PDF (LaTeX ex_test.sty)."""
    raise NotImplementedError("Word (.docx) export has been retired in favor of pure Vector PDF.")


def generate_digitized_exam_docx(*args, **kwargs):
    """Retired: Word (.docx) export has been replaced by pure Vector PDF (LaTeX ex_test.sty)."""
    raise NotImplementedError("Word (.docx) export has been retired in favor of pure Vector PDF.")


def convert_docx_to_pdf(*args, **kwargs) -> bool:
    """Retired: Word COM conversion has been replaced by native LaTeX and ReportLab engines."""
    return False
