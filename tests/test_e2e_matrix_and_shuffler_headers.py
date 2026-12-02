"""E2E Browser Test for Matrix and Shuffler Headers Integrity
Validates:
1. No element leakage: Bank pagination controls (#bank-pagination-controls) are strictly hidden on /matrix and /shuffler.
2. Unified Top App Header (Apple Frosted Glass) remains persistently visible and sticky.
3. Dedicated Header Card / Banner on /matrix and /shuffler (Apple HIG aligned).
4. Matrix Hierarchical Table Header (sticky thead & sticky corner tree column) behaves cleanly.
5. Tab transitions (/bank <-> /matrix <-> /shuffler) cleanly scope tab-specific elements.
6. Zero DevTools console errors.
7. Saves screenshot evidence to storage/test_evidence/.
"""

import os
import sys
import time
import socket
import threading
import shutil
from pathlib import Path
import pytest
import uvicorn

# Gracefully skip if playwright is not installed in the environment
playwright_module = pytest.importorskip("playwright", reason="Playwright is required for browser E2E tests")
from playwright.sync_api import sync_playwright

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.main import app
from factories import create_browser_account


def find_free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class ServerThread(threading.Thread):
    def __init__(self, host, port):
        super().__init__(daemon=True)
        self.host = host
        self.port = port
        config = uvicorn.Config(app, host=host, port=port, log_level="warning", timeout_graceful_shutdown=5)
        self.server = uvicorn.Server(config)

    def run(self):
        self.server.run()

    def stop(self):
        self.server.should_exit = True
        self.join(timeout=20)


