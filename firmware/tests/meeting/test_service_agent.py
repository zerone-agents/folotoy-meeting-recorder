import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
from meeting_service_agent import ServiceAgent
from meeting_service_ledger import ServiceLedger
from meeting_service_transport import REQUEST, RESPONSE, decode, encode

INSTALL = '11'*16
MANAGEMENT = '22'*16


class Server:
    origin = 'https://target.invalid'
    puts = 0
    issued = None
    lose = False

    def capabilities(self):
        pass

    def candidate(self, device, token):
        return json.dumps(dict(origin=self.origin, deviceId=device, deviceToken=token)).encode()

    def request(self, path, body=None):
        if path.startswith('/admin/device-issuances/'):
            if body:
                self.puts += 1
                self.issued = dict(id=body['id'], revoked=False,
                                   credentialId=hashlib.sha256(body['token'].encode()).hexdigest())
                if self.lose:
                    raise TimeoutError
            return self.issued
        raise AssertionError(path)


class Device:
    def __init__(self):
        self.history = []
        self.status = {1: 17, 2: 19, 3: 22, 4: 20, 5: 24}

    def __call__(self, packet):
        request = REQUEST.unpack_from(packet)
        self.history.append(request)
        magic, kind, action, authorized, reserved, installation, attempt, management_generation, \
            seq, generation, baseline, target, issue, nonce, challenge, permit, utc, management = request
        assert magic == b'MSC1' and installation.hex() == INSTALL and management.hex() == MANAGEMENT
        status = self.status[kind]
        if status is None:
            raise TimeoutError
        if kind == 2:
            assert challenge == b'C'*16 and nonce == self.history[-2][13] and authorized
            if action != 4:
                assert hashlib.sha256(packet[212:]).digest() == target
        committed = status == 19 or (kind == 5 and self.status[self.history[-2][1]] == 19)
        if kind == 5 and getattr(self, 'stale_ack', False):
            committed = False
        return RESPONSE.pack(b'MSR1', status, attempt, nonce, b'C'*16, seq,
                             generation+committed, target if committed else baseline,
                             100 if generation or committed else 0)


