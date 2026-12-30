"""Single live USB preparation session for an explicitly authorized blank ESP32-C3.

Start after the factory station writes the bootloader, table and isolated
initializer in the authorized erase session. This tool never erases a chip,
never retries formatting and restores only the verified recorder app region.
"""
import argparse
import hashlib
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import subprocess
import struct
import time
from contextlib import contextmanager

from meeting_device_export import verify_table


def require(condition):
    if not condition:
        raise ValueError('USB preparation evidence missing or inconsistent')


def layout_digest(table):
    require(len(table) in (3072, 4096))
    verify_table(table.ljust(4096, b'\xff'))
    rows = [(1, 2, 0x9000, 0x6000, b'nvs'), (1, 1, 0xf000, 0x1000, b'phy_init'),
            (0, 0, 0x10000, 0x300000, b'factory'), (1, 0x83, 0x310000, 0x4f0000, b'storage')]
    for i, row in enumerate(rows):
        require(table[32*i:32*i+32] == struct.pack('<HBBII16sI', 0x50aa, *row, 0))
    require(table[128:130] == b'\xeb\xeb')
    return hashlib.sha256(table[:3072]).hexdigest()


@contextmanager
def records(path):
    with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'rb') as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
                and not st.st_mode & 0o077)
    db = sqlite3.connect(path)
    try:
        db.execute('PRAGMA synchronous=FULL')
        db.execute('PRAGMA fullfsync=ON')
        db.execute('CREATE TABLE IF NOT EXISTS preparations('
                   'mac TEXT PRIMARY KEY, layout TEXT, installation TEXT UNIQUE, app TEXT, '
                   'stage TEXT, management TEXT, generation INTEGER, permit TEXT)')
        yield db
    finally:
        db.close()


def consume_permit(path, mac, installation, management, generation, ledger):
    """Use only after USB management verifies chip, install.id and management readback."""
    require(re.fullmatch('[0-9a-f]{32}', management) and int(management, 16) and
            type(generation) is int and 0 < generation < 2**32)
    with records(path) as db:
        db.execute('BEGIN IMMEDIATE')
        item = db.execute('SELECT stage,management,generation,permit FROM preparations '
                          'WHERE mac=? AND installation=?', (mac, installation)).fetchone()
        require(item is not None)
        if item[0] == 'new':
            permit = secrets.token_hex(16)
            db.execute("UPDATE preparations SET stage='assigned',management=?,generation=?,permit=? "
                       "WHERE mac=?", (management, generation, permit, mac))
        else:
            require(item[:3] == ('assigned', management, generation))
            permit = item[3]
        db.commit()
        ledger.provision(installation, management, generation, permit)
        with db:
            db.execute("UPDATE preparations SET stage='registered' WHERE mac=? AND stage='assigned'", (mac,))
        return permit


def exchange(port, path, mac, layout, app_hash):
    """Do not echo COMMIT until the exact operation is durably reserved."""
    require(re.fullmatch('[0-9a-f]{12}', mac) and int(mac, 16))
    expected, identity, seq = 'BEGIN', None, 0
    deadline = time.monotonic() + 110
    with records(path) as db:
        require(not db.execute('SELECT 1 FROM preparations WHERE mac=?', (mac,)).fetchone())
        while time.monotonic() < deadline:
            line = port.readline(160)
            if not line.startswith(b'MFI1 '):
                continue
            require(line.endswith(b'\n'))
            _, topic, chip, digest, nonce, install = line[:-1].decode('ascii').split(' ')
            require(chip == mac and digest == layout)
            if identity is None:
                require(all(re.fullmatch('[0-9a-f]{32}', v) and int(v, 16) for v in (nonce, install)))
                identity = (nonce, install)
            require(identity == (nonce, install))
            if expected == 'POLL' and topic == 'P' + str(seq):
                seq += 1
            elif expected == 'POLL' and topic == 'OK':
                expected = 'COMMIT'
            else:
                require(topic == expected)
                if topic == 'BEGIN':
                    expected = 'POLL'
                elif topic == 'COMMIT':
                    with db:
                        db.execute("INSERT INTO preparations VALUES (?,?,?,?,'intent',NULL,NULL,NULL)",
                                   (mac, layout, install, app_hash))
                    expected = 'DONE'
                elif topic == 'DONE':
                    with db:
                        require(db.execute("UPDATE preparations SET stage='verified' WHERE mac=? "
                                           "AND stage='intent'", (mac,)).rowcount == 1)
                else:
                    raise ValueError('unexpected initialization message')
            require(port.write(line) == len(line))
            port.flush()
            if topic == 'DONE':
                return install
    raise TimeoutError('USB preparation did not complete')


def check_image(app):
    require(256 < len(app) <= 0x300000 and app[0] == 0xe9 and app[12:14] == b'\x05\0')
    require(app[23] == 1 and hashlib.sha256(app[:-32]).digest() == app[-32:])


def check_app(app, management=False):
    check_image(app)
    require((b'MMP1 %s %s' in app) == management)
    if not management:
        require(b'MEETING_STORAGE_MOUNTED' in app)


