"""Vietnamese printed-text OCR using preinstalled Tesseract language data."""

import os
import subprocess
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageOps


def recognize_png(data: bytes) -> str:
    executable = os.environ.get("TESSERACT_CMD", "tesseract")
    try:
        process = subprocess.run(
            [executable, "stdin", "stdout", "-l", "vie+eng", "--psm", "3"],
            input=data, capture_output=True, timeout=45, check=False,
        )
    except FileNotFoundError as exc:
        raise ValueError("OCR cục bộ cần Tesseract và dữ liệu tiếng Việt (vie) và tiếng Anh (eng).") from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError("OCR cục bộ quá thời gian xử lý cho một trang.") from exc
    if process.returncode:
        raise ValueError("Tesseract không đọc được ảnh. Hãy kiểm tra dữ liệu ngôn ngữ vie và eng.")
    return process.stdout.decode("utf-8", errors="replace").strip()


def recognize_image(path: Path) -> str:
    with Image.open(path) as image:
        image = ImageOps.exif_transpose(image).convert("L")
        image.thumbnail((2800, 3500))
        output = BytesIO()
        image.save(output, format="PNG")
    return recognize_png(output.getvalue())