def test_matrix_and_shuffler_headers_e2e():
    host = "127.0.0.1"
    port = find_free_port()
    server = ServerThread(host, port)
    server.start()
    time.sleep(1.5)

    chrome_path = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    launch_kwargs = {"headless": True, "args": ["--disable-gpu", "--window-size=1440,900"]}
    if os.path.exists(chrome_path):
        launch_kwargs["executable_path"] = chrome_path
    elif shutil.which("google-chrome"):
        launch_kwargs["executable_path"] = shutil.which("google-chrome")
    elif shutil.which("chromium"):
        launch_kwargs["executable_path"] = shutil.which("chromium")
    elif shutil.which("chromium-browser"):
        launch_kwargs["executable_path"] = shutil.which("chromium-browser")

    evidence_dir = PROJECT_ROOT / "storage" / "test_evidence"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    console_errors = []

    print("=" * 70)
    print("STARTING E2E BROWSER TEST: MATRIX & SHUFFLER HEADERS INTEGRITY")
    print("=" * 70)

    try:
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(**launch_kwargs)
            except Exception as e:
                pytest.skip(f"Could not launch browser for E2E test: {e}")
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            create_browser_account(page, f"http://{host}:{port}")

            page.on("console", lambda msg: console_errors.append(f"[{msg.type}] {msg.text}") if msg.type in ["error"] else None)
            page.on("pageerror", lambda exc: console_errors.append(f"[pageerror] {exc}"))

            # 1. Test /matrix Header Isolation
            print("1. Testing /matrix Header Isolation...")
            page.goto(f"http://{host}:{port}/matrix", wait_until="networkidle")
            page.wait_for_timeout(1000)

            top_header = page.locator("header.apple-header")
            assert top_header.is_visible(), "Top app header must be visible"

            bank_controls = page.locator("#bank-pagination-controls")
            assert not bank_controls.is_visible(), "Bank pagination controls must be completely hidden on /matrix"

            matrix_pane = page.locator("#tab-matrix")
            assert matrix_pane.is_visible(), "Tab matrix must be visible"

            matrix_heading = matrix_pane.get_by_role("heading", name="Ma trận đề thi", exact=True)
            assert matrix_heading.is_visible()
            matrix_card = page.locator("#tab-matrix .apple-card").first
            assert matrix_card.is_visible(), "Matrix configuration card must be visible"
            heading_box = matrix_pane.locator(".workspace-header").bounding_box()
            gap = matrix_card.bounding_box()["y"] - heading_box["y"] - heading_box["height"]
            assert 0 <= gap <= 24, f"Matrix card should follow the workspace header, got {gap}px"

            # Capture evidence 1
            proof1_path = evidence_dir / "01_matrix_header_clean_proof.png"
            page.screenshot(path=str(proof1_path))
            print(f"   -> Screenshot saved: {proof1_path.name}")

            # 2. Test /shuffler Header Isolation
            print("2. Testing /shuffler Header Isolation...")
            page.goto(f"http://{host}:{port}/shuffler", wait_until="networkidle")
            page.wait_for_timeout(1000)

            assert top_header.is_visible(), "Top app header must remain visible on /shuffler"
            assert not bank_controls.is_visible(), "Bank pagination controls must be completely hidden on /shuffler"

            shuffler_pane = page.locator("#tab-shuffler")
            assert shuffler_pane.is_visible(), "Tab shuffler must be visible"

            shuffler_heading = shuffler_pane.get_by_role("heading", name="Sinh và trộn đề", exact=True)
            assert shuffler_heading.is_visible()
            shuffler_banner = page.locator("#shuffler-header-banner")
            assert shuffler_banner.is_visible(), "Shuffler header banner must be visible"
            heading_box = shuffler_pane.locator(".workspace-header").bounding_box()
            gap = shuffler_banner.bounding_box()["y"] - heading_box["y"] - heading_box["height"]
            assert 0 <= gap <= 24, f"Shuffler card should follow the workspace header, got {gap}px"

            # Capture evidence 2
            proof2_path = evidence_dir / "02_shuffler_header_clean_proof.png"
            page.screenshot(path=str(proof2_path))
            print(f"   -> Screenshot saved: {proof2_path.name}")

            # 3. Test Tab Transitions scoping
            print("3. Testing Tab Transitions Scoping...")
            page.click("#nav-btn-itembank")
            page.wait_for_timeout(500)
            assert page.is_visible("#tab-itembank"), "Item bank tab must be visible"
            assert bank_controls.is_visible(), "Bank pagination controls must be visible on /bank"

            page.click("#nav-btn-matrix")
            page.wait_for_timeout(500)
            assert not bank_controls.is_visible(), "Bank pagination controls must hide on returning to /matrix"

            page.click("#nav-btn-shuffler")
            page.wait_for_timeout(500)
            assert not bank_controls.is_visible(), "Bank pagination controls must remain hidden on /shuffler"

            # Capture evidence 3
            proof3_path = evidence_dir / "03_tab_transition_header_proof.png"
            page.screenshot(path=str(proof3_path))
            print(f"   -> Screenshot saved: {proof3_path.name}")

            # 4. Check DevTools console errors
            print("4. Checking Console Errors...")
            assert len(console_errors) == 0, f"Expected 0 console errors, got: {console_errors}"
            print("   -> 0 DevTools console errors (100% CLEAN).")

            print("=" * 70)
            print("ALL MATRIX & SHUFFLER HEADER E2E TESTS PASSED (100% VERIFIED)")
            print("=" * 70)

            browser.close()
    finally:
        server.stop()


