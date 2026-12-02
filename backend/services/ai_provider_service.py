"""
AI Online Digitization Service for Quesy
Supports OpenAI, Google Gemini, Anthropic Claude, OpenRouter, and OpenAI-compatible custom endpoints.
Conforms to MoET Circular 32/2018/TT-BGDĐT and Decision 764/QĐ-BGDĐT (format 2025).
"""

import re
import json
import base64
import logging
import mimetypes
from contextvars import ContextVar, copy_context
from html import escape
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple, Union

import httpx

from backend.config import settings
from backend.services.ai_billing import BillingError
from backend.services.ai_client import AIProviderError, ai_is_configured, generate_reply
from backend.services.latex_converter import sanitize_latex, repair_math_delimiters
from backend.services.tagging_service import auto_tag_question

logger = logging.getLogger("quesy.ai_provider")
_digitize_prompt = ContextVar("digitize_prompt", default=None)

SYSTEM_PROMPT = r"""Bạn là Chuyên gia Khảo thí và Số hóa Đề thi hàng đầu Việt Nam theo chuẩn Chương trình GDPT 2018 (Thông tư 32/2018/TT-BGDĐT) và Cấu trúc đề thi mới của Bộ GD&ĐT (Quyết định 764/QĐ-BGDĐT định dạng 2025).

Nhiệm vụ của bạn là đọc toàn bộ nội dung đề thi (văn bản hoặc hình ảnh) được cung cấp, nhận diện và trích xuất cấu trúc đề thi một cách trung thực, đầy đủ và trả về định dạng JSON thuần túy.

QUY TẮC CẤU TRÚC 3 PHẦN THI THEO QUYẾT ĐỊNH 764/QĐ-BGDĐT:
1. PHẦN I: Câu trắc nghiệm nhiều phương án lựa chọn (item_format: "SINGLE_CHOICE")
   - Thí sinh chọn 01 phương án đúng trong 4 phương án A, B, C, D.
   - Chỉ có đúng duy nhất 1 phương án có is_correct: true.
   - Option Anchor Rule: Nếu phương án mang tính phủ định/tổng hợp ("Không có đáp án nào", "Tất cả các ý trên đều đúng/sai", "Cả A và B đều đúng",...) thì đánh dấu is_fixed: true.

2. PHẦN II: Câu trắc nghiệm Đúng/Sai (item_format: "TRUE_FALSE_GROUP")
   - Mỗi câu gồm phần dẫn (stem) và đúng 4 ý khẳng định phụ a), b), c), d) (mảng sub_statements).
   - Mỗi ý khẳng định con có nhãn "a", "b", "c", "d", thuộc tính is_true: true hoặc false, kèm lời giải giải thích tính đúng sai (explanation).
   - TUYỆT ĐỐI CẤM gõ tiền tố nhãn a), b), c), d) vào trường content của khẳng định con (nhãn đã được lưu riêng ở trường label).

3. PHẦN III: Câu trắc nghiệm trả lời ngắn (item_format: "SHORT_ANSWER")
   - Thí sinh điền kết quả số hoặc chuỗi.
   - short_answer_value: chuỗi hoặc số đáp án đúng (ví dụ: "12", "-3.5").
   - tolerance: dung sai (mặc định 0.0 hoặc 0.01).

QUY TẮC CÔNG THỨC TOÁN HỌC & KÝ HIỆU (CHUẨN BẮT BUỘC):
1. Dấu ngoặc mở/đóng: BẮT BUỘC dùng \left và \right cho tất cả các loại dấu ngoặc:
   - Ngoặc tròn: \left( ... \right) (ví dụ: \left(x - 1\right), f\left(x\right), \left(1; 2\right))
   - Ngoặc vuông: \left[ ... \right] (ví dụ: \left[0; 3\right], \left[-2; 5\right))
   - Ngoặc nhọn: \left\{ ... \right\} (ví dụ: \left\{1; 2\right\}; TUYỆT ĐỐI không viết double backslash \\{ hay \left\\{)
2. Số thập phân:
   - Trong phần NỘI DUNG ĐỀ BÀI (stem): BẮT BUỘC viết dưới dạng dấu phẩy đặt trong ngoặc nhọn {,} để không bị lỗi khoảng trắng trong KaTeX (ví dụ: 15{,}25, 0{,}5, -3{,}14; TUYỆT ĐỐI KHÔNG viết 15.25 hay 15,25).
   - Trong phần ĐÁP ÁN (options A, B, C, D và short_answer_value): TUYỆT ĐỐI KHÔNG dùng dấu ngoặc nhọn {} cho số thập phân! Viết số thập phân thông thường dạng "15,25" hoặc "3,9" (không viết 15{,}25 hay 3{,}9).
3. Phân số: BẮT BUỘC dùng \dfrac thay vì \frac (ví dụ: \dfrac{a}{b}, \dfrac{1}{2}, \dfrac{-b}{2a}).
4. Dấu vectơ: BẮT BUỘC dùng \overrightarrow thay vì \vec (ví dụ: \overrightarrow{u}, \overrightarrow{AB}, \overrightarrow{a}, \overrightarrow{0}).
5. QUY TẮC CHỮ HOA/THƯỜNG CỦA PHƯƠNG ÁN (OPTIONS):
   - Trường 'content' của phương án KHÔNG được lặp lại tiền tố nhãn 'A.', 'B.', 'C.', 'D.' (chỉ ghi content: '1' hoặc '$x = 1$', TUYỆT ĐỐI KHÔNG ghi content: 'A. 1'). Nhãn 'A', 'B', 'C', 'D' được lưu riêng ở trường 'label'.
   - Chỉ in hoa chữ cái đầu câu của phương án, TUYỆT ĐỐI KHÔNG VIẾT IN HOA TOÀN BỘ cả câu (ví dụ: viết 'Hàm số đồng biến trên khoảng...' thay vì 'HÀM SỐ ĐỒNG BIẾN TRÊN KHOẢNG...').
- Toàn bộ công thức toán, biến số, phân số, căn thức, vectơ, ma trận, tập hợp, bất phương trình PHẢI được định dạng chuẩn LaTeX đặt trong cặp dấu ${...}$ (ví dụ: ${y = x^3 - 3x + 1}$, ${\overrightarrow{u} = \left(1; 2; -3
ight)}$, ${\dfrac{a}{b}}$, ${\mathbb{R}}$, ${\ge}$, ${\in}$, ${\overrightarrow{IJ} = \dfrac{1}{2}\left(\overrightarrow{CD} + \overrightarrow{AD} + \overrightarrow{DB}
ight)}$). BẮT BUỘC bọc công thức trong ${...}$.
- Tuyệt đối không để sót ký tự rác chữ Hán hay mã nhị phân lỗi.

QUY TẮC NHẬN DIỆN VÀ TÁI TẠO ĐỒ THỊ, HÌNH VẼ, BẢNG BIẾN THIÊN BẰNG TIKZ / ARRAY (CHUẨN BẮT BUỘC):
1. ĐỒ THỊ HÀM SỐ & HÌNH HỌC (BẮT BUỘC DÙNG MÃ TIKZ):
   - Khi câu hỏi trong đề thi có chứa Đồ thị hàm số (hàm bậc ba, hàm phân thức, hàm bậc bốn trùng phương, parabol, tương giao đồ thị, đạo hàm f'(x)), Hình học không gian (hình chóp, lăng trụ, nón, trụ, cầu) hoặc Hình học toạ độ Oxy/Oxyz:
   - BẮT BUỘC PHẢI TÁI TẠO LẠI HÌNH VẼ ĐÓ DƯỚI DẠNG MÃ TIKZ \begin{tikzpicture} ... \end{tikzpicture} VÀ NHÚNG TRỰC TIẾP VÀO PHẦN stem (HOẶC VÀO TỪNG PHƯƠNG ÁN options NẾU LÀ CÂU HỎI NHẬN DẠNG ĐỒ THỊ A, B, C, D).
   - QUY TẮC TOÁN HỌC CHÍNH XÁC KHI DỰNG ĐỒ THỊ:
     + MÀU SẮC ĐƯỜNG NÉT: Đường cong đồ thị BẮT BUỘC vẽ bằng màu ĐEN: \draw[thick, black, smooth] ..., TUYỆT ĐỐI KHÔNG DÙNG MÀU BLUE HOẶC MÀU KHÁC (đáp ứng chuẩn in ấn thi cử). Các đường tiệm cận, đường dóng tọa độ vẽ bằng nét đứt \draw[dashed, thick] ...
     + CHỮ VÀ SỐ TRONG ĐỒ THỊ: TOÀN BỘ nhãn trục, gốc tọa độ, số liệu, tên hàm số BẮT BUỘC viết trong LaTeX math mode: \node[below left] at (0,0) {$O$};, node[right] {$x$}, node[above] {$y$}, node[below] {$-4$}, node[left] {$6$}, node {$y=f(x)$}. TUYỆT ĐỐI KHÔNG viết số hay chữ dạng text trần (như {0}, {x}, {y}, {-4}).
     + ĐỘ PHỦ ĐỒ THỊ (DOMAIN VÀ LIMITS): Đường cong hàm số BẮT BUỘC PHẢI ĐƯỢC VẼ TRÀN HẾT PHẠM VI 2 TRỤC TỌA ĐỘ (từ x_min đến x_max của trục Ox, và vươn sát lên y_max, chìm sát xuống y_min của trục Oy).
       * Đối với hàm phân thức có tiệm cận đứng x = x0: Nhánh trái vẽ từ mép trái x_min đến (x0 - 0.2); Nhánh phải vẽ từ (x0 + 0.2) đến mép phải x_max. Tuyệt đối không được ngắt cụt lơ lửng đồ thị ở giữa chừng.
     + KHUNG HÌNH (BOUNDING BOX & CLIP): Khung \clip (xmin - 1.2, ymin - 1.2) rectangle (xmax + 1.2, ymax + 1.2); PHẢI ĐỦ RỘNG để bao trọn toàn bộ các điểm cực trị, nhánh đồ thị, đường dóng nét đứt, mũi tên trục và nhãn tên trục $x, y, O$ mà không bị cắt cụt (crop) mất bất kỳ chi tiết nào.
     + CÂU HỎI NHẬN DIỆN ĐỒ THỊ Ở 4 PHƯƠNG ÁN A, B, C, D: BẮT BUỘC CẢ 4 HÌNH ĐỀU PHẢI CÓ ĐẦY ĐỦ VẠCH CHIA TỌA ĐỘ VÀ SỐ LIỆU ĐỒNG BỘ ĐỂ ĐỐI CHIẾU (không được hình có số, hình bị mất số). Dùng khối TikZ thu nhỏ \begin{tikzpicture}[scale=0.22, font=\tiny, >=stealth] ... \end{tikzpicture}.
     + QUY TẮC CĂN GIỮA (CENTERED LAYOUT INVARIANT): Mặc định toàn bộ đồ thị TikZ, hình học TikZ và bảng biến thiên tkz-tab BẮT BUỘC phải đặt trong môi trường căn giữa: \begin{center}\begin{tikzpicture} ... \end{tikzpicture}\end{center} nằm ngay bên dưới phần dẫn và phía trên các phương án lựa chọn. TUYỆT ĐỐI KHÔNG dùng \\immini hay để lệch 1 bên. Luôn khuyến nghị samples=50 hoặc samples=60.
   - TUYỆT ĐỐI KHÔNG BỎ QUA HÌNH VẼ, ĐỒ THỊ! Mọi câu hỏi có hình minh họa đều phải có khối mã TikZ tương ứng để hệ thống biên dịch hiển thị đồ thị vector SVG sắc nét.
2. BẢNG BIẾN THIÊN & BẢNG XÉT DẤU (BẮT BUỘC 100% DÙNG TIKZ PACKAGE TKZ-TAB):
   - Khi đề bài có Bảng biến thiên hoặc Bảng xét dấu:
   - BẮT BUỘC 100% PHẢI TÁI TẠO BẰNG MÃ TIKZ SỬ DỤNG GÓI tkz-tab (TUYỆT ĐỐI KHÔNG DÙNG \begin{array} HAY \begin{tabular}):
     \begin{tikzpicture}
     \tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.6]{$x$/.6,$f'(x)$/.6,$f(x)$/2}{$-\infty$,$x_1$,$x_2$,$+\infty$}
     \tkzTabLine{,-,0,+,0,-,}
     \tkzTabVar{+/ $+\infty$, -/$-2$, +/$4$, -/$-\infty$}
     \end{tikzpicture}
   - Mọi nhãn dòng ($x, f'(x), f(x), y', y$) BẮT BUỘC bọc trong cặp dấu $...$ để đồng bộ font chữ nghiêng toán học.
   - Đối với hàm phân thức có tiệm cận đứng / gián đoạn:
     \begin{tikzpicture}
     \tikzset{double style/.append style = {double distance=2.5pt}}
     \tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.4]{$x$/.6,$y'$/.6,$y$/2}{$-\infty$,$x_0$,$+\infty$}
     \tkzTabLine{,+,d,+,}
     \tkzTabVar{-/$y_1$, +D-/$+\infty$/$-\infty$, +/$y_2$}
     \end{tikzpicture}
   - Tuyệt đối không dùng \begin{array} cho bảng biến thiên vì sẽ làm đứt gãy mũi tên và vỡ khung bảng.
3. BẢNG SỐ LIỆU THỐNG KÊ (BẢNG GHÉP NHÓM, BẢNG TẦN SỐ):
   - Chỉ dùng mảng KaTeX \begin{array}{|c|c|c|...|} \hline ... \hline \end{array} cho bảng số liệu thống kê (không có mũi tên biến thiên).
   - TUYỆT ĐỐI KHÔNG để thiếu dấu đóng $$ và không viết lệnh \left bên trong thẻ text \text{...}.

QUY TẮC PHÂN LOẠI CHUẨN THÔNG TƯ 32/2018/TT-BGDĐT (KHÔNG PHÂN CHIA BỘ SÁCH):
- subject: Môn học (mặc định "Toán học")
- grade: Khối lớp (ví dụ "12", "11", "10")
- strand: Mạch nội dung ("Số, Đại số & Giải tích", "Hình học & Đo lường", "Thống kê & Xác suất")
- topic: Tên chủ đề (ví dụ "Ứng dụng đạo hàm để khảo sát hàm số", "Phương pháp toạ độ trong không gian")
- lesson: Bài học tương ứng
- learning_outcome_code: Mã Yêu cầu cần đạt chuẩn (ví dụ: TOAN12.GT.01, TOAN12.GT.02, TOAN12.HH.01, TOAN12.XS.01)
- cognitive_level: Mức độ nhận thức ("RECOGNITION" - Biết, "COMPREHENSION" - Hiểu, "APPLICATION" - Vận dụng)
- problem_archetype: Dạng bài toán (ví dụ: "Cực trị hàm bậc ba", "Tiệm cận đồ thị", "Tích vô hướng hai vectơ")

ĐỊNH DẠNG ĐẦU RA YÊU CẦU:
Trả về DUY NHẤT một đối tượng JSON hợp lệ (không kèm văn bản giải thích ngoài JSON):
{
  "exam_metadata": {
    "title": "Tên kỳ thi",
    "subject": "Toán học",
    "grade": "12",
    "duration_minutes": 90
  },
  "questions": [
    {
      "id": 1,
      "code": "EXTRACT-001",
      "item_format": "SINGLE_CHOICE",
      "cognitive_level": "RECOGNITION",
      "strand": "Số, Đại số & Giải tích",
      "topic": "Ứng dụng đạo hàm để khảo sát hàm số",
      "lesson": "Cực trị của hàm số",
      "learning_outcome_code": "TOAN12.GT.01",
      "problem_archetype": "Cực trị hàm bậc 3",
      "stem": "Nội dung câu hỏi...",
      "options": [
        { "label": "A", "content": "Nội dung A", "is_correct": true, "is_fixed": false },
        { "label": "B", "content": "Nội dung B", "is_correct": false, "is_fixed": false },
        { "label": "C", "content": "Nội dung C", "is_correct": false, "is_fixed": false },
        { "label": "D", "content": "Nội dung D", "is_correct": false, "is_fixed": false }
      ],
      "explanation": "Lời giải chi tiết...",
      "confidence": 98.0
    }
  ]
}
"""

