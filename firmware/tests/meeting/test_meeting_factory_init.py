import hashlib
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parents[2] / 'tools'))
import meeting_factory_init as init


def table():
    rows = [(1, 2, 0x9000, 0x6000, b'nvs'), (1, 1, 0xf000, 0x1000, b'phy_init'),
            (0, 0, 0x10000, 0x300000, b'factory'), (1, 0x83, 0x310000, 0x4f0000, b'storage')]
    raw = b''.join(struct.pack('<HBBII16sI', 0x50aa, *r, 0) for r in rows)
    return (raw+b'\xeb\xeb'+b'\xff'*14+hashlib.md5(raw).digest()).ljust(3072, b'\xff')


mac, layout = '01'*6, init.layout_digest(table())
identity = f"{mac} {layout} {'02'*16} {'03'*16}"


class Port:
    def __init__(self, messages, change=False):
        self.messages = list(messages)
        self.change = change
        self.sent = []

    def readline(self, size):
        if not self.messages:
            raise OSError('unplugged')
        topic = self.messages.pop(0)
        text = identity if not self.change or topic != 'COMMIT' else identity[:-1]+'4'
        return f'MFI1 {topic} {text}\n'.encode()

    def write(self, message):
        self.sent.append(message.split()[1])
        return len(message)

    def flush(self):
        pass


class Factory(unittest.TestCase):
    def test_verified_once(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'ledger'
            port = Port(['BEGIN', 'P0', 'P1', 'OK', 'COMMIT', 'DONE'])
            install = init.exchange(port, path, mac, layout, '04'*32)
            self.assertEqual(install, '03'*16)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(ValueError):
                init.exchange(port, path, mac, layout, '04'*32)
            with self.assertRaises(ValueError):
                init.consume_permit(path, mac, install, '05'*16, 1, None)
            with init.records(path) as db, db:
                db.execute("UPDATE preparations SET stage='new'")
            class Ledger:
                def provision(self, *args):
                    self.provisioned = args
            ledger = Ledger()
            permit = init.consume_permit(path, mac, install, '05'*16, 1, ledger)
            self.assertEqual(ledger.provisioned, (install, '05'*16, 1, permit))
            with self.assertRaises(ValueError):
                init.consume_permit(path, mac, install, '05'*16, 1, ledger)

    def test_management_enrollment_and_restart(self):
        from meeting_service_ledger import ServiceLedger
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'ledger'
            install = init.exchange(Port(['BEGIN', 'OK', 'COMMIT', 'DONE']), path, mac, layout, '04'*32)
            with init.records(path) as db, db:
                db.execute("UPDATE preparations SET stage='new'")
            management = '4d474d31'+mac+'00'*6
            proof = dict(installation=install, mac=mac, layout=layout, management=management, generation=1)
            nonce = b'X'*16
            class Station:
                def __init__(self, messages):
                    self.messages = list(messages)
                    self.packets = []
                def readline(self, size):
                    if not self.messages:
                        raise OSError('disconnected')
                    return f'MMP1 {self.messages.pop(0)} {install} {nonce.hex()}\n'.encode()
                def write(self, data):
                    self.packets.append(data)
                    return len(data)
                def flush(self):
                    pass
            keys = {management:'a1'*32}
            with ServiceLedger(Path(d)/'service') as ledger:
                interrupted = Station(['KEY','PERMIT'])
                with self.assertRaises(OSError):
                    init.management_exchange(interrupted, path, proof, ledger, keys)
                station = Station(['KEY','PERMIT','DONE'])
                init.management_exchange(station, path, proof, ledger, keys)
                self.assertEqual(station.packets[:2], interrupted.packets)
                self.assertEqual(station.packets[1], nonce+bytes.fromhex(ledger.read(install)['permit']))
                self.assertEqual(station.packets[2], nonce)
            for management in (False, True):
                app = bytearray(256)
                app[0], app[12], app[23] = 0xe9, 5, 1
                app.extend(b'MMP1 %s %s' if management else b'MEETING_STORAGE_MOUNTED')
                app.extend(hashlib.sha256(app).digest())
                init.check_app(app, management)
                with self.assertRaises(ValueError):
                    init.check_app(app, not management)
                app[150] ^= 1
                with self.assertRaises(ValueError):
                    init.check_app(app, management)

    def test_app_only_verified_write(self):
        class Stub:
            FLASH_WRITE_SIZE = 256
            def __init__(self):
                self.mac = bytes.fromhex(mac)
                self.writes = []
                self.finished = False
                self.reset = False

            def connect(self):
                pass

            def read_mac(self):
                return self.mac

            def get_secure_boot_enabled(self):
                return False

            def get_flash_encryption_enabled(self):
                return False

            def run_stub(self):
                return self

            def flash_set_parameters(self, size):
                assert size == 0x800000

            def read_flash(self, offset, length):
                if offset == 0x8000:
                    return table().ljust(length, b'\xff')
                assert offset == 0x10000 and self.finished
                return b''.join(self.writes)[:length]

            def flash_begin(self, size, offset):
                assert offset == 0x10000
                return (size + 255) // 256

            def flash_block(self, block, seq):
                assert len(self.writes) == seq
                self.writes.append(block)

            def flash_finish(self, reboot):
                assert not reboot
                self.finished = True

            def hard_reset(self):
                self.reset = True

        stub = Stub()
        app = bytearray(256)
        app[0], app[12], app[23] = 0xe9, 5, 1
        app.extend(hashlib.sha256(app).digest())
        modules = {'esptool': SimpleNamespace(), 'esptool.targets': SimpleNamespace(),
                   'esptool.targets.esp32c3': SimpleNamespace(ESP32C3ROM=lambda _: stub),
                   'esptool.cmds': SimpleNamespace(detect_flash_size=lambda _: '8MB')}
        with patch.dict(sys.modules, modules):
            port = SimpleNamespace(reset_input_buffer=lambda: None)
            for wrong_mac, wrong_layout in (('02'*6, layout), (mac, 'a'*64)):
                with self.assertRaises(ValueError):
                    init.flash_app(port, wrong_mac, wrong_layout, app)
                self.assertEqual(stub.writes, [])
            init.flash_app(port, mac, layout, app)
            self.assertTrue(stub.finished and stub.reset)
            self.assertEqual(len(stub.writes), 2)

    def test_fail_closed(self):
        with self.assertRaises(ValueError):
            init.layout_digest(table()[:96]+b'\x00'*32+table()[128:])
        for port, chip in [(Port(['BEGIN']), '12'*6), (Port(['BEGIN', 'COMMIT']), mac),
                           (Port(['BEGIN', 'P0', 'P0']), mac), (Port(['BEGIN','OK','COMMIT'], True), mac),
                           (Port(['BEGIN','P0']), mac)]:
            with tempfile.TemporaryDirectory() as d:
                with self.assertRaises((ValueError, OSError)):
                    init.exchange(port, Path(d)/'ledger', chip, layout, '04'*32)
                self.assertNotIn(b'COMMIT', port.sent)


if __name__ == '__main__':
    unittest.main()
