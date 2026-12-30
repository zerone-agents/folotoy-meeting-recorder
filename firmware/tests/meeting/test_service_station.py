import hashlib
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
from meeting_service_ledger import ServiceLedger
from meeting_service_station import enroll, read_proof, decode, rotation_exchange, acknowledge


MAC = '0123456789ab'
MANAGEMENT = bytes.fromhex('4d474d31'+MAC+'00'*6)
INSTALL = b'a'*16
MIGRATION = b'b'*16
LAYOUT = b'l'*32
ORIGIN = b'https://unit.test'
HASH = hashlib.sha256
DIGEST = HASH(b'MSL1'+HASH(ORIGIN).digest()+b'c'*32+b'k'*32+b't'*32).digest()


def proof(stage=2, generation=1, rotation=0, operation=bytes(16), fingerprint=bytes(32)):
    return struct.pack('<4sBBBB16s16s16sIIQQ32s32s32s32s32s16s32s201s101s32s',
                       b'MSP2', stage, rotation, 2 if rotation else 0, 1, INSTALL,
                       MIGRATION, MANAGEMENT, generation, 1, 1800000000,
                       1800000000 if rotation else 0, DIGEST, LAYOUT, b't'*32, b'k'*32,
                       b'p'*32, operation, fingerprint, ORIGIN, b'', b'c'*32)


class Session:
    def __init__(self, raw):
        self.raw = raw

    def __call__(self, packet):
        magic, op, page, nonce, management, generation, digest = struct.unpack('<4sBB16s16sI32s', packet)
        assert magic == b'MSE1' and management == MANAGEMENT
        status = 17
        if op in (2, 3):
            assert digest == HASH(self.raw).digest()
            status = 19 if op == 2 else 24
            reply = HASH(self.raw).digest()
            if op == 2:
                self.raw = proof(3)
        else:
            reply = self.raw[page*86:(page+1)*86]
        return struct.pack('<4sB16sBB86s', b'MSR1', status, nonce, page, 8, reply)


class USB:
    def __init__(self, raw):
        self.raw = raw
        self.nonce = b'n'*16
        self.topic = b'MUK1\n'

    def readline(self, limit):
        return self.topic

    def read(self, limit):
        result = self.nonce+self.raw
        assert len(result) == limit
        return result

    def write(self, data):
        assert len(data) == 129 and data[:48] == self.nonce+HASH(self.raw).digest()
        self.topic = b'MUR1\n'
        self.raw = proof(2, 2, 2, data[48:64], HASH(bytes.fromhex(data[65:].decode())).digest())
        return len(data)

    def flush(self):
        pass


class StationTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.ledger = ServiceLedger(Path(root.name)/'service')
        self.addCleanup(self.ledger.__exit__, None, None, None)

    def test_enroll(self):
        session = Session(proof())
        enroll(self.ledger, session, MAC, LAYOUT.hex(), 1)
        record = self.ledger.read(INSTALL.hex())
        self.assertEqual(record['state'], 'ready')
        self.assertEqual(record['active']['credentialId'], (b't'*32).hex())
        self.assertNotIn('deviceId', record['active'])
        enroll(self.ledger, session, MAC, LAYOUT.hex(), 1)

    def test_rotation(self):
        usb = USB(proof())
        keys, management = {}, {}
        installation = rotation_exchange(usb, self.ledger, MAC, LAYOUT.hex(), 1, keys)
        self.assertEqual(installation, INSTALL.hex())
        self.assertIn('rotating', self.ledger.read(installation))
        # Lost USB receipt and same operation after a reset.
        retry = USB(usb.raw)
        rotation_exchange(retry, self.ledger, MAC, LAYOUT.hex(), 1, keys)
        self.assertEqual(len(keys), 1)
        self.assertEqual(usb.raw, retry.raw)
        with self.assertRaises(ValueError):
            acknowledge(self.ledger, Session(usb.raw), MAC, LAYOUT.hex(), 1, installation, keys, management)
        acknowledge(self.ledger, Session(usb.raw), MAC, LAYOUT.hex(), 2, installation, keys, management)
        self.assertEqual(management[MANAGEMENT.hex()], next(iter(keys.values())))
        self.assertNotIn('rotating', self.ledger.read(installation))
        self.assertEqual(self.ledger.read(installation)['generation'], 2)

    def test_conflicts(self):
        with self.assertRaises(ValueError):
            enroll(self.ledger, Session(proof(3)), MAC, LAYOUT.hex(), 1)
        with self.assertRaises(ValueError):
            read_proof(Session(proof()), MAC, '01'*32, 1)
        with self.assertRaises(ValueError):
            decode(proof()[:-1]+b'x', MAC, LAYOUT.hex())
        with self.assertRaises(ValueError):
            read_proof(lambda b: bytes(109), MAC, LAYOUT.hex(), 1)


if __name__ == '__main__':
    unittest.main()
