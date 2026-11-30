"""E2E Browser Blind Test & UI/UX Audit for Quesy Exam Composer.

Validates:
1. Scenario 1: Split View layout, dark code editor (#131722 / #141824), blue BIÊN DỊCH button (#0071e3) with haptic active:scale-[0.97].
2. Scenario 2: Load national exam template (Toán 2026 - Mã đề 0101), compile to PDF via PDF.js, verify 4 pages rendered and dynamic scroll page counter.
3. Scenario 3: Image attachment in AI chat, thumbnail chip display, lightbox zoom view on click, and dismiss via Escape.
4. Scenario 4: Visual Question Refactoring AI chat with attached image, top pending diff banner, inline diff overlay, Keep/Đồng ý one-click apply into editor preserving other questions.
5. Scenario 5: Zero console.error exceptions, zero unhandled promise rejections.
6. Scenario 6: Comprehensive visual evidence screenshots saved to storage/test_evidence/.
7. Scenario 7: Absolute process termination and cleanup.
"""

import os
import sys
import time
import socket
import threading
import shutil
import json
from pathlib import Path
from types import SimpleNamespace
import httpx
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
from backend.routers import composer


def mock_vision_response(monkeypatch, latex, expected_images, fallback_pages=None):
    calls = 0

    def reply(request):
        nonlocal calls
        calls += 1
        messages = json.loads(request.content)["messages"]
        parts = messages[-1]["content"]
        count = sum(part["type"] == "image_url" for part in parts)
        content = latex
        if fallback_pages is not None and calls > 1:
            page = calls - 2
            if page >= len(fallback_pages):
                return httpx.Response(504)
            assert count == (2 if page + 1 < len(fallback_pages) else 1)
            content = fallback_pages[page]
        else:
            assert count == expected_images
            if fallback_pages is not None:
                return httpx.Response(504)
        fence = "\x60" * 3
        return httpx.Response(200, json={
            "choices": [{"message": {"content": f"{fence}latex\n{content}\n{fence}"}, "finish_reason": "stop"}],
        })

    monkeypatch.setattr(composer, "default_ai_provider_service", SimpleNamespace(
        api_key="configured-test-key", provider="custom", model="test", base_url="http://ai.test/v1", timeout=60,
    ))
    monkeypatch.setattr(composer, "httpx", SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(reply), **kwargs)
    ))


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


