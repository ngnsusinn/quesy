"""Copy a legacy Quesy SQLite snapshot into an empty MySQL database."""

import argparse
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from sqlalchemy import MetaData, create_engine, func, inspect, select

from backend.database import Base
from backend import models  # noqa: F401 - register all Quesy tables


def _sqlite_snapshot(source_path: Path, backup_path: Path) -> None:
    source_uri = source_path.resolve().as_uri() + "?mode=ro"
    # Exclusive creation prevents accidentally overwriting an earlier backup.
    backup_path.touch(exist_ok=False)
    try:
        with closing(sqlite3.connect(source_uri, uri=True)) as source, closing(sqlite3.connect(backup_path)) as backup:
            source.backup(backup)
            if backup.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise ValueError("SQLite snapshot failed its integrity check.")
            if backup.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("SQLite snapshot contains invalid foreign keys.")
    except Exception:
        backup_path.unlink(missing_ok=True)
        raise


def _count(connection, table) -> int:
    return connection.scalar(select(func.count()).select_from(table))


def copy_snapshot(source_path: Path, target, *, apply: bool) -> dict[str, int]:
    if target.dialect.name not in {"mysql", "mariadb"}:
        raise ValueError("The migration target must be MySQL or MariaDB.")
    source_uri = source_path.resolve().as_uri() + "?mode=ro"
    source_engine = create_engine("sqlite://", creator=lambda: sqlite3.connect(source_uri, uri=True))
    try:
        with source_engine.connect() as source:
            legacy = MetaData()
            legacy.reflect(bind=source)
            tables = [table for table in Base.metadata.sorted_tables if table.name in legacy.tables]
            if not {"questions", "users"}.issubset(legacy.tables):
                raise ValueError("The input file is missing core Quesy tables.")
            unknown_tables = set(legacy.tables) - set(Base.metadata.tables)
            if unknown_tables:
                raise ValueError(f"Unknown source tables: {', '.join(sorted(unknown_tables))}")
            counts = {table.name: _count(source, legacy.tables[table.name]) for table in tables}
            for table in tables:
                removed_columns = set(legacy.tables[table.name].columns.keys()) - set(table.columns.keys())
                if removed_columns:
                    raise ValueError(f"Unknown columns in {table.name}: {', '.join(sorted(removed_columns))}")

            if not apply:
                return counts
            with target.connect() as check:
                existing = set(inspect(check).get_table_names())
                if any(_count(check, table) for table in Base.metadata.sorted_tables if table.name in existing):
                    raise ValueError("The MySQL database already contains Quesy data. No records were copied.")
            Base.metadata.create_all(target)
            with target.begin() as destination:
                if any(_count(destination, table) for table in Base.metadata.sorted_tables):
                    raise ValueError("The MySQL database already contains Quesy data. No records were copied.")
                for table in tables:
                    legacy_table = legacy.tables[table.name]
                    parents = []
                    for batch in source.execute(select(legacy_table)).mappings().partitions(100):
                        rows = [dict(row) for row in batch]
                        if table.name == "questions":
                            for row in rows:
                                if row.get("parent_id"):
                                    parents.append((row["id"], row["parent_id"], row["updated_at"]))
                                    row["parent_id"] = None
                        destination.execute(table.insert(), rows)
                    for question_id, parent_id, updated_at in parents:
                        destination.execute(
                            table.update().where(table.c.id == question_id).values(parent_id=parent_id, updated_at=updated_at)
                        )
                    actual = _count(destination, table)
                    if actual != counts[table.name]:
                        raise ValueError(f"Row-count mismatch in {table.name}.")
            return counts
    finally:
        source_engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Legacy Quesy SQLite database or an existing SQLite snapshot")
    parser.add_argument("--apply", action="store_true", help="Copy to the empty MySQL database in DATABASE_URL")
    parser.add_argument("--backup", type=Path, help="Write a new local backup before migrating")
    args = parser.parse_args()
    if args.apply and not args.backup:
        parser.error("--apply requires --backup")
    if args.apply:
        _sqlite_snapshot(args.source, args.backup)
    target = create_engine(os.environ["DATABASE_URL"])
    try:
        counts = copy_snapshot(args.backup if args.apply else args.source, target, apply=args.apply)
    finally:
        target.dispose()
    for table, count in counts.items():
        print(f"{table}: {count}")
    print(f"{sum(counts.values())} rows {'copied' if args.apply else 'ready to copy'}")


if __name__ == "__main__":
    main()
