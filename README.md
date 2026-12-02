# Quesy — AI Exam Management & Mathematical Publishing Platform

> **An enterprise-grade assessment platform, 2-Pass AI digitization pipeline, and high-fidelity mathematical publishing engine for modern examination standards.**

[![CI Test Suite](https://github.com/ngnsusinn/quesy/actions/workflows/ci.yml/badge.svg)](https://github.com/ngnsusinn/quesy/actions)
![Python](https://img.shields.io/badge/Python-3.10%20--%203.14-blue?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/Backend-FastAPI%20%2B%20PyMongo-009688?logo=fastapi&logoColor=white)
![Frontend](https://img.shields.io/badge/Frontend-Vanilla%20SPA%20%2B%20Apple%20HIG-000000?logo=apple&logoColor=white)
![Formal Invariants](https://img.shields.io/badge/Invariants-8028%20Verified%20(Z3%20SMT)-blueviolet)

---

## What is Quesy?

**Quesy** streamlines the entire examination lifecycle for educators: from digitizing paper tests and organizing question banks to designing test blueprints, shuffling variants safely, and publishing print-ready vector PDFs.

- **No Retyping:** Ingest scanned PDFs or smartphone photos; AI converts formulas to KaTeX/LaTeX and diagrams into native TikZ code.
- **Preamble-Free LaTeX Authoring:** Edit questions using standard `ex_test.sty` syntax (`\begin{ex}`, `\choice`, `\choiceTF[1]`, `\shortans`). Canonical preambles, fonts, and packages are injected automatically.
- **Mathematical Invariant Shuffling:** Guaranteed option anchoring (meta-choices stay at D), passage contiguity, and progressive tiered scoring (0.1, 0.25, 0.5, 1.0 pt).
- **Pure Vector PDF Output:** 100% full-size `\dfrac` typography via Computer Modern Unicode (CMU Serif) and zero raster PNG degradation.

---

## Core Capabilities

| Subsystem | Key Capabilities |
|---|---|
| **LaTeX Exam Composer** | Preamble-free editor, Apple HIG split-view with live PDF preview, multimodal AI Copilot (clipboard image paste `Ctrl+V`, natural language search & replace, 1-click syntax repair, and diff review). |
| **2-Pass AI Digitizer** | Pass 1: Layout segmentation, OpenCV CLAHE contrast enhancement, and WebP asset cropping.<br>Pass 2: Semantic extraction, KaTeX math normalization, native TikZ/`tkz-tab` compilation, and duplicate detection ($\ge 90\%$ cosine similarity blocked). |
| **Assessment Matrix** | 3-tier taxonomy tree (Topic $\rightarrow$ Lesson $\rightarrow$ Archetype) $\times$ 3 exam parts $\times$ 4 Bloom cognitive tiers. Each teacher has private saved matrices and exams, with real-time counts from the shared question bank. |
| **Safe Shuffling Engine** | 4 mathematically verified rules: progressive scoring, Option Anchoring (locks dependent choices to D), passage contiguity, and automated cross-variant key matrix generation. |
| **Vector PDF & ZIP Publishing** | Produces bundled `.ZIP` publications containing variant PDFs, step-by-step solution keys, master answer sheets (PDF & CSV UTF-8 BOM), and standard 2025 OMR bubble sheets. |
| **Question Item Bank** | Shared bank with 6-tier taxonomy filters, MongoDB storage, pagination, on-demand KaTeX rendering, and save from Composer. |
| **Teacher Grading** | Private class rosters, CSV/XLSX import, per-variant grading, answer-sheet scanning, score distribution and item analysis, and CSV/XLSX grade reports. |
| **Auth & Security** | Local email and password accounts, PBKDF2-HMAC-SHA256 (600,000 iterations), JWT HS256 lifecycle, and role-based access control (`ADMIN`, `TEACHER`, `STUDENT`). |

---

## Architecture at a Glance

```
[Browser SPA (Apple HIG)]
        │  HTTP / JSON REST API
        ▼
[FastAPI Gateway (Port 8000)]
  ├── /composer  ──► Tectonic XeTeX Service (armbian:8090) ──► Vector PDF
  ├── /digitize  ──► OpenCV Preprocessing + Multimodal LLM  ──► KaTeX / TikZ
  ├── /matrix    ──► Matrix Constraint Solver (Real-time stock validation)
  ├── /exams     ──► Safe Shuffler (Option Anchor + Passage Contiguity)
  └── /questions ──► PyMongo ──► MongoDB Atlas
```

---

## Deploy trên Vercel

Quesy chạy trên Vercel Container Runtime và gọi server Tectonic qua `LATEX_API_URL`.
Xem [hướng dẫn triển khai](docs/DEPLOY_VERCEL.md) để cấu hình MongoDB Atlas, Cloudflare R2 và hàng đợi số hóa.

## Quick Start

### 1. Prerequisites
- **Python:** 3.10 – 3.14
- **Node.js:** 18+ or 20+ (for MathJax vector rendering worker)
- **Google Chrome / Chromium** (headless vector fallback)
- **MongoDB Atlas** with a database user that can read and write Quesy collections and create indexes.

### 2. Setup
```bash
# Clone repository
git clone https://github.com/ngnsusinn/quesy.git
cd quesy

# Setup Python environment
python -m venv venv
# Windows: .\venv\Scripts\Activate.ps1 | Linux/macOS: source venv/bin/activate
pip install -r requirements.txt

# Install Node.js dependencies
npm install

# Initialize environment configuration
cp .env.example .env
```

Set `MONGODB_URI` in the gitignored `.env` file before starting Quesy.
`MONGODB_DATABASE` defaults to `quesy`. Use a MongoDB replica set so operations affecting
multiple collections can commit together. See [the deployment guide](docs/DEPLOY_VERCEL.md)
for the Atlas setup and cutover check.

### 3. Run Application
```bash
# Recommended: Smart launcher with automatic DB init, seed data, and port auto-recovery
python start_server.py

# Or directly with Uvicorn
uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000

# Or with Docker Compose
docker-compose up --build -d
```

- **Web Studio UI:** [http://127.0.0.1:8000](http://127.0.0.1:8000)
- **Swagger API Docs:** [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs)
- **Health Check:** [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health)

Sign in or create a teacher account before opening the Studio. API clients can obtain an access token from
`POST /api/v1/auth/login` and send it in the `Authorization: Bearer <token>` header.
For local testing, `ENABLE_DEMO_ACCOUNTS=true` enables the sample accounts.

---

## Testing & Formal Verification

Tests create disposable databases with the `quesy_test_` prefix. Set `QUESY_TEST_MONGODB_URI`
to run them on a different test replica set.

```bash
# 1. Start an isolated local MongoDB replica set and run the suite.
docker run --rm --name quesy-mongo -d -p 127.0.0.1:27117:27017 mongo:8.0 --replSet quesytest --bind_ip_all
docker exec quesy-mongo mongosh --quiet --eval 'rs.initiate()'
# Wait until this prints true before starting pytest.
docker exec quesy-mongo mongosh --quiet --eval 'db.hello().isWritablePrimary'
python -m pytest -v

# 2. Run formal mathematical verification of exam invariants (Z3 SMT solver)
python scripts/formal_verification_exam_invariants.py

# 3. Run full end-to-end pipeline verification (creates genuine PDF & ZIP bundles)
python scripts/verify_pipeline.py
```

---

## Chấm thi và số hóa cục bộ

- Trong **Chấm thi**, đăng nhập bằng tài khoản giáo viên, tạo lớp, nhập danh sách có cột **Số báo danh** và **Họ và tên**, rồi mở kỳ chấm từ đề gốc đã trộn. Mỗi kỳ giữ bản đáp án và trọng số của các mã đề tại thời điểm mở.
- Có thể nhập đáp án bằng bàn phím hoặc tải **mẫu phiếu Quesy**, in A4 và quét ảnh hoặc camera. Mẫu hỗ trợ 12 câu trắc nghiệm, 4 câu đúng/sai và 6 câu trả lời ngắn. Kiểm tra các ô tô chưa rõ và đối chiếu học sinh trước khi lưu điểm. Định dạng số báo danh là văn bản trong Excel để giữ số 0 đầu.
- Mở **Số hóa** hoặc truy cập `/digitize`. Chọn một tệp PDF, DOCX, TXT hoặc sắp xếp nhiều trang ảnh, rồi bấm **Bắt đầu số hóa**. Đối chiếu tài liệu ở cột trái, chỉnh sửa và đánh dấu câu cần lưu ở cột phải. Chọn **Số hóa cục bộ** cho ảnh hoặc PDF scan để chạy OCR tiếng Việt trên máy chủ Quesy. Docker đã có Tesseract và dữ liệu ngôn ngữ. Khi chạy trực tiếp, cài Tesseract với `vie` và `eng` rồi thêm vào `PATH` hoặc đặt `TESSERACT_CMD`. [Hướng dẫn cài Tesseract](https://tesseract-ocr.github.io/tessdoc/Installation.html)

### Cấu hình đăng nhập

Quesy dùng tài khoản email và mật khẩu lưu trong cơ sở dữ liệu của ứng dụng.

Đặt `SECRET_KEY` với ít nhất 32 ký tự ngẫu nhiên để phiên tiếp tục hoạt động sau khi khởi động lại. Docker Compose dùng cấu hình production và tắt tài khoản mẫu. Đặt `QUESY_ADMIN_EMAIL` và `QUESY_ADMIN_PASSWORD` nếu cần tạo tài khoản quản trị khi khởi tạo.

---

## Tóm Tắt Dự Án (Vietnamese Summary)

**Quesy** là hệ thống quản lý khảo thí, soạn thảo $\LaTeX$ thông minh và số hóa đề thi chuyên sâu dành cho giáo viên và tổ chuyên môn:

1. **Soạn đề không Preamble:** Giáo viên chỉ cần viết nội dung câu hỏi chuẩn `ex_test.sty` (`\begin{ex}`, `\choice`, `\choiceTF[1]`, `\shortans`). Hệ thống tự động nhúng gói lệnh chuẩn, font CMU Serif và xuất PDF tức thì.
2. **Trợ lý AI Copilot:** Dán ảnh đề bài trực tiếp (`Ctrl+V`), AI tự dựng hình TikZ/bảng biến thiên vector; tìm & thay thế bằng tiếng Việt tự nhiên; tự động phân tích và sửa lỗi biên dịch $\LaTeX$.
3. **Số hóa AI 2-Pass:** Bóc tách đề thi từ file scan/ảnh/PDF, lọc nhiễu ảnh OpenCV CLAHE, trích xuất công thức KaTeX và kiểm tra chống trùng câu hỏi.
4. **Ma trận & Trộn đề an toàn:** Thiết lập ma trận đề 3 phần $\times$ 4 mức độ nhận thức kèm kiểm tra số dư kho câu hỏi thực tế; khóa cứng đáp án phụ thuộc vào phương án D và giữ nguyên vẹn bài đọc chùm.
5. **Xuất bản thuần Vector PDF:** Đóng gói trọn bộ tệp `.ZIP` gồm các mã đề thi hoán vị, hướng dẫn giải chi tiết, bảng ma trận đáp án (PDF & CSV UTF-8 BOM) và phiếu trả lời trắc nghiệm OMR.

---

## License

Distributed under the MIT License. Developed and maintained by [@ngnsusinn](https://github.com/ngnsusinn).
## Quản trị Quesy

Đăng nhập bằng tài khoản `ADMIN` được khởi tạo qua `QUESY_ADMIN_EMAIL` và
`QUESY_ADMIN_PASSWORD`, rồi chọn **Quản trị** trong menu tài khoản hoặc mở
`/admin`. Khi thay đổi vai trò hoặc khóa/mở tài khoản, nhập mật khẩu của quản
trị viên và lý do. Phiên cũ của tài khoản được vô hiệu hóa. Trang này cũng cho
phép thêm mục danh mục, xem số tham chiếu và đổi nhãn của một mục.

Cấu hình dịch vụ **Mặc định** lấy từ môi trường đang chạy. Để cung cấp thêm lựa
chọn, đặt `QUESY_AI_MODELS` thành danh sách tên mô hình phân cách bằng dấu phẩy
và `QUESY_TECTONIC_ENDPOINTS` thành đối tượng JSON ánh xạ tên sang URL biên dịch.
Các mô hình dùng cùng nhà cung cấp và khóa AI của môi trường. Chọn cấu hình,
thử bằng mẫu, rồi kích hoạt. Muốn quay về cấu hình liền trước, chọn lại cấu
hình đó và thử trước khi kích hoạt.

Trang quản trị hiển thị trạng thái tác vụ số hóa và nhật ký thay đổi. Bản sao
gồm các bảng của ứng dụng và tệp trong `storage/assets`, `storage/uploads`.
Ứng dụng lưu bản sao trong `storage/admin-backups`. Bảo vệ và quản lý thư mục
này như dữ liệu sản xuất. Diễn tập kiểm tra SHA-256 và khôi phục bảng dữ liệu
vào SQLite tạm để đối chiếu số dòng và khóa ngoại. Tệp đính kèm được phục hồi
vào thư mục tạm trong cùng lượt diễn tập.
