import hashlib
import json
import shutil
from datetime import date, datetime
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from uuid import UUID, uuid4
from zipfile import ZIP_DEFLATED, ZipFile

from sqlalchemy import DateTime, create_engine, func, select

from backend.config import ASSETS_DIR, SERVERLESS, STORAGE_DIR, UPLOADS_DIR
from backend.database import Base
from backend.services.object_storage import object_store

BACKUP_DIR = STORAGE_DIR / "admin-backups"
FORMAT_VERSION = 1


def _json_value(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    raise TypeError(f"Unsupported backup value: {type(value).__name__}")


def _files(store=None):
    if store:
        return {
            f"files/{key}": (key, entry["Size"], entry["ETag"])
            for prefix in ("assets/", "uploads/", "job-pages/")
            for key, entry in store.objects(prefix)
        }
    files = {}
    for base in (ASSETS_DIR, UPLOADS_DIR):
        for path in base.rglob("*"):
            if not path.is_file() or path.is_symlink() or path.name == ".gitkeep":
                continue
            if not path.resolve().is_relative_to(base.resolve()):
                continue
            info = path.stat()
            name = f"files/{base.name}/{path.relative_to(base).as_posix()}"
            files[name] = (path, info.st_size, info.st_mtime_ns)
    return files


def _checksum(stream, copy_to=None):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(block)
        if copy_to is not None:
            copy_to.write(block)
    return digest.hexdigest()


def create_backup(bind):
    store = object_store() if SERVERLESS else None
    backup_id = str(uuid4())
    if store:
        with TemporaryDirectory(prefix="quesy-backup-") as work:
            target = Path(work) / f"{backup_id}.zip"
            result = _write_backup(bind, target, store)
            store.put_file(f"admin-backups/{target.name}", target)
            return result

    BACKUP_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    return _write_backup(bind, BACKUP_DIR / f"{backup_id}.zip")


def _write_backup(bind, target: Path, store=None):
    backup_id = target.stem
    temporary = target.with_suffix(".part")
    files = _files(store)
    counts = {}
    try:
        with ZipFile(temporary, "x", compression=ZIP_DEFLATED) as archive:
            with bind.connect() as connection:
                if connection.dialect.name == "sqlite":
                    connection.exec_driver_sql("BEGIN")
                else:
                    connection = connection.execution_options(isolation_level="REPEATABLE READ")
                for table in Base.metadata.sorted_tables:
                    count = 0
                    with archive.open(f"data/{table.name}.jsonl", "w", force_zip64=True) as data:
                        for row in connection.execute(select(table).execution_options(yield_per=500)).mappings():
                            line = json.dumps(dict(row), ensure_ascii=False, default=_json_value)
                            data.write((line + "\n").encode("utf-8"))
                            count += 1
                    counts[table.name] = count
                for name, (path, _, version) in files.items():
                    if store:
                        with store.open(path, version) as source, archive.open(name, "w", force_zip64=True) as out:
                            shutil.copyfileobj(source, out)
                    else:
                        archive.write(path, name)
                if files != _files(store):
                    raise ValueError("Tệp nguồn thay đổi trong lúc sao lưu. Hãy thử lại.")
        with ZipFile(temporary, "a", compression=ZIP_DEFLATED) as archive:
            checksums = {}
            for name in archive.namelist():
                with archive.open(name) as stream:
                    checksums[name] = _checksum(stream)
            archive.writestr("manifest.json", json.dumps({
                "version": FORMAT_VERSION, "id": backup_id, "counts": counts, "sha256": checksums,
            }))
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return {"id": backup_id, "tables": len(counts), "files": len(files), "bytes": target.stat().st_size}


def _backup_path(backup_id):
    return BACKUP_DIR / f"{UUID(backup_id)}.zip"


def remove_backup(backup_id):
    path = _backup_path(backup_id)
    if SERVERLESS:
        object_store().delete(f"admin-backups/{path.name}")
    else:
        path.unlink(missing_ok=True)


def list_backups():
    if SERVERLESS:
        return [
            {"id": PurePosixPath(key).stem, "bytes": item["Size"], "created": item["LastModified"].timestamp()}
            for key, item in object_store().objects("admin-backups/") if key.endswith(".zip")
        ]
    return [
        {"id": path.stem, "bytes": info.st_size, "created": info.st_mtime}
        for path in BACKUP_DIR.glob("*.zip")
        if not path.is_symlink() and (info := path.stat())
    ]


def rehearse_backup(backup_id):
    path = _backup_path(backup_id)
    if SERVERLESS:
        store = object_store()
        key = f"admin-backups/{path.name}"
        if not store.info(key):
            raise FileNotFoundError(backup_id)
        with TemporaryDirectory(prefix="quesy-backup-") as work:
            local = Path(work) / path.name
            store.download(key, local)
            return _rehearse_backup(local, backup_id)
    return _rehearse_backup(path, backup_id)


def _rehearse_backup(path: Path, backup_id: str):
    if not path.is_file() or path.is_symlink():
        raise FileNotFoundError(backup_id)
    with ZipFile(path) as archive, TemporaryDirectory(prefix="quesy-restore-") as work:
        manifest = json.loads(archive.read("manifest.json"))
        checksums = manifest["sha256"]
        counts = manifest["counts"]
        tables = {table.name for table in Base.metadata.sorted_tables}
        if (manifest["id"] != backup_id or manifest["version"] != FORMAT_VERSION or set(counts) != tables
                or set(archive.namelist()) != set(checksums) | {"manifest.json"}
                or len(archive.infolist()) != len(checksums) + 1):
            raise ValueError("Bản sao không tương thích.")
        data_files = {f"data/{table}.jsonl" for table in tables}
        if not data_files <= set(checksums):
            raise ValueError("Bản sao thiếu bảng dữ liệu.")
        staging_files = Path(work) / "files"
        for name, expected in checksums.items():
            with archive.open(name) as stream:
                if name in data_files:
                    actual = _checksum(stream)
                else:
                    parts = PurePosixPath(name).parts
                    if (len(parts) < 3 or parts[:2] not in {("files", "assets"), ("files", "uploads"), ("files", "job-pages")}
                            or any(part == ".." or ":" in part or chr(92) in part for part in parts)):
                        raise ValueError("Đường dẫn tệp trong bản sao không hợp lệ.")
                    target = staging_files.joinpath(*parts[1:])
                    if not target.resolve().is_relative_to(staging_files.resolve()):
                        raise ValueError("Đường dẫn tệp trong bản sao không hợp lệ.")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with target.open("xb") as restored:
                        actual = _checksum(stream, restored)
                if actual != expected:
                    raise ValueError("Mã kiểm tra tệp không khớp.")

        destination = create_engine(f"sqlite:///{(Path(work) / 'restore.db').as_posix()}")
        try:
            Base.metadata.create_all(destination)
            with destination.begin() as connection:
                connection.exec_driver_sql("PRAGMA foreign_keys=ON")
                connection.exec_driver_sql("PRAGMA defer_foreign_keys=ON")
                for table in Base.metadata.sorted_tables:
                    dates = [column.name for column in table.columns if isinstance(column.type, DateTime)]
                    batch = []
                    with archive.open(f"data/{table.name}.jsonl") as data:
                        for line in data:
                            row = json.loads(line)
                            for column in dates:
                                if row.get(column) is not None:
                                    row[column] = datetime.fromisoformat(row[column])
                            batch.append(row)
                            if len(batch) >= 500:
                                connection.execute(table.insert(), batch)
                                batch.clear()
                        if batch:
                            connection.execute(table.insert(), batch)
                    if connection.scalar(select(func.count()).select_from(table)) != counts[table.name]:
                        raise ValueError("Số dòng khôi phục không khớp.")
                if connection.exec_driver_sql("PRAGMA foreign_key_check").first():
                    raise ValueError("Dữ liệu phục hồi có liên kết không hợp lệ.")
        finally:
            destination.dispose()
    return {"id": backup_id, "tables": len(counts), "rows": sum(counts.values()),
            "files": len(checksums) - len(counts), "verified": True}