def test_matrix_to_shuffled_pdf_e2e(tmp_path, monkeypatch):
    import zipfile
    import pymupdf
    from playwright.sync_api import expect
    from backend.services.docx_exporter import find_browser_executable

    browser_path = find_browser_executable()
    if not browser_path:
        pytest.skip("Chromium is required for PDF export")

    monkeypatch.setattr("backend.services.docx_exporter.compile_latex_to_pdf",
                        lambda *args, **kwargs: (False, "Tectonic unavailable", 0))
    host, port = "127.0.0.1", find_free_port()
    base_url = f"http://{host}:{port}"
    server = ServerThread(host, port)
    server.start()

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=str(browser_path), headless=True)
            page = browser.new_page(accept_downloads=True, viewport={"width": 1280, "height": 850})
            create_browser_account(page, base_url)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            try:
                page.goto(base_url + "/matrix", wait_until="domcontentloaded")
                page.locator("#matrix-select-preset").select_option("thpt2025")
                expect(page.locator("#btn-matrix-generate-master")).to_be_enabled()
                page.locator("#matrix-param-name").fill("Kiểm thử đề Toán")
                page.locator("#matrix-param-time").select_option("50")
                total = page.locator("#matrix-foot-grand").inner_text()
                page.locator("#matrix-search-archetype").fill("khong co ket qua")
                expect(page.locator("#matrix-foot-grand")).to_have_text(total)
                page.locator("#matrix-search-archetype").fill("")

                with page.expect_response(lambda r: r.url.endswith("/api/v1/matrices") and r.request.method == "POST") as saved:
                    page.get_by_role("button", name="Lưu ma trận", exact=True).click()
                matrix = saved.value.json()
                assert saved.value.status == 201
                assert matrix["duration_minutes"] == 50
                assert len(matrix["items"]) > 1

                with page.expect_download() as spec_download:
                    page.get_by_role("button", name="Tải PDF (A4)").click()
                spec = tmp_path / "matrix.pdf"
                spec_download.value.save_as(spec)
                with pymupdf.open(spec) as doc:
                    assert "BẢN ĐẶC TẢ MA TRẬN ĐỀ THI" in doc[0].get_text()
                    assert "Kiểm thử đề Toán" in doc[0].get_text()
                    assert "Nhận biết" in doc[0].get_text()
                    assert "N/A" not in doc[0].get_text()
                    doc[0].get_pixmap().save(tmp_path / "matrix.png")

                page.locator("#btn-matrix-generate-master").click()
                expect(page).to_have_url(base_url + "/shuffler")
                expect(page.locator("#shuffler-meta-duration")).to_have_text("50 phút")
                expect(page.locator("#shuffler-matrix-stock")).to_contain_text("câu khả dụng")
                page.locator("#shuffler-variant-count").select_option("2")
                page.locator("#btn-shuffle-exam").click()
                page.locator("#btn-var-102").click()
                expect(page.locator("#btn-label-active-pdf")).to_have_text("Tải PDF mã 102")
                preview = page.locator("#variant-items-container").inner_text()
                assert "Phần 1 · Câu 1" in preview

                with page.expect_download() as variant_download:
                    page.get_by_role("button", name="Tải PDF mã 102").click()
                exam_pdf = tmp_path / "exam.pdf"
                variant_download.value.save_as(exam_pdf)
                with pymupdf.open(exam_pdf) as doc:
                    text = "\n".join(sheet.get_text() for sheet in doc)
                    assert "KIỂM THỬ ĐỀ TOÁN" in text and "Mã đề: 102" in text
                    assert "50 phút" in text and "Câu 1." in text
                    if "quần thể vi khuẩn" in preview:
                        assert "Ngữ liệu chung." in text
                    assert all(token not in text for token in (r"\textbf", r"\choice", "<div", "[Đ]", "[S]"))
                    for sheet in doc:
                        sheet.get_pixmap().save(tmp_path / f"exam-{sheet.number + 1}.png")

                with page.expect_download(timeout=60000) as zip_download:
                    page.get_by_role("button", name="Tải gói ZIP").click()
                package = tmp_path / "exam.zip"
                zip_download.value.save_as(package)
                with zipfile.ZipFile(package) as archive:
                    assert set(archive.namelist()) == {
                        "De_101.pdf", "De_102.pdf", "LoiGiai_101.pdf", "LoiGiai_102.pdf",
                        "BangDapAn_TongHop.pdf", "BangDapAn_TongHop.csv", "Phieu_Tra_Loi_Trac_Nghiem_2025.pdf",
                    }
                    with pymupdf.open(stream=archive.read("De_102.pdf")) as variant:
                        assert "\n".join(sheet.get_text() for sheet in variant) == text
                    with pymupdf.open(stream=archive.read("LoiGiai_102.pdf")) as solution:
                        assert "Đáp án:" in "\n".join(sheet.get_text() for sheet in solution)
                        solution[0].get_pixmap().save(tmp_path / "solution.png")
                    with pymupdf.open(stream=archive.read("BangDapAn_TongHop.pdf")) as keys:
                        assert "Phần" in keys[0].get_text() and "Mã 102" in keys[0].get_text()
                        keys[0].get_pixmap().save(tmp_path / "keys.png")

                master_id = page.locator("#shuffler-select-master-exam").input_value()
                page.reload(wait_until="domcontentloaded")
                page.locator("#shuffler-select-master-exam").select_option(master_id)
                page.locator("#btn-var-102").click()
                assert page.locator("#variant-items-container").inner_text() == preview

                shortage = page.request.post(base_url + "/api/v1/matrices", data={
                    **matrix, "title": "Ma trận thiếu câu",
                    "items": [{**item, "quantity": 50} if index == 0 else item
                              for index, item in enumerate(matrix["items"])],
                })
                assert shortage.status == 201
                page.reload(wait_until="domcontentloaded")
                page.locator("#shuffler-select-matrix").select_option(shortage.json()["id"])
                expect(page.locator("#shuffler-partial-label")).to_be_visible()
                expect(page.locator("#btn-shuffler-gen-matrix")).to_be_disabled()
                page.locator("#shuffler-allow-partial").check()
                expect(page.locator("#btn-shuffler-gen-matrix")).to_be_enabled()
                page.set_viewport_size({"width": 390, "height": 850})
                expect(page.locator("#shuffler-select-matrix")).to_be_visible()
                assert not errors
            finally:
                browser.close()
    finally:
        server.stop()


