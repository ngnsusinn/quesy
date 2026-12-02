"""Compare the 123host snapshot with Atlas before switching production traffic.

PyMySQL is needed only for this legacy maintenance command. Supply the source
DATABASE_URL (and optional DATABASE_SSL_CA_PEM) and the destination MONGODB_URI.
"""

import argparse
import hashlib
import json
import os
import ssl

from bson import BSON
from pymongo import DeleteOne, InsertOne, ReplaceOne
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern
from sqlalchemy import create_engine, inspect

from backend.database import get_database
from backend.mongo import encode


def checksum(documents):
    parts = sorted(hashlib.sha256(BSON.encode(doc)).digest() for doc in documents)
    return hashlib.sha256(b''.join(parts)).hexdigest()


def read_mysql():
    connect_args = {'connect_timeout': 8, 'read_timeout': 30}
    if certificates := os.getenv('DATABASE_SSL_CA_PEM'):
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.load_verify_locations(cadata=certificates)
        tls.check_hostname = os.getenv('DATABASE_SSL_VERIFY_IDENTITY', 'true').lower() != 'false'
        connect_args['ssl'] = tls
    engine = create_engine(os.environ['DATABASE_URL'], connect_args=connect_args, hide_parameters=True)
    try:
        with engine.connect() as source:
            source.exec_driver_sql('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            source.exec_driver_sql('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
            timestamp = source.exec_driver_sql('SELECT UTC_TIMESTAMP(6)').scalar_one()
            tables = source.exec_driver_sql(
                'SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES '
                'WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME'
            ).all()
            schema = inspect(source)
            data = {}
            for table, storage in tables:
                if storage != 'InnoDB':
                    raise ValueError(f'Unsupported source table: {table}')
                types = source.exec_driver_sql(
                    'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS '
                    'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = %s', (table,),
                ).all()
                json_fields = {name for name, kind in types if kind == 'json'}
                primary = schema.get_pk_constraint(table)['constrained_columns']
                if not primary:
                    raise ValueError(f'Missing primary key: {table}')
                quoted = schema.bind.dialect.identifier_preparer.quote_identifier(table)
                rows = source.exec_driver_sql(f'SELECT * FROM {quoted}').mappings()
                records = []
                for row in rows:
                    identity = row[primary[0]] if len(primary) == 1 else {name: row[name] for name in primary}
                    document = {'_id': identity}
                    for name, value in row.items():
                        if name not in json_fields:
                            document[name] = value
                        elif value is not None:
                            document[name] = json.loads(value)
                    records.append(encode(document))
                data[table] = records
            return timestamp.isoformat(timespec='microseconds') + 'Z', data
    finally:
        engine.dispose()


def by_id(documents):
    return {BSON.encode({'_id': row['_id']}): row for row in documents}


def compare(destination, source, session):
    state = destination['_mysql_schema'].find_one({'_id': '_snapshot'}, session=session)
    if not state or set(source) != set(state['sha256_bson']):
        raise ValueError('Missing import manifest or changed MySQL table inventory.')
    plans, current_checksums, target_checksums = {}, {}, {}
    for name, rows in source.items():
        previous = list(destination[name].find({}, session=session))
        current_checksums[name] = checksum(previous)
        target_checksums[name] = checksum(rows)
        old, new = by_id(previous), by_id(rows)
        added = [InsertOne(new[key]) for key in new.keys() - old.keys()]
        replaced = [ReplaceOne({'_id': new[key]['_id']}, new[key]) for key in new.keys() & old.keys()
                    if BSON.encode(old[key]) != BSON.encode(new[key])]
        deleted = [DeleteOne({'_id': old[key]['_id']}) for key in old.keys() - new.keys()]
        if added or replaced or deleted:
            plans[name] = (added, replaced, deleted)
    return state, plans, current_checksums, target_checksums


def check(apply=False, *, source_only=False):
    captured, source = read_mysql()
    destination = get_database()
    print(f'Source snapshot {captured}: {len(source)} tables, {sum(map(len, source.values()))} rows.')
    if source_only:
        state = destination['_mysql_schema'].find_one({'_id': '_snapshot'})
        if not state or state['sha256_bson'] != {name: checksum(rows) for name, rows in source.items()}:
            raise ValueError('MySQL changed after the recorded Atlas snapshot.')
        print('MySQL matches the recorded Atlas snapshot.')
        return
    with destination.client.start_session(snapshot=True) as session:
        state, plans, current, expected = compare(destination, source, session)
    if not plans:
        print('Atlas matches MySQL.')
        return
    for name, (added, replaced, deleted) in plans.items():
        print(f'{name}: +{len(added)} ~{len(replaced)} -{len(deleted)}')
    if not apply:
        raise ValueError('MySQL and Atlas differ. Reconcile before enabling Atlas writes.')
    if current != state['sha256_bson']:
        raise ValueError('Atlas has changed since import. Resolve differences before applying a MySQL sync.')
    if any(deleted for _, _, deleted in plans.values()):
        raise ValueError('MySQL no longer has rows present in Atlas. Archive or reconcile them before retrying.')

    def apply_transaction(session):
        marker = destination['_mysql_schema'].update_one(
            {'_id': '_snapshot', 'sha256_bson': state['sha256_bson']},
            {'$set': {'sha256_bson': expected, 'last_mysql_sync_utc': captured,
                      'row_counts': {name: len(rows) for name, rows in source.items()}}},
            session=session,
        )
        if marker.matched_count != 1:
            raise ValueError('The migration manifest changed during reconciliation.')
        for name, (added, replaced, _) in plans.items():
            if checksum(destination[name].find({}, session=session)) != current[name]:
                raise ValueError(f'Atlas changed while reconciling {name}.')
            destination[name].bulk_write(added + replaced, session=session)

    with destination.client.start_session() as session:
        session.with_transaction(apply_transaction, read_concern=ReadConcern('snapshot'),
                                 write_concern=WriteConcern('majority'))
    check()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply', action='store_true', help='Apply source inserts and updates before Atlas goes live.')
    mode.add_argument('--source-only', action='store_true', help='Check for late MySQL writes after switching traffic.')
    args = parser.parse_args()
    check(args.apply, source_only=args.source_only)


if __name__ == '__main__':
    main()
