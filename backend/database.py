import os
from contextlib import contextmanager
from functools import cache

import certifi
from pymongo import MongoClient
from sqlalchemy.orm import declarative_base

from backend.config import SERVERLESS, settings
from backend.mongo import MAJORITY, MongoSession, initialize, relations


class Model:
    def __getattribute__(self, name):
        if not name.startswith('_'):
            values = object.__getattribute__(self, '__dict__')
            session = values.get('_mongo_session')
            if session is not None and name not in values and name in relations(type(self)):
                session.prefetch([self], name)
        return super().__getattribute__(name)


Base = declarative_base(cls=Model)


@cache
def get_database():
    if settings.ENVIRONMENT == 'test':
        uri = os.getenv('QUESY_TEST_MONGODB_URI', 'mongodb://127.0.0.1:27117/?directConnection=true')
        name = os.getenv('QUESY_TEST_MONGODB_DATABASE', 'quesy_test')
        if not name.startswith('quesy_test'):
            raise RuntimeError('Tên database kiểm thử phải bắt đầu bằng quesy_test.')
    else:
        uri, name = settings.MONGODB_URI, settings.MONGODB_DATABASE
    if not uri:
        raise RuntimeError('Cần cấu hình MONGODB_URI để kết nối MongoDB.')
    client = MongoClient(
        uri, appname='Quesy', serverSelectionTimeoutMS=5000, timeoutMS=15000,
        maxPoolSize=10 if SERVERLESS else 50,
        **({'tlsCAFile': certifi.where()} if uri.startswith('mongodb+srv://') else {}),
    )
    return client.get_database(name, write_concern=MAJORITY)


class SessionFactory:
    def __call__(self):
        return MongoSession(get_database())

    @contextmanager
    def begin(self):
        with self() as db:
            yield db
            db.commit()


SessionLocal = SessionFactory()


def get_db():
    with SessionLocal() as db:
        yield db


def init_db(database=None):
    from backend import models  # register collection metadata

    initialize(get_database() if database is None else database, Base)