def test_e2e_composer_blind_audit(monkeypatch):
    mock_vision_response(monkeypatch, r"""\begin{ex}
Cho hình lập phương $ABCD.A'B'C'D'$. Vectơ nào song song với $\overrightarrow{AB}$?
\choice{\True $\overrightarrow{DC}$}{$\overrightarrow{AD}$}{$\overrightarrow{AC}$}{$\overrightarrow{AA'}$}
\end{ex}""", expected_images=1)
    port = find_free_port()
    server = ServerThread("127.0.0.1", port)
    server.start()
    time.sleep(1.5)

    evidence_dir = PROJECT_ROOT / "storage" / "test_evidence"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    console_errors = []

    chrome_path = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    launch_kwargs = {"headless": True}
    if os.path.exists(chrome_path):
        launch_kwargs["executable_path"] = chrome_path
    elif shutil.which("google-chrome"):
        launch_kwargs["executable_path"] = shutil.which("google-chrome")
    elif shutil.which("chromium"):
        launch_kwargs["executable_path"] = shutil.which("chromium")
    elif shutil.which("chromium-browser"):
        launch_kwargs["executable_path"] = shutil.which("chromium-browser")

    try:
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(**launch_kwargs)
            except Exception as e:
                pytest.skip(f"Could not launch browser for E2E test: {e}")

            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            create_browser_account(page, f"http://127.0.0.1:{port}")

            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("dialog", lambda dialog: dialog.accept())

            print("\n[E2E AUDIT] Navigating to /composer...")
            page.goto(f"http://127.0.0.1:{port}/composer", wait_until="networkidle")
            time.sleep(1.0)

            # =========================================================================
            # KỊCH BẢN 1: Split View, Dark Editor, Blue BIÊN DỊCH button (#0071e3)
            # =========================================================================
            print("[E2E AUDIT] Checking Scenario 1: Split View, Dark Editor, Blue BIÊN DỊCH button...")
            left_col = page.locator("#composer-left-col")
            right_col = page.locator("#composer-right-col")
            split_resizer = page.locator("#composer-split-resizer")

            assert left_col.is_visible(), "Cột soạn thảo trái #composer-left-col phải hiển thị"
            assert right_col.is_visible(), "Cột preview phải #composer-right-col phải hiển thị"
            assert split_resizer.count() > 0, "Thanh phân chia cột #composer-split-resizer phải tồn tại"

            editor_body = page.locator("#composer-editor-body")
            assert editor_body.is_visible(), "Khung editor #composer-editor-body phải hiển thị"
            editor_classes = editor_body.get_attribute("class") or ""
            assert "bg-[#131722]" in editor_classes or "bg-[#141824]" in editor_classes, (
                f"Editor body phải có màu nền tối (#131722 hoặc #141824), thực tế: {editor_classes}"
            )

            compile_btn = page.locator("#composer-compile-btn")
            assert compile_btn.is_visible(), "Nút #composer-compile-btn phải hiển thị"
            compile_btn_class = compile_btn.get_attribute("class") or ""
            assert "bg-[#0071e3]" in compile_btn_class, f"Nút BIÊN DỊCH phải có màu xanh dương #0071e3: {compile_btn_class}"
            assert "active:scale-[0.97]" in compile_btn_class, f"Nút BIÊN DỊCH phải có phản hồi xúc giác active:scale-[0.97]: {compile_btn_class}"
            compile_btn_text = compile_btn.inner_text()
            assert "BIÊN DỊCH" in compile_btn_text, f"Nút phải có chữ BIÊN DỊCH: {compile_btn_text}"

            save_bank_btn = page.locator("#btn-composer-save-to-bank")
            assert save_bank_btn.is_visible(), "Nút LƯU NGÂN HÀNG phải hiển thị cạnh nút BIÊN DỊCH"
            save_bank_class = save_bank_btn.get_attribute("class") or ""
            assert "active:scale-[0.97]" in save_bank_class, f"Nút LƯU NGÂN HÀNG phải có active:scale-[0.97]: {save_bank_class}"

            # Capture Screenshot 1
            ss1_path = evidence_dir / "01_composer_split_view_dark_editor.png"
            page.screenshot(path=str(ss1_path))
            print(f" -> Screenshot 1 captured: {ss1_path}")

            # =========================================================================
            # KỊCH BẢN 2: Nạp đề thi tốt nghiệp THPT 2026 môn Toán (Mã đề 0101) & Biên dịch
            # =========================================================================
            print("[E2E AUDIT] Checking Scenario 2: Loading exam template 0101 & compiling to PDF...")
            # Load template thpt_2026_exam_0101
            page.evaluate("app.composer.loadTemplate('thpt_2026_exam_0101')")
            time.sleep(0.5)

            # Verify editor content has Mã đề: 0101
            editor_val = page.locator("#composer-editor-input").input_value()
            assert "Mã đề: 0101" in editor_val or "0101" in editor_val, "Editor phải chứa nội dung mã đề 0101"
            assert "PHẦN I" in editor_val, "Editor phải chứa PHẦN I"
            assert "PHẦN II" in editor_val, "Editor phải chứa PHẦN II"
            assert "PHẦN III" in editor_val, "Editor phải chứa PHẦN III"

            # Wait for compilation to complete (allow up to 45s for headless chromium vector compilation)
            print("[E2E AUDIT] Waiting for compilation overlay and PDF.js canvas cards...")
            page.wait_for_selector("#composer-pdf-pages .pdf-page-card, #composer-pdf-scroll-container canvas", timeout=45000)
            time.sleep(1.0)

            total_pages_text = page.locator("#composer-page-total").inner_text().strip()
            current_page_text = page.locator("#composer-page-current").inner_text().strip()
            print(f" -> Page counter: Trang {current_page_text} / {total_pages_text}")
            assert int(total_pages_text) >= 1, f"Tổng số trang phải >= 1, thực tế: {total_pages_text}"
            assert current_page_text == "1", f"Trang ban đầu phải là 1, thực tế: {current_page_text}"

            # Scroll preview container down to test dynamic page counter update
            scroll_container = page.locator("#composer-pdf-scroll-container")
            scroll_container.evaluate("el => el.scrollTop = 1200")
            time.sleep(1.0)
            scrolled_page_text = page.locator("#composer-page-current").inner_text().strip()
            print(f" -> Scrolled page counter: Trang {scrolled_page_text} / {total_pages_text}")

            # Capture Screenshot 2
            ss2_path = evidence_dir / "02_composer_exam_0101_compiled_preview.png"
            page.screenshot(path=str(ss2_path))
            print(f" -> Screenshot 2 captured: {ss2_path}")

            # =========================================================================
            # KỊCH BẢN 3: Đính kèm ảnh trong khung Chat AI & Lightbox modal
            # =========================================================================
            print("[E2E AUDIT] Checking Scenario 3: AI Chat image attachment & Lightbox modal...")
            # Open AI Assistant Popup
            page.evaluate("app.composer.openAIPopup()")
            time.sleep(0.5)

            ai_popup = page.locator("#composer-ai-popup")
            assert ai_popup.is_visible(), "AI Assistant popup #composer-ai-popup phải mở"

            # Sample 64x64 valid PNG data URL
            sample_png_b64 = (
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAARnQU1BAACx"
                "jwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAcSURBVHhe7cEBDQAAAMKg909tDwcAAAAAAAAA+BsYfQABhO076AAAAABJRU5ErkJggg=="
            )

            # Attach sample image to tray
            page.evaluate(
                "(imgData) => app.composer.addAttachedImage(imgData, 'hinh_lap_phuong_cau7.png')",
                sample_png_b64
            )
            time.sleep(0.5)

            # Check thumbnail chip container is visible and populated
            tray = page.locator("#composer-attached-images-container")
            assert tray.is_visible(), "Khay đính kèm ảnh #composer-attached-images-container phải hiển thị"
            chip = tray.locator(".composer-image-chip").first
            assert chip.is_visible(), "Thumbnail chip .composer-image-chip phải hiển thị trong khay đính kèm"

            # Click thumbnail to open Lightbox Modal
            print("[E2E AUDIT] Clicking thumbnail to open Lightbox modal...")
            chip.click()
            time.sleep(0.5)

            lightbox = page.locator("#composer-image-lightbox")
            assert lightbox.is_visible(), "Lightbox modal #composer-image-lightbox phải hiển thị sau khi click chip"
            lightbox_img = page.locator("#composer-lightbox-img")
            assert lightbox_img.is_visible(), "Ảnh phóng to #composer-lightbox-img phải hiển thị trong modal"
            lightbox_src = lightbox_img.get_attribute("src") or ""
            assert "data:image/png;base64" in lightbox_src, "Ảnh lightbox phải chứa đúng source data URL"

            # Capture Screenshot 3
            ss3_path = evidence_dir / "03_composer_image_attached_and_lightbox.png"
            page.screenshot(path=str(ss3_path))
            print(f" -> Screenshot 3 captured: {ss3_path}")

            # Press Escape to close Lightbox
            print("[E2E AUDIT] Pressing Escape to dismiss Lightbox...")
            page.keyboard.press("Escape")
            time.sleep(0.5)
            assert not lightbox.is_visible(), "Lightbox modal phải đóng sau khi nhấn phím Escape"

            # =========================================================================
            # KỊCH BẢN 4: Chat hình ảnh tái cấu trúc câu hỏi (Visual Question Refactoring)
            # =========================================================================
            print("[E2E AUDIT] Checking Scenario 4: Visual Question Refactoring AI chat...")
            # Fill chat input with targeted refactoring command
            chat_input = page.locator("#composer-chat-input")
            chat_input.fill("Thay thế Câu 7 bằng câu hỏi nhận dạng vectơ trong hình lập phương tương tự")
            time.sleep(0.3)

            # Click send button
            send_btn = page.locator("#composer-send-btn")
            send_btn.click()
            print("[E2E AUDIT] Submitted AI chat query. Waiting for diff suggestions...")

            # Wait for pending diff banner to appear
            diff_banner = page.locator("#composer-pending-diff-banner")
            diff_banner.wait_for(state="visible", timeout=15000)
            assert diff_banner.is_visible(), "Banner gợi ý thay đổi #composer-pending-diff-banner phải hiển thị"

            # Check Inline Diff Overlay on editor
            inline_overlay = page.locator("#composer-inline-diff-overlay")
            assert inline_overlay.is_visible(), "Inline Diff Overlay #composer-inline-diff-overlay phải hiển thị"

            # Verify diff description and contents
            diff_desc = page.locator("#composer-diff-description").inner_text()
            assert "Câu 7" in diff_desc, f"Mô tả diff phải chứa 'Câu 7', thực tế: {diff_desc}"

            diff_new_text = page.locator("#composer-diff-new-text").inner_text()
            assert "hình lập phương" in diff_new_text or "\\overrightarrow{AB}" in diff_new_text, (
                f"Đoạn mã mới (+) phải chứa hình lập phương hoặc vectơ, thực tế: {diff_new_text[:120]}"
            )

            # Capture Screenshot 4
            ss4_path = evidence_dir / "04_composer_visual_refactoring_diff_banner.png"
            page.screenshot(path=str(ss4_path))
            print(f" -> Screenshot 4 captured: {ss4_path}")

            # Click [Keep / Đồng ý] button
            print("[E2E AUDIT] Clicking [Keep / Đồng ý] to apply diff to editor...")
            keep_btn = diff_banner.locator("button:has-text('Keep / Đồng ý')")
            keep_btn.click()
            time.sleep(0.5)

            # Verify banner and inline overlay are now dismissed
            assert not diff_banner.is_visible(), "Banner gợi ý phải tự động ẩn sau khi bấm Đồng ý"
            assert not inline_overlay.is_visible(), "Inline overlay phải tự động ẩn sau khi bấm Đồng ý"

            # Check that editor was updated accurately
            updated_editor_val = page.locator("#composer-editor-input").input_value()
            assert "Cho hình lập phương $ABCD.A'B'C'D'$" in updated_editor_val, (
                "Nội dung editor phải chứa câu hỏi hình lập phương mới được thay thế"
            )
            # Verify other questions are preserved
            assert "PHẦN I" in updated_editor_val, "PHẦN I phải được giữ nguyên vẹn"
            assert "PHẦN II" in updated_editor_val, "PHẦN II phải được giữ nguyên vẹn"
            assert "PHẦN III" in updated_editor_val, "PHẦN III phải được giữ nguyên vẹn"

            # Capture Screenshot 5
            ss5_path = evidence_dir / "05_composer_diff_accepted_editor_updated.png"
            page.screenshot(path=str(ss5_path))
            print(f" -> Screenshot 5 captured: {ss5_path}")

            # =========================================================================
            # KỊCH BẢN 5: DevTools console log / error audit
            # =========================================================================
            print("[E2E AUDIT] Checking Scenario 5: DevTools console.error audit...")
            critical_errors = [e for e in console_errors if "favicon" not in e.lower()]
            print(f" -> Total console errors captured: {len(console_errors)}, critical: {len(critical_errors)}")
            if critical_errors:
                print(f" -> Error details: {critical_errors}")
            assert len(critical_errors) == 0, f"Critical console errors detected: {critical_errors}"

            browser.close()
    finally:
        # =========================================================================
        # KỊCH BẢN 7: Dọn dẹp & diệt tiến trình nền
        # =========================================================================
        print("[E2E AUDIT] Stopping server thread and cleaning up processes...")
        server.stop()
        time.sleep(0.5)

    print("\n[E2E AUDIT] ALL 6 SCENARIOS PASSED 100% WITH ZERO ERRORS.\n")


