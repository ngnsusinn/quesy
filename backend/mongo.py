"""PyMongo persistence for Quesy's existing document and relationship definitions."""

import re
from collections import defaultdict
from contextlib import contextmanager
from copy import deepcopy
from datetime import UTC, datetime
from functools import cache
from types import SimpleNamespace

from bson import Decimal128
from pymongo import UpdateOne
from pymongo.collation import Collation
from pymongo.errors import BulkWriteError, DuplicateKeyError, OperationFailure, PyMongoError
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern
from sqlalchemy import Boolean, DateTime, UniqueConstraint, inspect
from sqlalchemy.exc import IntegrityError, MultipleResultsFound, NoResultFound
from sqlalchemy.orm import attributes
from sqlalchemy.sql import operators
from sqlalchemy.sql.elements import BooleanClauseList, Grouping, Null, True_, False_

COLLATION = Collation('en', strength=1)
MAJORITY = WriteConcern('majority')
_COMPARE = {
    operators.ne: '$ne', operators.is_not: '$ne', operators.lt: '$lt',
    operators.le: '$lte', operators.gt: '$gt', operators.ge: '$gte',
    operators.in_op: '$in', operators.not_in_op: '$nin',
}


def encode(value):
    if isinstance(value, datetime):
        return value.isoformat(timespec='microseconds')
    if type(value) is int and not -(2**63) <= value < 2**63:
        return Decimal128(str(value))
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    return value