def flash_app(port, mac, layout, app):
    """Pin the chip and partition table on the exact handle used for writing."""
    from esptool.targets.esp32c3 import ESP32C3ROM
    from esptool.cmds import detect_flash_size
    check_image(app)
    rom = ESP32C3ROM(port)
    rom.connect()
    require(bytes(rom.read_mac()).hex() == mac)
    require(not rom.get_secure_boot_enabled() and not rom.get_flash_encryption_enabled())
    stub = rom.run_stub()
    require(detect_flash_size(stub) == '8MB')
    stub.flash_set_parameters(0x800000)
    require(layout_digest(stub.read_flash(0x8000, 4096)) == layout)
    size = stub.FLASH_WRITE_SIZE
    require(0 < size <= 0x4000 and 0x300000 % size == 0)
    blocks = stub.flash_begin(len(app), 0x10000)
    require(blocks == (len(app) + size - 1) // size)
    for i in range(blocks):
        stub.flash_block(app[i*size:(i+1)*size].ljust(size, b'\xff'), i)
    stub.flash_finish(reboot=False)
    require(stub.read_flash(0x10000, len(app)) == app)
    port.reset_input_buffer()
    stub.hard_reset()
    port.timeout = 1


def restore_app(port, path, mac, layout, app):
    check_app(app)
    with records(path) as db:
        row = db.execute("SELECT stage FROM preparations WHERE mac=? AND layout=? AND app=?",
                         (mac, layout, hashlib.sha256(app).hexdigest())).fetchone()
        require(row and row[0] in ('verified', 'new', 'assigned', 'registered'))
        flash_app(port, mac, layout, app)
        until = time.monotonic() + 25
        while time.monotonic() < until:
            if b'MEETING_STORAGE_MOUNTED' in port.readline(512):
                if row[0] == 'verified':
                    with db:
                        require(db.execute("UPDATE preparations SET stage='new' WHERE mac=? AND stage='verified'",
                                           (mac,)).rowcount == 1)
                return
        raise TimeoutError('normal recorder mount not verified')


def management_exchange(port, path, proof, ledger, keychain):
    from meeting_service_recovery import register_management

    def wait(topic, expected=None):
        until = time.monotonic() + 65
        while time.monotonic() < until:
            line = port.readline(150)
            if not line.startswith(b'MMP1 '):
                continue
            _, op, installation, nonce = line.decode('ascii').strip().split(' ')
            require(op == topic and installation == proof['installation'] and
                    re.fullmatch('[0-9a-f]{32}', nonce) and int(nonce, 16))
            require(expected is None or bytes.fromhex(nonce) == expected)
            return bytes.fromhex(nonce)
        raise TimeoutError('management USB operation incomplete')

    def send(data):
        require(port.write(data) == len(data))
        port.flush()

    nonce = wait('KEY')
    key = proof['management']
    try:
        secret = keychain[key]
    except subprocess.CalledProcessError as error:
        if error.returncode != 44:  # macOS errSecItemNotFound
            raise
        secret = secrets.token_hex(32)
        keychain[key] = secret
    require(re.fullmatch('[0-9a-f]{64}', secret) and int(secret, 16) and keychain[key] == secret)
    send(nonce + secret.encode('ascii'))
    wait('PERMIT', nonce)

    def install_permit(_, permit):
        send(nonce + bytes.fromhex(permit))
        wait('DONE', nonce)
        send(nonce)
        return True

    register_management(ledger, path, proof, install_permit)


def provision_management(port, path, mac, layout, app, maintenance, ledger_path):
    from meeting_service_ledger import ServiceLedger
    from meeting_service_server import Keychain
    check_app(maintenance, management=True)
    with records(path) as db:
        row = db.execute("SELECT installation,stage FROM preparations WHERE mac=? AND layout=? AND app=?",
                         (mac, layout, hashlib.sha256(app).hexdigest())).fetchone()
    require(row and row[1] in ('new', 'assigned', 'registered'))
    proof = dict(mac=mac, installation=row[0], management='4d474d31'+mac+'00'*6, generation=1, layout=layout)
    with ServiceLedger(ledger_path) as ledger:
        current = ledger.read(row[0])
        if row[1] == 'registered':
            require(current and current['permit'] and not current.get('pending') and not current['sequence'])
        flash_app(port, mac, layout, maintenance)
        management_exchange(port, path, proof, ledger, Keychain(management=True))


def main():
    import serial
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', required=True)
    parser.add_argument('--authorized-mac', required=True, help='12 lower-case hex digits of the approved blank unit')
    parser.add_argument('--partition-table', type=Path, required=True)
    parser.add_argument('--recorder-app', type=Path, required=True)
    parser.add_argument('--ledger', type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--restore-only', action='store_true')
    mode.add_argument('--provision-app', type=Path, help='experimental USB install image for this MAC')
    parser.add_argument('--service-ledger', type=Path)
    args = parser.parse_args()
    app = args.recorder_app.read_bytes()
    check_app(app)
    require(bool(args.provision_app) == bool(args.service_ledger))
    layout = layout_digest(args.partition_table.read_bytes())
    with serial.Serial(args.port, 115200, timeout=1, write_timeout=1, exclusive=True) as port:
        if args.provision_app:
            provision_management(port, args.ledger, args.authorized_mac, layout, app,
                                 args.provision_app.read_bytes(), args.service_ledger)
        elif not args.restore_only:
            exchange(port, args.ledger, args.authorized_mac, layout, hashlib.sha256(app).hexdigest())
        restore_app(port, args.ledger, args.authorized_mac, layout, app)


if __name__ == '__main__':
    main()