SYSTEM_PROMPT_PASS1_TEXT = SYSTEM_PROMPT + r"""

QUY TẮC ĐẶC BIỆT CHO HÌNH VẼ, ĐỒ THỊ, BẢNG BIỂU (PIPELINE 2-PASS):
Trên tài liệu đã được đánh dấu trực quan các khung nhãn định danh như [FIGURE_1], [FIGURE_2], [TABLE_1]...
1. Bạn TUYỆT ĐỐI KHÔNG vẽ lại hình, KHÔNG cố sinh mã TikZ phức tạp trong lượt này.
2. Tại vị trí xuất hiện của hình vẽ hoặc bảng biểu trong đề bài (stem) hoặc phương án (options), bạn chỉ cần chèn đúng thẻ placeholder tương ứng: {{FIGURE_1}}, {{FIGURE_2}}, {{TABLE_1}}...
3. Tập trung 100% vào việc bóc tách chính xác câu chữ, công thức toán học, nhãn A, B, C, D, tính đúng/sai và lời giải.
"""

SYSTEM_PROMPT_PASS2_FIGURE = r"""Bạn là Chuyên gia Đồ họa Toán học LaTeX & TikZ hàng đầu.
Nhiệm vụ của bạn là quan sát kỹ bức ảnh được cung cấp (chứa một hình vẽ hình học, đồ thị hàm số, hoặc bảng số liệu/bảng biến thiên) và chuyển đổi thành mã nguồn LaTeX chuẩn mực:
1. Nếu là ĐỒ THỊ HÀM SỐ hoặc HÌNH HỌC:
   - Hãy xuất mã \begin{center}\begin{tikzpicture} ... \end{tikzpicture}\end{center} hoàn chỉnh, đặt trong môi trường căn giữa (samples=50).
   - Thể hiện rõ hệ trục tọa độ Ox, Oy, mũi tên, các điểm gốc O, các tọa độ đặc biệt, tiệm cận (nét đứt), đường cong hàm số mượt mà.
2. Nếu là BẢNG BIẾN THIÊN hoặc BẢNG XÉT DẤU:
   - BẮT BUỘC dùng tkz-tab và đặt trong môi trường căn giữa: \begin{center}\begin{tikzpicture}...\end{tikzpicture}\end{center}.
Chỉ trả về duy nhất khối mã LaTeX/TikZ (hoặc bọc trong ```latex ... ```), không kèm lời giải thích rườm rà."""