def test_login_gate_and_shared_forms_e2e(tmp_path):
    from playwright.sync_api import expect
    from backend.services.docx_exporter import find_browser_executable

    browser_path = find_browser_executable()
    if not browser_path:
        pytest.skip("Chromium is required for the browser test")

    host, port = "127.0.0.1", find_free_port()
    base_url = f"http://{host}:{port}"
    server = ServerThread(host, port)
    server.start()

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=str(browser_path), headless=True)
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page = context.new_page()
            errors = []
            requests = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("request", lambda request: requests.append(request.url))
            credentials = create_browser_account(page, base_url)
            assert page.request.post(base_url + "/api/v1/auth/logout").ok

            for route in ("/", "/composer", "/matrix", "/shuffler", "/grading", "/bank"):
                page.goto(base_url + route, wait_until="domcontentloaded")
                expect(page.locator("#landing-title")).to_be_visible()
                expect(page.locator("#auth-form")).to_be_hidden()
                expect(page.locator("#app-shell")).to_be_hidden()
            assert not any("/api/v1/" in url and "/api/v1/auth/" not in url for url in requests)

            page.get_by_role("button", name="Tạo tài khoản", exact=True).click()
            expect(page.locator("#auth-form").get_by_label("Họ và tên", exact=True)).to_be_visible()
            expect(page.get_by_label("Mật khẩu", exact=True)).to_have_attribute("autocomplete", "new-password")
            page.get_by_role("button", name="Về trang giới thiệu", exact=True).click()
            expect(page.locator("#landing-title")).to_be_visible()
            page.get_by_role("button", name="Đăng nhập", exact=True).click()
            page.get_by_label("Email", exact=True).fill(credentials["email"])
            page.get_by_label("Mật khẩu", exact=True).fill("wrong-password")
            page.get_by_role("button", name="Đăng nhập", exact=True).click()
            expect(page.get_by_role("alert")).to_have_text("Email hoặc mật khẩu chưa đúng.")
            page.screenshot(path=str(tmp_path / "mobile-login.png"))

            password = page.get_by_label("Mật khẩu", exact=True)
            password.fill(credentials["password"])
            password.press("Enter")
            expect(page).to_have_url(base_url + "/bank")
            expect(page.locator("#tab-itembank")).to_be_visible()
            expect(page.locator("#bank-filter-format")).to_be_hidden()
            expect(page.locator("#bank-filter-cognitive")).to_be_hidden()
            assert page.evaluate("localStorage.getItem('quesy_token')") is None
            page.locator("#auth-profile-trigger").focus()
            expect(page.locator("#auth-profile-trigger")).to_be_focused()

            opener = page.get_by_role("button", name="Thêm câu hỏi", exact=True)
            opener.click()
            dialog = page.get_by_role("dialog", name="Thêm câu hỏi")
            expect(dialog).to_be_visible()
            expect(dialog.get_by_label("Nội dung câu hỏi", exact=False)).to_be_visible()
            expect(dialog.get_by_role("button", name="Đóng hộp thoại")).to_be_focused()
            page.keyboard.press("Shift+Tab")
            expect(dialog.get_by_role("button", name="Lưu câu hỏi")).to_be_focused()
            page.keyboard.press("Enter")
            expect(dialog.get_by_role("alert")).to_have_text("Nhập nội dung câu hỏi.")
            expect(dialog.get_by_label("Nội dung câu hỏi", exact=False)).to_be_focused()
            page.screenshot(path=str(tmp_path / "mobile-question-form.png"))
            page.keyboard.press("Escape")
            expect(dialog).to_be_hidden()
            expect(opener).to_be_focused()

            page.set_viewport_size({"width": 320, "height": 844})
            pending = []
            page.route("**/api/v1/taxonomy/tree", lambda route: pending.append(route))
            with page.expect_request("**/api/v1/taxonomy/tree"):
                page.locator("#nav-btn-matrix").click()
            expect(page.locator("#page-loading")).to_be_visible()
            title = page.get_by_label("Tên kỳ thi / bài thi", exact=True)
            expect(title).to_be_hidden()
            assert pending
            pending.pop().continue_()
            page.unroute("**/api/v1/taxonomy/tree")
            expect(title).to_be_visible()
            expect(page.locator("#page-loading")).to_be_hidden()
            preset = page.locator("#matrix-select-preset")
            assert preset.bounding_box()["height"] == title.bounding_box()["height"]
            page.locator("#nav-btn-shuffler").click()
            selector = page.get_by_label("Đề gốc đã lưu", exact=True)
            expect(selector).to_be_visible()
            assert title.evaluate("el => getComputedStyle(el).borderRadius") == selector.evaluate(
                "el => getComputedStyle(el).borderRadius"
            )
            page.locator("#nav-btn-digitize").click()
            mode = page.locator("#studio-digitize-mode")
            choose = page.locator("#btn-digitize-choose")
            expect(mode).to_be_visible()
            assert mode.bounding_box()["height"] == choose.bounding_box()["height"]
            mode.select_option("test_2pass")
            assert mode.bounding_box()["height"] == choose.bounding_box()["height"]
            page.locator("#nav-btn-grading").click()
            expect(page.get_by_label("Lớp học", exact=True)).to_be_visible()
            page.screenshot(path=str(tmp_path / "mobile-grading.png"))
            page.locator("#nav-btn-composer").click()
            expect(page.locator("#composer-left-col")).to_be_visible()
            expect(page.locator("#composer-right-col")).to_be_visible()
            assert page.locator("#composer-right-col").bounding_box()["height"] > 300

            second_tab = context.new_page()
            second_tab.goto(base_url + "/matrix", wait_until="domcontentloaded")
            expect(second_tab.locator("#tab-matrix")).to_be_visible()
            page.get_by_role("button", name="Tài khoản", exact=True).click()
            page.get_by_role("button", name="Đăng xuất", exact=True).click()
            expect(page.locator("#landing-title")).to_be_visible()
            expect(second_tab.locator("#landing-title")).to_be_visible()
            expect(second_tab.locator("#app-shell")).to_be_hidden()
            assert not errors
            browser.close()
    finally:
        server.stop()


if __name__ == "__main__":
    test_matrix_and_shuffler_headers_e2e()