def decode(value):
    if isinstance(value, Decimal128):
        return int(value.to_decimal())
    if isinstance(value, dict):
        return {key: decode(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode(item) for item in value]
    return value


def sql_value(expression):
    if isinstance(expression, Null):
        return None
    if isinstance(expression, (True_, False_)):
        return isinstance(expression, True_)
    return expression.value


def like_pattern(value):
    return '^' + re.escape(value).replace('%', '.*').replace('_', '.') + '$'


def mongo_filter(expression):
    """Translate Quesy's field comparisons into server-side MongoDB predicates."""
    if isinstance(expression, Grouping):
        return mongo_filter(expression.element)
    if isinstance(expression, BooleanClauseList):
        key = '$or' if expression.operator is operators.or_ else '$and'
        return {key: [mongo_filter(clause) for clause in expression.clauses]}
    operation = expression.operator
    field = expression.left.key
    right = encode(sql_value(expression.right))
    if operation in (operators.eq, operators.is_):
        # The MySQL import kept TINYINT values. New documents use BSON booleans.
        return {field: {'$in': [right, int(right)]} if isinstance(right, bool) else {'$eq': right}}
    if operation in (operators.like_op, operators.ilike_op, operators.contains_op, operators.icontains_op):
        contains = operation in (operators.contains_op, operators.icontains_op)
        pattern = re.escape(right) if contains else like_pattern(right)
        flags = 'is' if operation in (operators.ilike_op, operators.icontains_op) else 's'
        return {field: {'$regex': pattern, '$options': flags}}
    if operation in _COMPARE:
        return {field: {_COMPARE[operation]: right}}
    raise TypeError(f'Unsupported MongoDB predicate: {operation.__name__}')


def combined_filter(expressions):
    filters = [mongo_filter(expression) for expression in expressions]
    if len(filters) == 1:
        return filters[0]
    return {'$and': filters} if filters else {}


def sort_key(column):
    if getattr(column, 'modifier', None) in (operators.asc_op, operators.desc_op):
        return column.element.key, -1 if column.modifier is operators.desc_op else 1
    return column.key, 1


@cache
def primary_keys(model):
    return tuple(column.key for column in inspect(model).primary_key)


def document_id(model, values):
    keys = primary_keys(model)
    return values[0] if len(keys) == 1 else dict(zip(keys, values, strict=True))


@cache
def relations(model):
    return inspect(model).relationships


def model_values(model, document):
    values = {}
    for column in inspect(model).columns:
        value = document.get(column.key)
        if value is not None and isinstance(column.type, DateTime) and isinstance(value, str):
            value = datetime.fromisoformat(value)
        if value is not None and isinstance(column.type, Boolean):
            value = bool(value)
        values[column.key] = decode(value)
    return values


@cache
def models_by_collection(base):
    return {mapper.local_table.name: mapper.class_ for mapper in base.registry.mappers}


def utc_now():
    return datetime.now(UTC).replace(tzinfo=None)


def persistence_conflict(error=None):
    return IntegrityError('MongoDB write conflict or invalid reference', None, error, hide_parameters=True)


class Query:
    def __init__(self, session, entities):
        self.session = session
        self.entities = entities
        first = entities[0]
        self.model = first if isinstance(first, type) else first.class_
        self.criteria = ()
        self.sort = ()
        self.skip = 0
        self.maximum = None

    def filter(self, *criteria):
        self.criteria += criteria
        return self

    def filter_by(self, **values):
        return self.filter(*(getattr(self.model, field) == value for field, value in values.items()))

    def order_by(self, *columns):
        self.sort += tuple(map(sort_key, columns))
        return self

    def offset(self, value):
        self.skip = value
        return self

    def limit(self, value):
        self.maximum = value
        return self

    def _rows(self, maximum=None):
        if self.maximum is not None:
            maximum = self.maximum if maximum is None else min(maximum, self.maximum)
        if maximum == 0:
            return
        fields = tuple(entity.key for entity in self.entities if not isinstance(entity, type))
        projection = dict.fromkeys(fields, 1) if fields else None
        cursor = self.session.collection(self.model).find(
            combined_filter(self.criteria), projection, sort=self.sort or None,
            skip=self.skip, limit=maximum or 0, collation=COLLATION, session=self.session.transaction,
        )
        for document in cursor:
            if fields:
                values = model_values(self.model, document)
                yield tuple(values[name] for name in fields)
            else:
                yield self.session.materialize(self.model, document)

    def __iter__(self):
        return self._rows()

    def all(self):
        return list(self)

    def first(self):
        return next(self._rows(1), None)

    def one(self):
        rows = list(self._rows(2))
        if not rows:
            raise NoResultFound()
        if len(rows) != 1:
            raise MultipleResultsFound()
        return rows[0]

    def scalar(self):
        row = self.first()
        return row[0] if isinstance(row, tuple) else row

    def count(self):
        return self.session.collection(self.model).count_documents(
            combined_filter(self.criteria), collation=COLLATION, session=self.session.transaction,
            **({'skip': self.skip} if self.skip else {}),
            **({'limit': self.maximum} if self.maximum else {}),
        ) if self.maximum != 0 else 0

    def delete(self):
        # Snapshot and validate references inside the same transaction as the deletes.
        self.session.begin_write()
        rows = self.all()
        self.session.delete_objects(rows)
        return len(rows)


class MongoSession:
    def __init__(self, database):
        self.database = database
        self.transaction = None
        self._objects = {}
        self._original = {}
        self._pending = {}
        self._removed = set()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def get_bind(self):
        return self.database

    def collection(self, model):
        return self.database[model.__tablename__]

    def query(self, *entities):
        return Query(self, entities)

    def aggregate(self, model, stages):
        return self.collection(model).aggregate(stages, collation=COLLATION, session=self.transaction)

    def begin_write(self):
        if self.transaction is None:
            self.transaction = self.database.client.start_session()
            self.transaction.start_transaction(read_concern=ReadConcern('snapshot'), write_concern=MAJORITY)
        return self.transaction

    @contextmanager
    def writing(self):
        try:
            yield self.begin_write()
        except (DuplicateKeyError, OperationFailure) as error:
            duplicate = isinstance(error, DuplicateKeyError) or (
                isinstance(error, BulkWriteError)
                and any(item.get('code') == 11000 for item in error.details.get('writeErrors', ()))
            )
            if duplicate or error.has_error_label('TransientTransactionError'):
                self.rollback()
                raise persistence_conflict(error) from error
            raise

    def lock(self, key):
        with self.writing() as transaction:
            self.database['_quesy_locks'].update_one(
                {'_id': key}, {'$inc': {'version': 1}}, upsert=True, session=transaction,
            )
        # Rows hydrated before acquiring the lock can be stale on a retry.
        self._objects.clear()

    def materialize(self, model, document, *, refresh=False):
        values = model_values(model, document)
        identity = tuple(values[key] for key in primary_keys(model))
        lookup = model, identity
        obj = self._objects.get(lookup)
        if obj is not None and not refresh:
            return obj
        obj = model() if obj is None else obj
        if refresh:
            for name in relations(model).keys():
                obj.__dict__.pop(name, None)
        for key, value in values.items():
            attributes.set_committed_value(obj, key, value)
        obj._mongo_session = self
        self._original[obj] = (deepcopy(values), document.get('_rev', 0))
        self._objects[lookup] = obj
        return obj

    def get(self, model, identity):
        identity = identity if isinstance(identity, tuple) else (identity,)
        cached = self._objects.get((model, identity))
        if cached is not None:
            return cached
        document = self.collection(model).find_one(
            {'_id': document_id(model, identity)}, session=self.transaction,
        )
        return self.materialize(model, document) if document is not None else None

    def refresh(self, obj):
        model = type(obj)
        identity = tuple(getattr(obj, key) for key in primary_keys(model))
        self._objects[(model, identity)] = obj
        document = self.collection(model).find_one(
            {'_id': document_id(model, identity)}, session=self.transaction,
        )
        if document is None:
            raise NoResultFound()
        self.materialize(model, document, refresh=True)

    def prefetch(self, objects, *paths):
        """Batch relationship reads used by list views, exam assembly and exports."""
        objects = list(dict.fromkeys(objects))
        if not objects:
            return
        for path in paths:
            name, _, remaining = path.partition('.')
            model = type(objects[0])
            relation = relations(model)[name]
            local, remote = relation.local_remote_pairs[0]
            missing = [obj for obj in objects if name not in obj.__dict__]
            if missing:
                keys = {getattr(obj, local.key) for obj in missing} - {None}
                target = relation.mapper.class_
                matches = defaultdict(list)
                needed = keys
                if not relation.uselist and primary_keys(target) == (remote.key,):
                    for value in keys:
                        cached = self._objects.get((target, (value,)))
                        if cached is not None:
                            matches[value].append(cached)
                    needed = keys - matches.keys()
                if needed:
                    query = self.query(target).filter(remote.in_(needed))
                    if relation.order_by:
                        query.order_by(*relation.order_by)
                    for child in query:
                        matches[getattr(child, remote.key)].append(child)
                for obj in missing:
                    found = matches.get(getattr(obj, local.key), [])
                    value = found if relation.uselist else next(iter(found), None)
                    attributes.set_committed_value(obj, name, value)
            if remaining:
                entries = [obj.__dict__[name] for obj in objects]
                children = [child for values in entries for child in values] if relation.uselist else entries
                self.prefetch((child for child in children if child is not None), remaining)

    def add(self, obj):
        obj._mongo_session = self
        if obj not in self._original:
            self._pending[obj] = None

    def add_all(self, objects):
        for obj in objects:
            self.add(obj)

    def _prepare(self, obj, visited):
        if obj in visited or obj in self._removed:
            return
        visited.add(obj)
        fields = inspect(type(obj)).columns
        for field in fields:
            if field.key not in obj.__dict__ and field.default is not None:
                default = field.default.arg
                setattr(obj, field.key, default(None) if callable(default) else default)
        for relation in relations(type(obj)):
            if relation.key not in obj.__dict__:
                continue
            history = inspect(obj).attrs[relation.key].history
            local, remote = relation.local_remote_pairs[0]
            for linked in history.added:
                if linked is None:
                    if not relation.uselist:
                        setattr(obj, local.key, None)
                    continue
                if relation.uselist:
                    setattr(linked, remote.key, getattr(obj, local.key))
                self.add(linked)
                self._prepare(linked, visited)
                if not relation.uselist:
                    setattr(obj, local.key, getattr(linked, remote.key))

    def _check_references(self, changes, transaction):
        references = defaultdict(set)
        for model, fields in changes:
            for key in inspect(model).local_table.foreign_keys:
                value = fields.get(key.parent.key)
                if value is not None:
                    references[key.column.table.name].add(value)
        for collection, identities in references.items():
            source = self.database[collection]
            selector = {'_id': {'$in': list(identities)}}
            # These collections have a delete path. Touch referenced rows to prevent
            # a concurrent delete from committing against an older snapshot.
            if collection in ('exam_matrices', 'questions', 'exam_variants'):
                count = source.update_many(selector, {'$inc': {'_refs': 1}}, session=transaction).matched_count
            else:
                count = source.count_documents(selector, session=transaction)
            if count != len(identities):
                raise persistence_conflict()

    def flush(self):
        visited = set()
        for obj in (*self._pending, *self._original):
            self._prepare(obj, visited)
        insertions = defaultdict(list)
        updates = defaultdict(list)
        tracked = []
        references = []
        for obj in visited:
            model = type(obj)
            values = {column.key: getattr(obj, column.key) for column in inspect(model).columns}
            identity = tuple(values[key] for key in primary_keys(model))
            stored_id = document_id(model, identity)
            original = self._original.get(obj)
            if original is None:
                changes = values
                version = 1
                insertions[model].append({'_id': stored_id, **encode(values), '_rev': version})
            else:
                before, revision = original
                changes = {key: value for key, value in values.items() if value != before[key]}
                if not changes:
                    continue
                if any(key in changes for key in primary_keys(model)):
                    raise persistence_conflict()
                if 'updated_at' in values and 'updated_at' not in changes:
                    values['updated_at'] = changes['updated_at'] = obj.updated_at = utc_now()
                version = revision + 1
                updates[model].append(UpdateOne(
                    {'_id': stored_id, '_rev': revision or {'$exists': False}},
                    {'$set': encode(changes), '$inc': {'_rev': 1}},
                ))
            for column in inspect(model).columns:
                if not column.nullable and values[column.key] is None:
                    raise persistence_conflict()
            references.append((model, changes))
            tracked.append((obj, identity, values, version))

        if not tracked:
            return
        with self.writing() as transaction:
            for model, documents in insertions.items():
                self.collection(model).insert_many(documents, session=transaction)
            for model, operations in updates.items():
                if self.collection(model).bulk_write(operations, session=transaction).matched_count != len(operations):
                    raise persistence_conflict()
            self._check_references(references, transaction)
        for obj, identity, values, version in tracked:
            self._objects[(type(obj), identity)] = obj
            self._original[obj] = deepcopy(values), version
            self._pending.pop(obj, None)
            for name, value in values.items():
                attributes.set_committed_value(obj, name, value)
            for relation in relations(type(obj)):
                if relation.key in obj.__dict__:
                    attributes.set_committed_value(obj, relation.key, obj.__dict__[relation.key])

    def update(self, model, *criteria, values):
        values = dict(values)
        if 'updated_at' in inspect(model).columns:
            values.setdefault('updated_at', utc_now())
        selector = combined_filter(criteria)
        with self.writing() as transaction:
            result = self.collection(model).update_many(
                selector, {'$set': encode(values), '$inc': {'_rev': 1}},
                collation=COLLATION, session=transaction,
            )
        # SQL-style conditional writes are used for claims and compare-and-set.
        # Subsequent reads should hydrate the new revision inside the transaction.
        for key in tuple(self._objects):
            if key[0] is model:
                self._objects.pop(key)
        return SimpleNamespace(rowcount=result.matched_count)

    def delete(self, obj):
        self.delete_objects([obj])

    def delete_objects(self, objects):
        groups = defaultdict(list)
        for obj in objects:
            groups[type(obj)].append(obj)
        for model, entries in groups.items():
            mapper = inspect(model)
            table = mapper.local_table
            pks = primary_keys(model)
            identities = [tuple(getattr(obj, key) for key in pks) for obj in entries]
            ids = [document_id(model, identity) for identity in identities]
            selector = {'_id': {'$in': ids}}
            with self.writing() as transaction:
                self.collection(model).delete_many(selector, session=transaction)
                for candidate in mapper.registry.mappers:
                    child = candidate.class_
                    for fk in candidate.local_table.foreign_keys:
                        if fk.column.table is not table:
                            continue
                        column = fk.parent.key
                        criteria = getattr(child, column).in_([getattr(obj, fk.column.key) for obj in entries])
                        dependency = next(
                            (relation for relation in mapper.relationships
                             if relation.uselist and relation.mapper is candidate
                             and relation.local_remote_pairs == [(fk.column, fk.parent)]), None,
                        )
                        if fk.ondelete == 'CASCADE' or (dependency and 'delete' in dependency.cascade):
                            self.query(child).filter(criteria).delete()
                        elif dependency and fk.parent.nullable:
                            self.update(child, criteria, values={column: None})
                        elif self.query(child).filter(criteria).first() is not None:
                            raise persistence_conflict()
            for identity, obj in zip(identities, entries, strict=True):
                self._objects.pop((model, identity), None)
                self._original.pop(obj, None)
                self._pending.pop(obj, None)
                self._removed.add(obj)
            for obj in self._original:
                for relation in relations(type(obj)):
                    if relation.mapper.class_ is model:
                        obj.__dict__.pop(relation.key, None)

    def commit(self):
        self.flush()
        if self.transaction is None:
            return
        with self.writing() as transaction:
            for attempt in range(3):
                try:
                    transaction.commit_transaction()
                    break
                except PyMongoError as error:
                    if attempt == 2 or not error.has_error_label('UnknownTransactionCommitResult'):
                        raise
        self.transaction.end_session()
        self.transaction = None

    def rollback(self):
        if self.transaction is not None:
            self.transaction.end_session()
            self.transaction = None
        self._objects.clear()
        self._original.clear()
        self._pending.clear()
        self._removed.clear()

    def close(self):
        self.rollback()


def initialize(database, base):
    """Build MongoDB indexes from Quesy's collection metadata."""
    database.command('ping')
    for table in base.metadata.sorted_tables:
        collection = database[table.name]
        for index in table.indexes:
            keys = [(column.key, 1) for column in index.columns]
            collection.create_index(keys, name=index.name, unique=index.unique, collation=COLLATION)
        for constraint in table.constraints:
            if isinstance(constraint, UniqueConstraint):
                keys = [(column.key, 1) for column in constraint.columns]
                collection.create_index(keys, unique=True, collation=COLLATION)
        if not table.indexes and not any(isinstance(item, UniqueConstraint) for item in table.constraints):
            database.command('create', table.name)
    database.command('create', '_quesy_locks')
    database['graded_submissions'].create_index([('session_id', 1)], collation=COLLATION)
    database['grading_sessions'].create_index([('master_exam_id', 1)], collation=COLLATION)
    for name, keys, unique in (
        ('students', [('classroom_id', 1), ('student_code', 1)], True),
        ('questions', [('status', 1), ('created_at', -1)], False),
        ('master_exams', [('owner_id', 1), ('created_at', -1)], False),
        ('wallet_topups', [('user_id', 1), ('created_at', -1), ('_id', -1)], False),
        ('wallet_entries', [('user_id', 1), ('created_at', -1), ('_id', -1)], False),
    ):
        database[name].create_index(keys, unique=unique, collation=COLLATION)
