"""Host checkpoints for an authorized USB station. No serial writes or flashing here.

The station owns exclusive access, drains BLE and verifies hardware readback before
returning from each callback. Never derive a fresh permit from a missing device slot.
"""
import hashlib
import re
import secrets

from meeting_factory_init import consume_permit, records
from meeting_service_ledger import require
from meeting_service_server import Keychain


def register_management(ledger, factory, proof, install_permit):
    """Call after USB verifies chip, layout, install.id and installed management identity."""
    mac, install, management = proof['mac'], proof['installation'], proof['management']
    require(re.fullmatch('[a-f0-9]{12}', mac) and int(mac, 16) and
            management == '4d474d31' + mac + '00'*6 and proof['generation'] == 1)
    with records(factory) as db:
        row = db.execute('SELECT stage,management,generation,permit FROM preparations '
                         'WHERE mac=? AND installation=? AND layout=?',
                         (mac, install, proof['layout'])).fetchone()
    require(row)
    if row[0] != 'registered':
        consume_permit(factory, mac, install, management, 1, ledger)
    with ledger.locked():
        record = ledger.read(install)
        require(record and record['management'] == management and record['generation'] == 1
                and record['permit'] and not record.get('pending') and not record['sequence'])
        if row[0] == 'registered':
            require(row[1:] == (management, 1, record['permit']))
        require(install_permit(proof, record['permit']) is True, 'USB permit readback pending')


def rotate_management(ledger, proof, maintain, confirm, pending_keys=None, management_keys=None):
    """Resume an exact USB rotation. maintain must compare g/g+1 and return verified intent.

    confirm authenticates a new session using the candidate key and checks
    the matching operation, migration and target generation on the device.
    """
    pending_keys = Keychain() if pending_keys is None else pending_keys
    management_keys = Keychain(management=True) if management_keys is None else management_keys
    installation = proof['installation']
    record = ledger.read(installation)
    if record and record.get('rotating'):
        operation = record['rotating']
        intent = record['rotations'][operation]
        require(all(intent[key] == proof[key] for key in
                    ('management', 'installation', 'migration', 'digest', 'active')) and
                proof['generation'] in (intent['generation'], intent['target']) and
                proof['floor'] >= intent['floor'])
        key = pending_keys[operation]
        require(hashlib.sha256(bytes.fromhex(key)).hexdigest() == intent['fingerprint'])
    else:
        operation = secrets.token_hex(16)
        key = secrets.token_hex(32)
        pending_keys[operation] = key
        require(pending_keys[operation] == key)
        intent = dict(proof, operation=operation, target=proof['generation']+1,
                      fingerprint=hashlib.sha256(bytes.fromhex(key)).hexdigest())
        ledger.begin_rotation(intent)
    receipt = maintain(dict(intent), key)
    ledger.rotate(installation, intent['migration'], intent['generation'], receipt)
    require(confirm(dict(intent), key) is True, 'new management session verification pending')
    management_keys[intent['management']] = key
    require(management_keys[intent['management']] == key)
    ledger.confirm_rotation(installation, operation, intent['target'])
