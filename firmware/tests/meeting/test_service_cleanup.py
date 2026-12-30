import asyncio
import struct
from unittest.mock import patch
import unittest
from test_service_agent import Fixture, Server


class CleanupTests(Fixture):
    def test_only_correlated_pending_authorize_can_lose_transport_ack(self):
        from meeting_service_transport import BleSession, RESPONSE, REQUEST
        session = BleSession(bytes(range(32)))
        session.security = object()
        session.loop = asyncio.new_event_loop()
        self.addCleanup(session.loop.close)
        async def handshake(*args):
            pass
        async def command(transport, security, frame):
            if frame == bytes([5]):
                raise ConnectionError('radio returned to Wi-Fi')
            return reply
        with patch('meeting_service_transport.send_frames', handshake), patch('meeting_service_transport.command', command):
            for op, status, nonce in [(2, 17, bytes(16)), (1, 17, bytes(16)), (2, 19, bytes(16)), (2, 17, bytes(range(16)))]:
                session.started = False
                packet = b'MSC1'+bytes([op])+bytes(REQUEST.size-5)
                reply = RESPONSE.pack(b'MSR1', status, bytes(16), nonce, bytes(16), 0, 0, bytes(32), 0)
                if op == 2 and status == 17 and nonce == bytes(16):
                    self.assertEqual(session(packet), reply)
                else:
                    with self.assertRaises((ConnectionError, ValueError)):
                        session(packet)

    def test_transport_reuses_session(self):
        from meeting_service_transport import BleSession
        calls = []
        session = BleSession(bytes(range(32)))
        session.transport = object()
        session.security = object()
        session.loop = asyncio.new_event_loop()
        self.addCleanup(session.loop.close)
        response = b'MSR1'+bytes(105)

        async def handshake(transport, security, packet):
            self.assertIs(security, session.security)
            calls.append(packet[:4])

        async def command(transport, security, frame):
            self.assertIs(security, session.security)
            calls.append(frame[0])
            return response if frame[0] == 4 else bytes(1)

        with patch('meeting_service_transport.send_frames', handshake), patch('meeting_service_transport.command', command):
            for packet in (b'MSC1'+bytes(208), b'MDC1'+bytes(201), b'MSC1'+bytes(208)):
                self.assertEqual(session(packet), response)
        self.assertEqual(calls, [b'MSC1', 4, 5, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5])

    def test_authenticated_commands(self):
        self.agent.bind(self.server, 'device')
        order = []
        def exchange(packet):
            if packet[:4] == b'MSC1':
                order.append('service-'+str(packet[4]))
                return self.device(packet)
            self.assertEqual(packet[:4], b'MDC1')
            self.assertEqual(len(packet), 205)
            op = packet[4]
            order.append(op)
            cursor = int.from_bytes(packet[97:101], 'little')
            reply = bytearray(109)
            reply[:5] = b'MSR1'+bytes([20 if cursor and op in (1, 4) else 19])
            reply[5:21] = packet[5:21]
            if op in (1, 2, 3):
                struct.pack_into('<IQQQ16s32sB', reply, 21, 7, 0, 1024, 0, b'A'*16, b'B'*32, 1)
                if op == 3:
                    self.assertEqual(packet[109:125], b'A'*16)
                    self.assertEqual(packet[141:173], b'B'*32)
            if op == 4:
                struct.pack_into('<I16s16s32s', reply, 21, 7, b'A'*16, b'C'*16, b'D'*32)
            if op in (5, 6):
                self.assertEqual(packet[125:141], b'C'*16)
                self.assertEqual(packet[141:173], b'D'*32)
                attempt = self.record()['attempts'][packet[173:189].hex()]
                self.assertIn((b'C'*16).hex(), attempt['jobs'])
                if op == 5:
                    self.assertFalse(attempt['authorized'])
                    self.assertEqual(packet[189:], self.device.history[-1][13])
                else:
                    self.assertEqual(self.record()['cleanup'][(b'C'*16).hex()]['receipt'], 'cancelled')
            return bytes(reply)
        self.agent.exchange = exchange
        self.assertEqual(self.agent.recordings()[0]['source'], 'unbound')
        self.agent.migrate('7', 'unbound', 1)
        self.agent.clear()
        def admin(path, body=None):
            if path.endswith('/revoke'):
                return dict(revoked=True, eventId=body['eventId'])
            return dict(body, operationId=path.split('/')[-1], state='cancelled')
        self.server.request = admin
        self.agent.cleanup(self.server)
        self.assertEqual(order, [1, 1, 2, 3, 4, 4, 'service-1', 5, 'service-2', 'service-5', 6])

    def test_cancel_outbox(self):
        self.agent.bind(self.server, 'device')
        task = dict(operationId='cancel-1', uploadId='upload-1', digest='ab'*32)
        self.agent.clear([task])
        self.assertIsNone(self.record()['active'])
        self.assertEqual(len(self.record()['cleanup']), 2)
        with self.assertRaises(TimeoutError):
            self.server.request = lambda *args: (_ for _ in ()).throw(TimeoutError())
            self.agent.cleanup(self.server, lambda *_: True)
        calls = []

        def admin(path, body=None):
            calls.append(path)
            if path.endswith('/revoke'):
                return dict(revoked=True, eventId=body['eventId'])
            return dict(body, operationId='cancel-1', state='cancelled')

        self.server.request = admin
        self.agent.cleanup(self.server, lambda *_: False)
        self.assertEqual(calls, ['/devices/device/revoke', '/admin/upload-cancellations/cancel-1'])
        self.agent.cleanup(self.server, lambda *_: True)
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(t['acked'] for t in self.record()['cleanup'].values()))

    def test_migrate(self):
        self.agent.bind(self.server, 'device')
        self.agent.recording = lambda _: dict(source='R0', digest='aa'*32)
        self.agent.approve = lambda decision: decision
        first = self.agent.migrate('r', 'R0', 1)
        self.assertEqual(first, self.agent.migrate('r', 'R0', 1))
        with self.assertRaises(ValueError):
            self.agent.migrate('r', 'R0', 2)
        with self.assertRaises(ValueError):
            self.agent.migrate('r', 'legacy', 1)


if __name__ == '__main__':
    unittest.main()
