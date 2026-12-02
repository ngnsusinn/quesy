"""Initialize Quesy's hosted MySQL schema and optionally import local files."""
import argparse
from pathlib import Path

from backend.database import SessionLocal, init_db
from backend.models import AIDigitizeJob
from backend.seed_data import seed_database
from backend.services.hosted_jobs import hosted_upload_key
from backend.services.object_storage import IMAGE_TYPES, object_store


def import_storage(directory: Path):
    store = object_store()
    if store is None:
        raise SystemExit("Cần cấu hình QUESY_S3_BUCKET trước khi nhập tệp.")
    if not (directory / "uploads").is_dir():
        raise SystemExit("Thư mục storage phải chứa thư mục uploads.")

    imported = set()
    for folder in ("uploads", "assets", "admin-backups"):
        for file in (directory / folder).rglob("*"):
            if file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(directory) and file.name != ".gitkeep":
                key = file.relative_to(directory).as_posix()
                store.put_file(key, file)
                imported.add(key)

    with SessionLocal.begin() as db:
        for job in db.query(AIDigitizeJob).yield_per(100):
            if hosted_upload_key(job.file_path):
                continue
            path = job.file_path.replace(chr(92), "/")
            _, marker, suffix = ("/" + path).rpartition("/storage/uploads/")
            key = f"uploads/{suffix}" if marker else None
            if key not in imported:
                continue
            job.file_path = key
            prefix = f"uploads/{job.id}/"
            pages = {
                Path(name).name: name for name in sorted(imported)
                if name.startswith(prefix) and Path(name).suffix.lower() in IMAGE_TYPES
            }
            figures = [
                Path(name).name for name in sorted(imported) if name.startswith(f"assets/crop_{job.id}_")
            ]
            total = len(pages) or 1
            if not pages and job.file_type == "pdf":
                try:
                    from pypdf import PdfReader

                    total = max(1, len(PdfReader(str(directory / key)).pages))
                except Exception:
                    print(f"Không đọc được số trang của tác vụ {job.id}.")
            job.preview_manifest = {"pages": pages, "figures": figures, "total": total}
            if job.status in {"PENDING", "PROCESSING"}:
                job.status = "FAILED"
                job.error_message = "Tác vụ bị gián đoạn khi chuyển môi trường. Hãy số hóa lại."
    print(f"Đã nhập {len(imported)} tệp vào bucket.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--import-storage", type=Path, metavar="DIRECTORY")
    args = parser.parse_args()
    init_db()
    with SessionLocal() as db:
        seed_database(db)
    if args.import_storage:
        import_storage(args.import_storage.resolve())
    print("Cơ sở dữ liệu Quesy đã sẵn sàng.")


if __name__ == "__main__":
    main()
