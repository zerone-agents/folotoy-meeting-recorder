"""Private, non-secret service receipts. The caller authenticates all device proofs."""
import fcntl
import json
import os
import re
import sqlite3
import stat
from contextlib import contextmanager

from meeting_revocation_outbox import ID, HASH, ORIGIN


def require(condition, reason='conflicting service evidence; USB verification required'):
    if not condition:
        raise ValueError(reason)


def identifier(value):
    require(isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value) and int(value, 16))
    return value


def binding(value):
    require(set(value) <= {'origin', 'credentialId', 'deviceId'} and
            ORIGIN.fullmatch(value['origin']) and HASH.fullmatch(value['credentialId']) and
            ('deviceId' not in value or ID.fullmatch(value['deviceId'])))
    return value


def initial(installation, management, generation, permit):
    require(type(generation) is int and 0 < generation < 2**32)
    return dict(installation=identifier(installation), management=identifier(management),
                generation=generation, permit=permit, migration=None, state='ready',
                sequence=0, service=0, digest='00'*32, floor=0, active=None,
                rotations={}, attempts={}, issues={}, cleanup={}, migrations={})


class ServiceLedger:
    """Serialize the whole exchange, committing checkpoints independently before each send."""

    def __init__(self, path):
        self.fd = os.open(os.fspath(path) + '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(self.fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                    info.st_nlink == 1 and not info.st_mode & 0o077, 'private ledger file required')
            with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'rb') as file:
                info = os.fstat(file.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                        info.st_nlink == 1 and not info.st_mode & 0o077, 'private ledger file required')
            self.db = sqlite3.connect(path)
            self.db.execute('PRAGMA synchronous=FULL')
            self.db.execute('PRAGMA fullfsync=ON')
            self.db.execute('CREATE TABLE IF NOT EXISTS service('
                            'installation TEXT PRIMARY KEY, management TEXT UNIQUE, '
                            'migration TEXT UNIQUE, data TEXT NOT NULL)')
        except BaseException:
            os.close(self.fd)
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.db.close()
        os.close(self.fd)

    @contextmanager
    def locked(self):
        fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            fcntl.flock(self.fd, fcntl.LOCK_UN)

    def read(self, installation):
        row = self.db.execute('SELECT data FROM service WHERE installation=?',
                              (identifier(installation),)).fetchone()
        return json.loads(row[0]) if row else None

    def checkpoint(self, record):
        """Call only under locked(). Never store tokens, private keys or raw wire payloads."""
        with self.db:
            self.db.execute('INSERT INTO service VALUES(?,?,?,?) ON CONFLICT(installation) '
                            'DO UPDATE SET data=excluded.data WHERE management=excluded.management '
                            'AND migration IS excluded.migration',
                            (record['installation'], record['management'], record['migration'],
                             json.dumps(record, separators=(',', ':'))))
        require(self.read(record['installation']) == record)

    def provision(self, installation, management, generation, permit):
        """Only after the USB initializer has verified a fresh installation and its permit."""
        with self.locked():
            record = initial(installation, management, generation, identifier(permit))
            require(self.read(installation) in (None, record))
            self.checkpoint(record)

    def _legacy(self, proof):
        key = identifier(proof['installation'])
        migration = identifier(proof['migration'])
        require(HASH.fullmatch(proof['digest']) and type(proof['floor']) is int and proof['floor'] > 0)
        active = binding(proof['active'])
        record = self.read(key)
        if record is None:
            require(proof['stage'] in ('intent', 'pending'))
            record = initial(key, proof['management'], proof['generation'], None)
            record.update(migration=migration, digest=proof['digest'], service=1,
                          active=active, state='intent')
        require(record['migration'] == migration and record['management'] == proof['management']
                and record['generation'] == proof['generation'] and record['service'] == 1
                and record['digest'] == proof['digest'] and proof['floor'] >= record['floor']
                and active == record['active'])
        record['floor'] = proof['floor']
        return record

    def enroll(self, proof):
        with self.locked():
            record = self._legacy(proof)
            require(not record.get('rotating'))
            if proof['stage'] == 'pending':
                require(record['state'] in ('intent', 'enrolling'))
                record['state'] = 'enrolling'
            else:
                require(proof['stage'] == 'registered' and record['state'] in ('enrolling', 'ready'))
                record['state'] = 'ready'
            self.checkpoint(record)

    def begin_rotation(self, intent):
        """USB checkpoint after saving and reading back the new key in the OS credential store."""
        with self.locked():
            require(set(intent) == {'installation', 'migration', 'management', 'generation', 'digest',
                                    'floor', 'stage', 'active', 'target', 'operation', 'fingerprint'})
            operation = identifier(intent['operation'])
            record = self._legacy(intent)
            require(intent['stage'] in ('intent', 'pending', 'registered') and
                    (record['state'] == 'intent' or intent['stage'] != 'intent') and
                    (record['state'] != 'ready' or intent['stage'] == 'registered'))
            require(intent['generation'] + 1 == intent['target'] < 2**32 and
                    HASH.fullmatch(intent['fingerprint']) and record.get('rotating') in (None, operation))
            require(record['rotations'].get(operation, intent) == intent)
            record['rotating'] = operation
            record['rotations'][operation] = intent
            self.checkpoint(record)

    def rotate(self, installation_id: str, migration_id: str, expected: int, receipt: dict) -> None:
        """Accept the exact USB readback once; a lost local response never increments twice."""
        with self.locked():
            record = self.read(installation_id)
            require(record and record['migration'] == migration_id and
                    receipt['generation'] == expected and record['generation'] in (expected, expected+1)
                    and record.get('rotating') == receipt['operation']
                    and record['rotations'][receipt['operation']] == receipt)
            record['generation'] = expected + 1
            self.checkpoint(record)

    def confirm_rotation(self, installation, operation, generation):
        with self.locked():
            record = self.read(installation)
            require(record and record['generation'] == generation and
                    record.get('rotating', operation) == operation and
                    record['rotations'].get(operation, {}).get('target') == generation)
            record.pop('rotating', None)
            self.checkpoint(record)