class Fixture(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'ledger'
        self.ledger = ServiceLedger(self.path)
        self.addCleanup(self.ledger.__exit__)
        self.ledger.provision(INSTALL, MANAGEMENT, 1, '33'*16)
        self.server = Server()
        self.device = Device()
        self.keys = {}
        self.agent = ServiceAgent(self.ledger, INSTALL, self.device, self.keys)

    def record(self):
        return self.ledger.read(INSTALL)


class CapabilityTests(unittest.TestCase):
    def test_unsupported_service_is_distinct_from_auth_failure(self):
        from unittest.mock import Mock
        from urllib.error import HTTPError
        from meeting_service_server import ServiceServer, ServiceUpgradeRequired
        server = object.__new__(ServiceServer)
        server.origin, server.admin, server.opener = Server.origin, 'test', Mock()
        for code, expected in [(404, ServiceUpgradeRequired), (401, RuntimeError)]:
            server.opener.open.side_effect = HTTPError(server.origin, code, '', {}, None)
            with self.assertRaises(expected) as raised:
                server.capabilities()
            self.assertIs(type(raised.exception), expected)
        server.request = Mock(return_value={'identity': True})
        with self.assertRaises(ServiceUpgradeRequired):
            server.capabilities()


class AgentTests(Fixture):
    def test_resume_22(self):
        self.device.status[1] = None
        with self.assertRaises(TimeoutError):
            self.agent.bind(self.server, 'device')
        op = next(iter(self.record()['attempts']))
        self.assertEqual(self.agent.resume(op)['status'], 20)
        self.assertEqual([r[1] for r in self.device.history], [1, 3, 4, 5])
        self.assertFalse(self.device.history[2][3])
        self.assertEqual(self.record()['sequence'], 1)
        self.assertTrue(self.record()['permit'])

    def test_prepare_reply_lost(self):
        self.device.status.update({1: None, 3: 17})
        with self.assertRaises(TimeoutError):
            self.agent.bind(self.server, 'device')
        op = self.record()['pending']
        self.assertEqual(self.agent.resume(op)['status'], 20)
        self.assertEqual([r[1] for r in self.device.history], [1, 3, 4, 5])

    def test_stop_23(self):
        self.device.status.update({2: None, 4: 23})
        with self.assertRaises(TimeoutError):
            self.agent.bind(self.server, 'device')
        op = next(iter(self.record()['attempts']))
        self.assertEqual(self.agent.resume(op)['status'], 23)
        self.assertTrue(self.device.history[-1][3])
        self.assertEqual(self.agent.resume(op)['status'], 23)
        self.assertEqual([r[1] for r in self.device.history], [1, 2, 3, 4])

    def test_issue_once(self):
        self.server.lose = True
        with self.assertRaises(TimeoutError):
            self.agent.bind(self.server, 'device')
        self.server.lose = False
        self.device.status[2] = 20
        self.agent.bind(self.server, 'device')
        self.device.status[2] = 19
        self.agent.bind(self.server, 'device')
        self.assertEqual(self.server.puts, 1)
        first, second = [r for r in self.device.history if r[1] == 1]
        self.assertNotEqual(first[6], second[6])
        self.assertEqual(first[12], second[12])
        self.assertNotIn(next(iter(self.keys.values())).encode(), self.path.read_bytes())
        self.assertIsNone(self.record()['permit'])
        self.assertEqual(self.record()['service'], 1)

    def test_lost_ack(self):
        self.device.status[5] = None
        with self.assertRaises(TimeoutError):
            self.agent.bind(self.server, 'device')
        op = next(iter(self.record()['attempts']))
        self.assertEqual(self.record()['service'], 1)
        self.device.status.update({3: 19, 5: 24})
        with ServiceLedger(self.path) as reopened:
            agent = ServiceAgent(reopened, INSTALL, self.device, {})
            self.assertEqual(agent.resume(op)['status'], 19)
        self.assertEqual([r[1] for r in self.device.history], [1, 2, 5, 3, 5])

    def test_stale_ack(self):
        self.device.stale_ack = True
        self.assertEqual(self.agent.bind(self.server, 'device')['status'], 23)
        self.assertEqual(self.record()['state'], 'maintenance')
        self.assertTrue(self.record()['pending'])

    def test_time_proof(self):
        try:
            from cryptography.hazmat.primitives import hashes, serialization
            from cryptography.hazmat.primitives.asymmetric import ec
        except ImportError:
            self.skipTest('cryptography required by the provisioning client')
        from meeting_service_server import verify_time
        key = ec.generate_private_key(ec.SECP256R1())
        point = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        now = 1800000000
        signer = dict(origin=self.server.origin, publicKey=point.hex(), keyId=hashlib.sha256(point).hexdigest())
        nonce = bytes(range(32))
        message = b'MTP1'+nonce+hashlib.sha256(self.server.origin.encode()).digest()+now.to_bytes(8, 'big')
        proof = dict(keyId=signer['keyId'], message=message.hex(),
                     signature=key.sign(message, ec.ECDSA(hashes.SHA256())).hex())
        verify_time(self.server.origin, signer, nonce, proof, now+60)
        for host, challenge, clock in [(self.server.origin, nonce, now+61),
                                       (self.server.origin, bytes(32), now),
                                       ('https://other.invalid', nonce, now)]:
            with self.assertRaises(ValueError):
                verify_time(host, signer, challenge, proof, clock)

    def test_wire(self):
        # Same sparse vector as test_service_txn.c:test_wire.
        def field(value, size=16):
            return bytes([value]) + bytes(size-1)
        attempt = dict(installation=field(1).hex(), management=field(2).hex(), id=field(2).hex(),
                       action=1, authorized=True, generation=1, sequence=1, service=0,
                       digest=bytes(32).hex(), target=field(8, 32).hex(), issue=field(5).hex(),
                       permit=field(3).hex(), utc=9)
        packet = encode(2, attempt, field(4), field(7), bytes([8]))
        expected = bytearray(213)
        expected[:7] = b'MSC1\x02\x01\x01'
        for index, value in [(8, 1), (24, 2), (40, 1), (44, 1), (92, 8), (124, 5),
                             (140, 4), (156, 7), (172, 3), (188, 9), (196, 2), (212, 8)]:
            expected[index] = value
        self.assertEqual(packet, expected)
        response = bytearray(109)
        response[:6] = b'MSR1\x13\x02'
        response[21], response[53], response[61], response[101] = 4, 1, 1, 10
        self.assertEqual(decode(packet, response)['floor'], 10)

    def test_cross_device(self):
        self.assertEqual((REQUEST.size, RESPONSE.size), (212, 109))
        request = REQUEST.pack(b'MSC1', 1, 1, 0, 0, bytes(16), b'A'*16, 1, 1, 0, bytes(32),
                               b'T'*32, b'I'*16, b'N'*16, bytes(16), b'P'*16, 1, b'M'*16)
        for attempt, nonce, seq in [(b'B'*16, b'N'*16, 1), (b'A'*16, b'O'*16, 1), (b'A'*16, b'N'*16, 2)]:
            with self.assertRaises(ValueError):
                decode(request, RESPONSE.pack(b'MSR1', 17, attempt, nonce, b'C'*16, seq, 0, bytes(32), 0))


if __name__ == '__main__':
    unittest.main()