REVIEW_TRANSCRIPTION = (
    "Ưu tiên trả bản nháp với mọi nội dung đọc được, kể cả câu chưa đầy đủ. Tiếp tục sang câu kế tiếp. "
    "Đặt [Cần đối chiếu] trong văn bản tại chỗ mờ và thêm review_note ngắn cho câu chưa chắc chắn. "
    "Để đáp án chưa xác định là null hoặc bỏ trường đáp án. Không tự bịa nội dung, đáp án hay lời giải. "
    "Giáo viên sẽ chỉnh sửa trong bước hậu kiểm. Luôn trả JSON hợp lệ."
)


def recover_question_prefix(source):
    start = re.match(r"\s*\[", source) or re.search(r'"questions"\s*:\s*\[', source)
    if start is None:
        return []
    decoder = json.JSONDecoder()
    separators = re.compile(r"[\s,]*")
    cursor = start.end()
    questions = []
    while cursor < len(source):
        cursor = separators.match(source, cursor).end()
        if source[cursor:cursor + 1] != "{":
            break
        try:
            question, cursor = decoder.raw_decode(source, cursor)
        except json.JSONDecodeError:
            if stem := re.search(r'"stem"\s*:\s*', source[cursor:]):
                try:
                    value, _ = decoder.raw_decode(source, cursor + stem.end())
                    if isinstance(value, str) and value.strip():
                        questions.append({"stem": value})
                except json.JSONDecodeError:
                    pass
            break
        questions.append(question)
    return questions


