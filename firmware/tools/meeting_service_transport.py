"""MSC1 over the management Security 2 connection. Keep preparation and execution together."""
import asyncio
import struct
from meeting_config_frames import frames
from meeting_provision import SERVICE_UUID, command, load_idf_modules, send_frames, unique_setup_discovery
from meeting_service_ledger import require
from meeting_service_destination import COMMAND

REQUEST = struct.Struct('<4sBBBB16s16sIQQ32s32s16s16s16s16sQ16s')
RESPONSE = struct.Struct('<4sB16s16s16sQQ32sQ')


def encode(op, attempt, nonce, challenge=bytes(16), payload=b''):
    require(len(payload) <= 5080 and (not payload or op == 2))
    raw = bytes.fromhex
    return REQUEST.pack(b'MSC1', op, attempt['action'], attempt['authorized'], 0,
                        raw(attempt['installation']), raw(attempt['id']), attempt['generation'],
                        attempt['sequence'], attempt['service'], raw(attempt['digest']),
                        raw(attempt['target']), raw(attempt['issue'] or '00'*16), nonce, challenge,
                        raw(attempt['permit'] or '00'*16), attempt['utc'], raw(attempt['management'])) + payload


def decode(packet, reply):
    require(len(reply) == RESPONSE.size, 'service management unsupported or malformed response')
    request = REQUEST.unpack_from(packet)
    magic, status, attempt, nonce, challenge, sequence, generation, digest, floor = RESPONSE.unpack(reply)
    require(magic == b'MSR1' and status in (17, 19, 20, 22, 23, 24) and
            (attempt, nonce, sequence) == (request[6], request[13], request[8]))
    return dict(status=status, challenge=challenge, service=generation, digest=digest.hex(), floor=floor)


class BleSession:
    """One synchronous Agent operation per context, with bounded scan, transfer and disconnect."""

    def __init__(self, secret, name='PASSPORT-SETUP'):
        require(isinstance(secret, bytes) and len(secret) == 32 and any(secret))
        self.secret = secret
        self.name = name
        self.transport = None
        self.started = False

    async def _connect(self):
        import bleak
        from meeting_wifi_agent_transport import _scan_lock
        security, transport = load_idf_modules()
        self.security = security.Security2(1, 'meeting', self.secret.hex(), False)
        self.transport = transport.Transport_BLE(SERVICE_UUID, {'prov-session': 'ff51', 'meeting-config': 'ff52'})
        async with _scan_lock:
            scanner = bleak.BleakScanner
            original = scanner.discover
            found = await original(timeout=3, return_adv=True)
            # The STA trial temporarily owns the radio. Only absence is retryable.
            if not any(SERVICE_UUID in (u.lower() for u in adv.service_uuids)
                       for _, adv in found.values()):
                raise TimeoutError('configuration radio has not returned')
            selected = unique_setup_discovery(found, self.name, allow_stale_cache=True)

            async def discover(*args, **kwargs):
                require(kwargs.get('return_adv'))
                return selected

            scanner.discover = discover
            try:
                await self.transport.connect(self.name)
            finally:
                scanner.discover = original

    async def _exchange(self, packet):
        async def send(data):
            return await command(self.transport, self.security, data)

        if not self.started:
            await send_frames(self.transport, self.security, packet)
            self.started = True
        else:
            for frame in frames(packet):
                require(await send(frame) == b'\x00', 'management frame rejected')
        while True:
            response = await send(b'\x04')
            if response != b'\x00':
                require(len(response) == RESPONSE.size, 'device requires a service firmware upgrade')
                try:
                    ack = await send(b'\x05')
                except Exception as error:
                    # The device switches to STA as soon as it receives this
                    # ACK. CoreBluetooth may lose the final GATT read. Only
                    # a correlated pending AUTHORIZE can resume by query.
                    if packet[:5] != b'MSC1\x02' or decode(packet, response)['status'] != 17:
                        raise
                    if not isinstance(error, OSError):
                        from bleak.exc import BleakError
                        if not isinstance(error, BleakError):
                            raise
                    return response
                require(ack == b'\x00', 'response frame ACK failed')
                return response
            await asyncio.sleep(0.2)

    def __call__(self, packet):
        require((packet[:4] == b'MSC1' and REQUEST.size <= len(packet) <= REQUEST.size + 5080) or
                (packet[:4] == b'MDC1' and len(packet) == COMMAND.size))
        return self.loop.run_until_complete(asyncio.wait_for(self._exchange(packet), 60))

    def __enter__(self):
        self.loop = asyncio.new_event_loop()
        try:
            self.loop.run_until_complete(asyncio.wait_for(self._connect(), 15))
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        try:
            if self.transport:
                self.loop.run_until_complete(asyncio.wait_for(self.transport.disconnect(), 5))
        finally:
            self.loop.close()
