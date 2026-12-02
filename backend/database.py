import os
import re
import ssl

from sqlalchemy import create_engine, event, inspect
from sqlalchemy.schema import CreateColumn
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import declarative_base, sessionmaker

from backend.config import SERVERLESS, settings

def create_quesy_engine(database_url: str, *, test_database: bool = False) -> Engine:
    if not database_url:
        raise RuntimeError("Cần cấu hình DATABASE_URL trỏ tới cơ sở dữ liệu MySQL.")
    url = make_url(database_url)
    if test_database and url.get_backend_name() == "sqlite":
        test_engine = create_engine(url, connect_args={"check_same_thread": False})

        @event.listens_for(test_engine, "connect")
        def enable_foreign_keys(dbapi_connection, _):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

        return test_engine
    if url.get_backend_name() not in {"mysql", "mariadb"}:
        raise RuntimeError("DATABASE_URL phải sử dụng MySQL hoặc MariaDB.")

    url = url.set(drivername="mysql+pymysql").update_query_dict({"charset": "utf8mb4"})
    connect_args = {"connect_timeout": 8, "read_timeout": 30, "write_timeout": 30}
    if settings.DATABASE_SSL_CA_PEM and not test_database:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.check_hostname = settings.DATABASE_SSL_VERIFY_IDENTITY
        tls.load_verify_locations(cadata=settings.DATABASE_SSL_CA_PEM)
        connect_args["ssl"] = tls
    pool_limits = {"pool_size": 3, "max_overflow": 3, "pool_timeout": 10} if SERVERLESS else {}
    mysql_engine = create_engine(
        url, connect_args=connect_args, pool_pre_ping=True, pool_recycle=240, hide_parameters=True, **pool_limits,
    )

    @event.listens_for(mysql_engine, "connect")
    def enable_strict_sql(dbapi_connection, _):
        with dbapi_connection.cursor() as cursor:
            cursor.execute(
                "SET SESSION sql_mode = IF(FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode), "
                "@@SESSION.sql_mode, CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES'))"
            )

    return mysql_engine


test_database_url = os.getenv("QUESY_TEST_DATABASE_URL") if settings.ENVIRONMENT == "test" else None
engine = create_quesy_engine(test_database_url or settings.DATABASE_URL, test_database=bool(test_database_url))


# Session Factory
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# Declarative Base for ORM Models
MYSQL_TABLE_OPTIONS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"}


class Model:
    __table_args__ = MYSQL_TABLE_OPTIONS


Base = declarative_base(cls=Model)


def get_db():
    """Dependency for obtaining a database session in FastAPI routers."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db(bind: Engine = engine):
    """Create the schema and add owner references to legacy MySQL tables."""
    from backend.models import AIDigitizeJob  # also registers all models
    Base.metadata.create_all(bind=bind)
    with bind.begin() as connection:
        schema = inspect(connection)
        job_columns = {column["name"] for column in schema.get_columns("ai_digitize_jobs")}
        for name in ("pipeline_mode", "progress_percent", "progress_stage",
                     "execution_token", "execution_until", "preview_manifest"):
            if name not in job_columns:
                column = AIDigitizeJob.__table__.c[name]
                definition = CreateColumn(column).compile(dialect=bind.dialect)
                connection.exec_driver_sql(f"ALTER TABLE ai_digitize_jobs ADD COLUMN {definition}")

        if bind.dialect.name not in {"mysql", "mariadb"}:
            return
        for table in ("exam_matrices", "master_exams", "ai_digitize_jobs"):
            if "owner_id" in {col["name"] for col in schema.get_columns(table)}:
                continue
            users_id = connection.exec_driver_sql(
                "SHOW FULL COLUMNS FROM users WHERE Field = 'id'"
            ).mappings().one()
            collation = users_id["Collation"]
            if not collation or not re.fullmatch(r"[a-zA-Z0-9_]+", collation):
                raise RuntimeError("Không thể xác định collation cho khóa users.id.")
            connection.exec_driver_sql(
                f"ALTER TABLE {table} ADD COLUMN owner_id VARCHAR(36) COLLATE {collation} NULL, "
                f"ADD INDEX ix_{table}_owner_id (owner_id), "
                f"ADD CONSTRAINT fk_{table}_owner_id FOREIGN KEY (owner_id) REFERENCES users (id)"
            )