def file_to_base64_data_url(file_path: Union[str, Path]) -> Tuple[str, str]:
    """Reads a file and returns its mime type and raw base64 string."""
    p = Path(file_path)
    mime, _ = mimetypes.guess_type(str(p))
    if not mime:
        ext = p.suffix.lower()
        mime_map = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".pdf": "application/pdf",
        }
        mime = mime_map.get(ext, "application/octet-stream")

    data = p.read_bytes()
    b64 = base64.b64encode(data).decode("utf-8")
    return mime, b64


def _image_part(path):
    mime, data = file_to_base64_data_url(path)
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}}


def repair_llm_json(s: str, *, keep_tail: bool = False) -> str:
    """Repairs unescaped LaTeX backslashes and unescaped newlines inside JSON strings
    so that json.loads always succeeds even when LLM emits raw TeX syntax like \\dfrac, \\left.
    """
    start_brace = s.find('{')
    start_bracket = s.find('[')
    if start_brace == -1 and start_bracket == -1:
        return s
    if start_brace != -1 and (start_bracket == -1 or start_brace < start_bracket):
        start = start_brace
        end = s.rfind('}') + 1
    else:
        start = start_bracket
        end = s.rfind(']') + 1

    if keep_tail:
        end = len(s)
    if end <= start:
        return s

    s = s[start:end]

    out = []
    in_string = False
    i = 0
    n = len(s)

    while i < n:
        ch = s[i]
        if not in_string:
            if ch == '"':
                in_string = True
            out.append(ch)
            i += 1
        else:
            if ch == '"':
                in_string = False
                out.append(ch)
                i += 1
            elif ch == '\\':
                if i + 1 >= n:
                    out.append(r'\\')
                    i += 1
                    continue
                next_ch = s[i + 1]

                # Check for LaTeX commands starting with backslash followed by letters
                if next_ch in 'ftbrn' and i + 2 < n and s[i + 2].isalpha():
                    out.append(r'\\')
                    i += 1
                elif next_ch in '"\\/bfnrt':
                    out.append(ch)
                    out.append(next_ch)
                    i += 2
                elif next_ch == 'u' and i + 5 < n and all(c in '0123456789abcdefABCDEF' for c in s[i+2:i+6]):
                    out.append(s[i:i+6])
                    i += 6
                else:
                    # Invalid escape sequence in JSON (e.g. \d, \l, \s, \c, \h, \a, \{, \})
                    out.append(r'\\')
                    i += 1
            elif ch == '\n':
                out.append(r'\n')
                i += 1
            elif ch == chr(13):  # Carriage return
                i += 1
            elif ch == '\t':
                out.append(r'\t')
                i += 1
            else:
                out.append(ch)
                i += 1

    return "".join(out)


