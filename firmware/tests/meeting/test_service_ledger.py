import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
from meeting_service_ledger import ServiceLedger

INSTALL, MANAGEMENT, MIGRATION = '11'*16, '22'*16, '33'*16


class LedgerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'ledger'
        self.proof = dict(installation=INSTALL, management=MANAGEMENT, migration=MIGRATION,
                          generation=1, digest='44'*32, floor=100, stage='pending',
                          active=dict(origin='https://legacy.invalid', credentialId='55'*32))
        self.intent = dict(self.proof, operation='66'*16, fingerprint='77'*32, target=2)

    def test_rotate_pending(self):
        for stage in ('intent', 'pending', 'enrolling', 'registered'):
            with self.subTest(stage=stage), ServiceLedger(self.path.with_suffix('.'+stage)) as ledger:
                if stage in ('enrolling', 'registered'):
                    ledger.enroll(self.proof)
                intent = dict(self.intent, stage='pending' if stage == 'enrolling' else stage)
                ledger.begin_rotation(intent)
                ledger.rotate(INSTALL, MIGRATION, 1, intent)
                ledger.rotate(INSTALL, MIGRATION, 1, intent)
                with self.assertRaises(ValueError):
                    ledger.confirm_rotation(INSTALL, intent['operation'], 1)
                ledger.confirm_rotation(INSTALL, intent['operation'], 2)
                with self.assertRaises(ValueError):
                    ledger.enroll(self.proof)
                proof = dict(self.proof, generation=2, floor=101)
                ledger.enroll(dict(proof, stage='registered' if stage == 'registered' else 'pending'))
                ledger.enroll(dict(proof, stage='registered'))
                record = ledger.read(INSTALL)
                self.assertEqual((record['generation'], record['floor'], record['migration']),
                                 (2, 101, MIGRATION))
                self.assertEqual(record['state'], 'ready')
                self.assertIsNone(record['permit'])
                with self.assertRaises(ValueError):
                    ledger.enroll(dict(proof, stage='registered', floor=100))

    def test_usb_rotation_lost_receipt(self):
        from meeting_service_recovery import rotate_management
        pending = {}
        keys = {}
        calls = []

        def maintain(intent, key):
            calls.append(intent)
            if len(calls) == 1:
                raise TimeoutError
            return intent
        with ServiceLedger(self.path) as ledger:
            ledger.enroll(self.proof)
            with self.assertRaises(TimeoutError):
                rotate_management(ledger, self.proof, maintain, lambda *_: True, pending, keys)
            self.assertNotIn(MANAGEMENT, keys)
            rotate_management(ledger, self.proof, maintain, lambda *_: True, pending, keys)
            self.assertEqual(calls[0], calls[1])
            self.assertEqual(keys[MANAGEMENT], pending[calls[0]['operation']])
            self.assertNotIn(keys[MANAGEMENT].encode(), self.path.read_bytes())
            self.assertNotIn('rotating', ledger.read(INSTALL))

    def test_factory_registration_lost_response(self):
        from meeting_factory_init import records
        from meeting_service_recovery import register_management
        factory = self.path.with_suffix('.factory')
        mac = '0123456789ab'
        management = '4d474d31' + mac + '00'*6
        with records(factory) as db:
            with db:
                db.execute("INSERT INTO preparations VALUES (?,?,?,?,'new',NULL,NULL,NULL)",
                           (mac, 'a'*64, INSTALL, 'b'*64))
        calls = []

        def install_permit(proof, permit):
            calls.append(permit)
            return len(calls) > 1

        proof = dict(mac=mac, installation=INSTALL, management=management, generation=1, layout='a'*64)
        with ServiceLedger(self.path) as ledger:
            with self.assertRaises(ValueError):
                register_management(ledger, factory, proof, install_permit)
            register_management(ledger, factory, proof, install_permit)
            self.assertEqual(calls, [ledger.read(INSTALL)['permit']]*2)
            with self.assertRaises(ValueError):
                register_management(ledger, factory, dict(proof, layout='c'*64), install_permit)
        with ServiceLedger(self.path.with_suffix('.new')) as blank:
            with self.assertRaises(ValueError):
                register_management(blank, factory, proof, install_permit)

    def test_missing_ledger(self):
        with ServiceLedger(self.path) as ledger:
            with self.assertRaises(ValueError):
                ledger.enroll(dict(self.proof, stage='registered'))
            with self.assertRaises(ValueError):
                ledger.begin_rotation(dict(self.intent, stage='registered'))
            with self.assertRaises(ValueError):
                ledger.rotate(INSTALL, MIGRATION, 1, self.intent)

    def test_rotation_recovery(self):
        with ServiceLedger(self.path) as ledger:
            ledger.enroll(self.proof)
            ledger.begin_rotation(self.intent)
        with ServiceLedger(self.path) as ledger:
            with self.assertRaises(ValueError):
                ledger.rotate(INSTALL, MIGRATION, 1, dict(self.intent, fingerprint='88'*32))
            ledger.rotate(INSTALL, MIGRATION, 1, self.intent)
            self.assertEqual(ledger.read(INSTALL)['generation'], 2)
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