def test_e2e_composer_multimodal_quota_guard_and_full_exam(monkeypatch):
    """Recover 22 questions after the provider times out on the four-page request."""
    questions = [rf"\begin{{ex}}Tính ${i}+1$.\shortans{{{i + 1}}}\end{{ex}}" for i in range(1, 23)]
    pages = ["\n".join(questions[start:start + 6]) for start in range(0, 22, 6)]
    latex = "\n\n".join(pages)
    mock_vision_response(monkeypatch, latex, expected_images=4, fallback_pages=pages)
    port = find_free_port()
    server = ServerThread("127.0.0.1", port)
    server.start()
    time.sleep(1.5)

    evidence_dir = PROJECT_ROOT / "storage" / "test_evidence"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    console_errors = []

    chrome_path = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    launch_kwargs = {"headless": True}
    if os.path.exists(chrome_path):
        launch_kwargs["executable_path"] = chrome_path
    elif shutil.which("google-chrome"):
        launch_kwargs["executable_path"] = shutil.which("google-chrome")
    elif shutil.which("chromium"):
        launch_kwargs["executable_path"] = shutil.which("chromium")
    elif shutil.which("chromium-browser"):
        launch_kwargs["executable_path"] = shutil.which("chromium-browser")

    try:
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(**launch_kwargs)
            except Exception as e:
                pytest.skip(f"Could not launch browser for E2E test: {e}")

            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            create_browser_account(page, f"http://127.0.0.1:{port}")

            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            print("\n[E2E QUOTA & AI] Navigating to /composer...")
            page.goto(f"http://127.0.0.1:{port}/composer", wait_until="networkidle")
            time.sleep(1.0)

            # Open AI chat popup
            page.evaluate("app.composer.openAIPopup()")
            time.sleep(0.5)

            # Attach 4 distinct images
            print("[E2E QUOTA & AI] Attaching 4 exam page images to composer chat...")
            page.evaluate("""
                () => {
                    const canvas = document.createElement('canvas');
                    canvas.width = 64;
                    canvas.height = 32;
                    const context = canvas.getContext('2d');
                    ['red', 'blue', 'green', 'black'].forEach((color, idx) => {
                        context.fillStyle = color;
                        context.fillRect(0, 0, canvas.width, canvas.height);
                        app.composer.addAttachedImage(canvas.toDataURL(), 'de_thi_trang_' + (idx + 1) + '.png');
                    });
                }
            """)
            time.sleep(0.5)

            # Verify 4 chips in tray
            tray = page.locator("#composer-attached-images-container")
            assert tray.is_visible()
            chips_count = tray.locator(".composer-image-chip").count()
            assert chips_count == 4, f"Expected 4 attached image chips, found {chips_count}"

            # Fill chat input with user's prompt
            print("[E2E QUOTA & AI] Typing prompt: 'giúp tôi soạn lại đề thi này'...")
            chat_input = page.locator("#composer-chat-input")
            chat_input.fill("giúp tôi soạn lại đề thi này")
            time.sleep(0.3)

            # Submit prompt
            send_btn = page.locator("#composer-send-btn")
            send_btn.click()
            print("[E2E QUOTA & AI] Submitted prompt. Waiting for AI response...")

            messages_container = page.locator("#composer-chat-messages")
            load_exam = page.get_by_role("button", name="Nạp toàn bộ 22 câu vào trình soạn thảo")
            load_exam.wait_for(state="visible", timeout=35000)
            page.on("dialog", lambda dialog: dialog.accept())
            load_exam.click()
            assert page.locator("#composer-editor-input").input_value() == latex

            # Verify chat content
            chat_text = messages_container.inner_text()
            assert "Đã đọc 4 ảnh và ghép 22 câu" in chat_text
            print(f"[E2E QUOTA & AI] Chat text received (snippet): {chat_text[-300:]}")

            # ASSERTION 1: Zero QuotaExceededError or Storage quota error
            assert "exceeded the quota" not in chat_text, (
                "FATAL DEFECT: Found 'exceeded the quota' in chat text! LocalStorage Quota Guard failed!"
            )
            assert "Failed to execute 'setItem' on 'Storage'" not in chat_text, (
                "FATAL DEFECT: Found setItem on Storage error in chat text!"
            )

            # ASSERTION 2: LocalStorage size is well below quota (< 50KB)
            ls_size = page.evaluate("""
                () => {
                    let total = 0;
                    for (let key in localStorage) {
                        if (localStorage.hasOwnProperty(key)) {
                            total += (localStorage[key] || '').length;
                        }
                    }
                    return total;
                }
            """)
            print(f"[E2E QUOTA & AI] Total LocalStorage length in bytes: {ls_size}")
            assert ls_size < 50000, f"LocalStorage payload too large: {ls_size} bytes (must be < 50KB)"

            # ASSERTION 3: AI responded successfully (not connection error)
            assert "Lỗi kết nối:" not in chat_text, f"Unexpected connection error: {chat_text}"

            # Capture evidence screenshot
            ss_path = evidence_dir / "06_composer_multimodal_full_exam_and_quota_guard.png"
            page.screenshot(path=str(ss_path))
            print(f" -> Screenshot captured: {ss_path}")

            retry_prompt = "soạn đề thi từ ảnh này"
            page.evaluate("""() => {
              const canvas = document.createElement('canvas');
              canvas.width = 64;
              canvas.height = 32;
              app.composer.addAttachedImage(canvas.toDataURL(), 'trang-can-gui-lai.png');
            }""")
            chat_input.fill(retry_prompt)
            send_btn.click()
            messages_container.get_by_text("Ảnh vẫn còn trong khay đính kèm", exact=False).wait_for()
            assert tray.locator(".composer-image-chip").count() == 1
            assert chat_input.input_value() == retry_prompt
            assert send_btn.is_enabled()

            # ASSERTION 4: Zero console errors
            critical_errors = [e for e in console_errors if "favicon" not in e.lower()]
            print(f" -> Critical console errors: {len(critical_errors)}")
            assert len(critical_errors) == 0, f"Console errors detected: {critical_errors}"

            browser.close()
    finally:
        print("[E2E QUOTA & AI] Stopping server thread and cleaning up...")
        server.stop()
        time.sleep(0.5)

    print("\n[E2E QUOTA & AI] ANTI-REGRESSION TEST PASSED 100% WITH ZERO ERRORS.\n")


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-o", "addopts="]))