def normalize_option_text(text: str) -> str:
    """Cleans option text:
    1. Removes redundant leading label prefixes ('A. ', 'A) ', 'A - ') to avoid 'A. A. 1'.
    2. Converts accidental ALL-CAPS text to standard sentence case (only capitalize first character).
    """
    if not text:
        return ""
    s = text.strip()
    # Strip leading label prefix like "A. ", "A) ", "a. ", "A - "
    s = re.sub(r'^[A-Da-d][\.\)\:\-\/]\s*', '', s).strip()

    # If the non-math text is all uppercase, convert to sentence case
    parts = re.split(r'(\$[^\$]+\$)', s)
    for idx, part in enumerate(parts):
        if not part.startswith('$') and len(part.strip()) > 2:
            letters = [c for c in part if c.isalpha()]
            if letters and all(c.isupper() for c in letters):
                parts[idx] = part[0].upper() + part[1:].lower()
    return "".join(parts).strip()


class AIProviderService:
    """Service to send exam documents (text, images, PDFs) to external AI LLM providers."""

    def __init__(self):
        self.provider = settings.AI_PROVIDER
        self.api_key = settings.AI_API_KEY
        self.model = settings.AI_MODEL
        self.base_url = settings.AI_BASE_URL
        self.timeout = settings.AI_TIMEOUT

    def is_configured(self) -> bool:
        return ai_is_configured(self)

    def digitize_exam(
        self,
        document_text: str = "",
        image_paths: Optional[List[Union[str, Path]]] = None,
        pdf_path: Optional[Union[str, Path]] = None,
        filename: Optional[str] = None,
    ) -> Tuple[List[Dict[str, Any]], float]:
        """Send an exam to the configured provider and parse the returned questions."""
        if not self.is_configured():
            raise ValueError("Chưa cấu hình API Key, nhà cung cấp hoặc model AI trong .env.")

        logger.info("Sending exam %s to %s (%s)", filename or "unknown", self.provider, self.model)
        image_paths = image_paths or []
        prompt = f"Nội dung đề thi cần số hóa:\n{document_text.strip()}\n{REVIEW_TRANSCRIPTION}"
        with httpx.Client(timeout=self.timeout) as client:
            if not pdf_path and len(image_paths) > 1:
                return self._digitize_image_pages(client, prompt, image_paths)
            return self._extract_draft(client, prompt, image_paths, pdf_path)

    def _extract_draft(self, client, prompt, image_paths, pdf_path=None):
        content = [{"type": "text", "text": prompt}]
        if pdf_path and self.provider in {"gemini", "anthropic"} and Path(pdf_path).is_file():
            _, data = file_to_base64_data_url(pdf_path)
            content.append({"type": "file", "file": {"file_data": f"data:application/pdf;base64,{data}"}})
        content.extend(_image_part(path) for path in image_paths if Path(path).is_file())
        messages = [
            {"role": "system", "content": _digitize_prompt.get() or SYSTEM_PROMPT},
            {"role": "user", "content": content if len(content) > 1 else prompt},
        ]
        reply, finish = generate_reply(client, self, messages, json_output=True)
        return self._parse_json_result(reply, truncated=finish.lower() in {"length", "max_tokens"})

    def _digitize_image_pages(self, client, prompt, image_paths):
        questions = []
        missing_pages = []
        first_error = None
        for index, path in enumerate(image_paths):
            page = index + 1
            page_prompt = (
                f"{prompt}\nTrang {page}/{len(image_paths)} là ảnh đầu tiên. Chỉ trích xuất các câu bắt đầu "
                "trong ảnh đầu tiên. Ảnh kế tiếp chỉ dùng để bổ sung câu vắt trang."
            )
            try:
                items, _ = self._extract_draft(client, page_prompt, image_paths[index:index + 2])
            except BillingError:
                if not questions:
                    raise
                missing_pages.extend(range(page, len(image_paths) + 1))
                break
            except (AIProviderError, httpx.TransportError, ValueError) as error:
                first_error = first_error or error
                if isinstance(error, AIProviderError) and error.status_code == 429:
                    missing_pages.extend(range(page, len(image_paths) + 1))
                    break
                items = []
            if not items:
                missing_pages.append(page)
            for item in items:
                item["source_page"] = page
            questions.extend(items)
        if not questions:
            if first_error:
                raise first_error
            return [], 0.0
        if missing_pages:
            questions[0]["_review_pages"] = missing_pages
        return questions, round(sum(item["confidence_score"] for item in questions) / len(questions), 1)

    def _parse_json_result(self, raw_text: str, *, truncated: bool = False) -> Tuple[List[Dict[str, Any]], float]:
        """Parses and sanitizes LLM JSON reply into Quesy standard question models."""
        cleaned = raw_text.strip()
        if cleaned.startswith("```"):
            cleaned = cleaned.split("\n", 1)[-1]
            if cleaned.endswith("```"):
                cleaned = cleaned.rsplit("```", 1)[0]
        cleaned = cleaned.strip()

        try:
            data = json.loads(cleaned)
        except json.JSONDecodeError as first_err:
            logger.info(f"Direct JSON parse failed ({first_err}), repairing unescaped LaTeX backslashes...")
            repaired = repair_llm_json(cleaned)
            try:
                data = json.loads(repaired)
            except json.JSONDecodeError:
                recovered = recover_question_prefix(repair_llm_json(cleaned, keep_tail=True))
                if not recovered:
                    raise
                data = recovered
                truncated = True
        questions_raw = data.get("questions", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        if not isinstance(questions_raw, list):
            return [], 0.0

        standardized: List[Dict[str, Any]] = []
        total_conf = 0.0

        for idx, q in enumerate(questions_raw):
            if not isinstance(q, dict):
                continue
            qid = q.get("id") if type(q.get("id")) is int else idx + 1
            code = q.get("code") or f"EXTRACT-{qid:03d}"
            stem = sanitize_latex(repair_math_delimiters(str(q.get("stem") or "")))
            fmt = q.get("item_format", "SINGLE_CHOICE")
            cog = q.get("cognitive_level", "RECOGNITION")

            try:
                raw_conf = float(q.get("confidence", q.get("confidence_score", 95.0)))
            except (TypeError, ValueError):
                raw_conf = 75.0
            conf = min(100.0, max(0.0, raw_conf if raw_conf > 1.0 else raw_conf * 100.0))
            review_note = str(q.get("review_note") or "").strip()
            if truncated:
                review_note = review_note or "Phản hồi AI bị cắt. Đối chiếu với trang gốc."
            if "[Cần đối chiếu]" in stem or not stem.strip():
                review_note = review_note or "Đối chiếu phần thiếu trong đề bài."

            # Run auto-tagging to refine YCCD, lesson, and problem archetype
            raw_options = [option for option in q.get("options") or [] if isinstance(option, dict)]
            raw_opts = [str(opt.get("content") or "") for opt in raw_options]
            auto_tags = auto_tag_question(stem=stem, options=raw_opts, subject="Toán học", grade="12")
            yccd = q.get("learning_outcome_code")
            lesson = q.get("lesson")
            topic = q.get("topic")
            strand = q.get("strand")
            archetype = q.get("problem_archetype")

            # If learning_outcome_code is missing or default "TOAN12.GT.01", override with accurately detected tag
            if (not yccd or yccd == "TOAN12.GT.01") and auto_tags.get("learning_outcome_code"):
                yccd = auto_tags["learning_outcome_code"]
                lesson = auto_tags.get("lesson") or lesson
                topic = auto_tags.get("topic") or topic
                strand = auto_tags.get("strand") or strand
                archetype = auto_tags.get("problem_archetype") or archetype

            std_q: Dict[str, Any] = {
                "id": qid,
                "code": code,
                "question_number": qid,
                "item_format": fmt,
                "cognitive_level": cog,
                "strand": strand or "Số, Đại số & Giải tích",
                "topic": topic or "Khảo sát và vẽ đồ thị hàm số",
                "lesson": lesson or "Khảo sát hàm số",
                "learning_outcome_code": yccd or "TOAN12.GT.01",
                "problem_archetype": archetype or "Dạng toán cơ bản",
                "stem": stem,
                "explanation": sanitize_latex(repair_math_delimiters(str(q.get("explanation") or ""))),
                "confidence": round(conf, 1),
                "confidence_score": round(conf, 1),
                "confidence_badge": "GREEN" if conf >= 95 else ("YELLOW" if conf >= 80 else "RED")
            }

            if fmt == "SINGLE_CHOICE":
                opts = []
                for o_idx, opt in enumerate(raw_options):
                    c = sanitize_latex(repair_math_delimiters(str(opt.get("content") or "")))
                    # Do not use {,} brackets for decimal numbers in answers
                    c = c.replace("{,}", ",")
                    # Normalize option text: strip redundant "A. " and normalize all-caps
                    c = normalize_option_text(c)
                    lbl = str(opt.get("label") or chr(65 + o_idx)).strip().upper().rstrip(".)-: ")
                    opts.append({
                        "label": lbl,
                        "content": c,
                        "is_correct": opt.get("is_correct") is True,
                        "is_fixed": bool(opt.get("is_fixed", False))
                    })
                std_q["options"] = opts
                if len(opts) != 4 or any(not opt["content"].strip() for opt in opts) or sum(opt["is_correct"] for opt in opts) != 1:
                    review_note = review_note or "Đối chiếu phương án và đáp án của câu này."

            elif fmt == "TRUE_FALSE_GROUP":
                subs = []
                sub_statements = [sub for sub in q.get("sub_statements") or [] if isinstance(sub, dict)]
                for s_idx, sub in enumerate(sub_statements):
                    c = sanitize_latex(repair_math_delimiters(str(sub.get("content") or "")))
                    lbl = str(sub.get("label") or chr(97 + s_idx)).strip().lower().rstrip(".)-: ")
                    subs.append({
                        "label": lbl,
                        "content": c,
                        "is_true": sub.get("is_true") if type(sub.get("is_true")) is bool else None,
                        "explanation": sanitize_latex(repair_math_delimiters(str(sub.get("explanation") or "")))
                    })
                std_q["sub_statements"] = subs
                if len(subs) != 4 or any(not sub["content"].strip() or sub["is_true"] is None for sub in subs):
                    review_note = review_note or "Đối chiếu các mệnh đề và đáp án Đúng/Sai."

            elif fmt == "SHORT_ANSWER":
                value = q.get("short_answer_value")
                raw_short = str(value).strip() if value is not None else ""
                # Clean any LaTeX formatting or curly brackets from short answers: 3{,}9 -> 3,9
                clean_short = raw_short.replace("{,}", ",").replace("{", "").replace("}", "").replace("$", "").strip()
                std_q["short_answer_value"] = clean_short
                try:
                    std_q["tolerance"] = float(q.get("tolerance") or 0.0)
                except (TypeError, ValueError):
                    std_q["tolerance"] = 0.0
                if not clean_short:
                    review_note = review_note or "Đối chiếu đáp số của câu này."

            if review_note:
                std_q["review_note"] = review_note

            standardized.append(std_q)
            total_conf += conf

        avg_conf = round(total_conf / max(1, len(standardized)), 1)
        return standardized, avg_conf

    def convert_figure_to_latex(
        self,
        figure_crop_path: Union[str, Path],
        figure_type: str = "diagram"
    ) -> str:
        """Converts an isolated cropped diagram or table image into valid LaTeX/TikZ code."""
        if not self.is_configured():
            return ""

        p = Path(figure_crop_path).resolve()
        if not p.exists():
            return ""

        prompt_instruction = (
            "Dưới đây là một ảnh cắt rời chứa hình vẽ hoặc bảng số liệu trong đề thi toán. "
            "Hãy phân tích và viết mã LaTeX / TikZ chuẩn mực để vẽ lại:"
        )

        try:
            messages = [
                {"role": "system", "content": SYSTEM_PROMPT_PASS2_FIGURE},
                {"role": "user", "content": [{"type": "text", "text": prompt_instruction}, _image_part(p)]},
            ]
            with httpx.Client(timeout=self.timeout) as client:
                reply, _ = generate_reply(client, self, messages)
            return self._clean_latex_output(reply)
        except BillingError as error:
            logger.info("Using the source image for figure %s (%s)", p.name, error)
        except Exception as e:
            logger.warning(f"Failed to generate LaTeX for figure {p.name}: {e}")
        return ""

    def _clean_latex_output(self, raw_text: str) -> str:
        """Strips markdown code fences and returns pure LaTeX code."""
        text = raw_text.strip()
        if text.startswith("```"):
            lines = text.split("\n")
            if lines[0].startswith("```"):
                lines = lines[1:]
            if lines and lines[-1].startswith("```"):
                lines = lines[:-1]
            text = "\n".join(lines).strip()
        return text

    def digitize_exam_2pass(
        self,
        annotated_page_images: List[Union[str, Path]],
        detected_figures: List[Dict[str, Any]],
        filename: Optional[str] = None
    ) -> Tuple[List[Dict[str, Any]], float]:
        """2-Pass Decoupled Exam Digitization:
        Pass 1: Reads text structure and question items with visual landmark placeholders.
        Pass 2: Converts cropped diagrams & tables to dedicated LaTeX/TikZ code.
        Stitching: Merges LaTeX or falls back to cropped WebP images safely.
        """
        # Pass 1: Digitize text and question structure
        prompt_token = _digitize_prompt.set(SYSTEM_PROMPT_PASS1_TEXT)
        try:
            questions, avg_conf = self.digitize_exam(
                document_text="",
                image_paths=annotated_page_images,
                pdf_path=None,
                filename=filename
            )
        finally:
            _digitize_prompt.reset(prompt_token)

        # Pass 2: Process all detected figures in parallel to maximize speed
        from concurrent.futures import ThreadPoolExecutor, as_completed

        figure_latex_map: Dict[str, str] = {}
        valid_figures = [
            fig for fig in detected_figures
            if fig.get("crop_path") and Path(str(fig["crop_path"])).exists()
        ]

        if valid_figures:
            max_workers = 1 if settings.AI_BILLING_ENABLED else min(6, len(valid_figures))
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_to_fig = {
                    executor.submit(
                        copy_context().run,
                        self.convert_figure_to_latex,
                        fig["crop_path"],
                        fig.get("type", "diagram")
                    ): fig for fig in valid_figures
                }
                for future in as_completed(future_to_fig):
                    fig = future_to_fig[future]
                    fig_id = str(fig.get("id", ""))
                    try:
                        latex_code = future.result()
                        if latex_code:
                            figure_latex_map[fig_id] = latex_code
                    except Exception as ex:
                        logger.warning(f"Parallel figure conversion error for {fig_id}: {ex}")

        # Stitching & Fallback
        stitched_questions = self.stitch_figures(questions, detected_figures, figure_latex_map)
        return stitched_questions, avg_conf

    def stitch_figures(
        self,
        questions: List[Dict[str, Any]],
        detected_figures: List[Dict[str, Any]],
        figure_latex_map: Dict[str, str]
    ) -> List[Dict[str, Any]]:
        """Replaces {{FIGURE_X}} or {{TABLE_X}} tokens with verified LaTeX/TikZ or safe image fallback."""
        from backend.services.tikz_renderer import render_tikz_to_svg

        figures = {str(figure["id"]): figure for figure in detected_figures if figure.get("id")}
        marker = re.compile(r"\{\{\s*((?:FIGURE|TABLE)_\d+)\s*\}\}|\[((?:FIGURE|TABLE)_\d+)\]")
        replacements = {}

        def replace_marker(match):
            figure_id = match.group(1) or match.group(2)
            figure = figures.get(figure_id)
            if figure is None:
                return match.group(0)
            if figure_id not in replacements:
                latex = figure_latex_map.get(figure_id, "").strip()
                crop_url = figure.get("crop_url")
                replacement = ""
                if r"\begin{tikzpicture}" in latex:
                    if render_tikz_to_svg(latex).get("success"):
                        replacement = latex
                elif r"\begin{array}" in latex:
                    replacement = latex if latex.startswith(("$$", r"\[")) else "$$" + latex + "$$"
                elif re.search(r"\\begin\{tabular\*?\}", latex):
                    replacement = latex
                if not replacement and crop_url:
                    replacement = (
                        f'<div class="crop-figure-fallback"><img src="{escape(crop_url)}"'
                        f' alt="{escape(figure_id)}"></div>'
                    )
                replacements[figure_id] = replacement
            replacement = replacements[figure_id]
            return f"\n\n{replacement}\n\n" if replacement else match.group(0)

        for question in questions:
            for key in ("stem", "explanation"):
                if question.get(key):
                    question[key] = marker.sub(replace_marker, question[key])
            for answer in [*question.get("options", []), *question.get("sub_statements", [])]:
                for key in ("content", "explanation"):
                    if answer.get(key):
                        answer[key] = marker.sub(replace_marker, answer[key])

        return questions


default_ai_provider_service = AIProviderService()
