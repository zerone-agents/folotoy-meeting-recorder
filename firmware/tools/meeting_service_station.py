"""Enroll an authenticated legacy recorder, or rotate its management key over authorized USB."""
import argparse
import asyncio
import hashlib
from pathlib import Path
import re
import secrets
import struct
import time

from meeting_factory_init import check_app, check_image, flash_app
from meeting_service_ledger import ServiceLedger, binding, identifier, require
from meeting_service_server import Keychain
from meeting_service_transport import BleSession

PROOF = struct.Struct('<4sBBBB16s16s16sIIQQ32s32s32s32s32s16s32s201s101s32s')
PACKET = struct.Struct('<4sBB16s16sI32s')
REPLY = struct.Struct('<4sB16sBB86s')
STAGES = ('', 'intent', 'pending', 'registered')


def sha(data):
    return hashlib.sha256(data).digest()


def management(mac):
    require(re.fullmatch('[0-9a-f]{12}', mac) and int(mac, 16))
    return '4d474d31' + mac + '00'*6


def text(field):
    data, sep, tail = field.partition(b'\0')
    require(sep and not any(tail))
    return data.decode('ascii')


def decode(raw, mac, layout):
    require(len(raw) == PROOF.size)
    (magic, stage, rotation, prior_stage, version, install, migration, identity, generation,
     original, floor, prior_floor, digest, hardware, credential, anchor, pending,
     operation, fingerprint, origin, device, ca) = PROOF.unpack(raw)
    require(magic == b'MSP2' and 1 <= stage <= 3 and version in (1, 2) and rotation <= 3 and
            identity.hex() == management(mac) and hardware.hex() == layout and
            0 < original <= generation and 1735689600 <= floor <= 4102444800 and
            all(map(any, (ca, credential, anchor, pending, hardware))))
    if rotation:
        require(1 <= prior_stage <= stage and 0 < prior_floor <= floor and any(operation) and any(fingerprint))
    else:
        require(not prior_stage and not prior_floor and not any(operation+fingerprint))
    origin, device = text(origin), text(device)
    require(bool(device) == (version == 2) and
            sha(b'MSL1'+sha(origin.encode())+ca+anchor+credential) == digest)
    active = dict(origin=origin, credentialId=credential.hex())
    if device:
        active['deviceId'] = device
    proof = dict(installation=identifier(install.hex()), migration=identifier(migration.hex()),
                 management=identity.hex(), generation=generation, digest=digest.hex(),
                 floor=floor, stage=STAGES[stage], active=binding(active))
    evidence = dict(original=original, layout=layout, pending=pending.hex(), anchor=anchor.hex())
    return proof, evidence, dict(state=rotation, operation=operation.hex(), fingerprint=fingerprint.hex(),
                                 stage=STAGES[prior_stage], floor=prior_floor)


class EnrollmentSession(BleSession):
    def __call__(self, packet):
        require(len(packet) == PACKET.size and packet[:4] == b'MSE1')
        return self.loop.run_until_complete(asyncio.wait_for(self._exchange(packet), 60))


def exchange(send, op, page, nonce, mac, generation, digest=bytes(32)):
    request = PACKET.pack(b'MSE1', op, page, nonce, bytes.fromhex(management(mac)), generation, digest)
    raw = send(request)
    require(len(raw) == REPLY.size)
    magic, status, echo, index, pages, chunk = REPLY.unpack(raw)
    require((magic, status, echo, index, pages) ==
            (b'MSR1', {1: 17, 4: 17, 2: 19, 3: 24}[op], nonce, page, 8))
    if op in (2, 3):
        require(chunk[:32] == digest)
    return chunk


def read_proof(send, mac, layout, generation, begin=False):
    nonce = secrets.token_bytes(16)
    raw = b''.join(exchange(send, 4 if begin and not page else 1, page, nonce, mac, generation)
                   for page in range(8))
    require(not any(raw[PROOF.size:]))
    raw = raw[:PROOF.size]
    proof, evidence, rotation = decode(raw, mac, layout)
    require(proof['generation'] == generation)
    return proof, evidence, rotation, nonce, sha(raw)


def pin(ledger, proof, evidence):
    with ledger.locked():
        record = ledger.read(proof['installation'])
        require(record and record['migration'] == proof['migration'] and
                record['migrations'].get(proof['migration'], evidence) == evidence)
        record['migrations'][proof['migration']] = evidence
        ledger.checkpoint(record)


def enroll(ledger, send, mac, layout, generation):
    history = ledger.db.execute('SELECT installation FROM service WHERE management=?',
                                (management(mac),)).fetchone()
    proof, evidence, rotation, nonce, digest = read_proof(send, mac, layout, generation, begin=not history)
    require(not history or history[0] == proof['installation'])
    require(rotation['state'] in (0, 3))
    old = ledger.read(proof['installation'])
    if old:
        require(old['migrations'].get(proof['migration'], evidence) == evidence)
    ledger.enroll(proof)
    pin(ledger, proof, evidence)
    if proof['stage'] == 'pending':
        exchange(send, 2, 0, nonce, mac, generation, digest)
        result, seen, _, _, _ = read_proof(send, mac, layout, generation)
        require(result == dict(proof, stage='registered', floor=result['floor']) and
                result['floor'] >= proof['floor'] and evidence == seen)
        ledger.enroll(result)
    return proof['installation']


def receive(port, topic):
    deadline = time.monotonic()+60
    while time.monotonic() < deadline:
        if port.readline(256) == topic+b'\n':
            data = bytearray()
            while len(data) < PROOF.size+16 and time.monotonic() < deadline:
                data.extend(port.read(PROOF.size+16-len(data)))
            require(len(data) == PROOF.size+16 and any(data[:16]))
            return bytes(data[:16]), bytes(data[16:])
    raise TimeoutError('USB rotation receipt unavailable')


def rotation_exchange(port, ledger, mac, layout, generation, keys):
    nonce, raw = receive(port, b'MUK1')
    proof, evidence, rotation = decode(raw, mac, layout)
    record = ledger.read(proof['installation'])
    if record:
        require(record['migrations'].get(proof['migration'], evidence) == evidence)
    if record and record.get('rotating'):
        operation = record['rotating']
        intent = record['rotations'][operation]
        require(not record.get('pending'))
        require(intent['generation'] == generation and proof['generation'] in (generation, generation+1)
                and proof['floor'] >= intent['floor'] and all(proof[k] == intent[k] for k in
                ('installation', 'migration', 'management', 'digest', 'active')))
        key = keys[operation]
        require(sha(bytes.fromhex(key)).hex() == intent['fingerprint'])
        if rotation['state'] in (1, 2) or proof['generation'] == generation+1:
            require(operation == rotation['operation'] and intent['fingerprint'] == rotation['fingerprint'])
    else:
        require(not record or (not record.get('pending') and not record['sequence']))
        require(proof['generation'] == generation and rotation['state'] in (0, 3) and
                (proof['stage'] != 'registered' or record))
        operation = secrets.token_hex(16)
        key = secrets.token_hex(32)
        keys[operation] = key
        require(keys[operation] == key)
        intent = dict(proof, operation=operation, fingerprint=sha(bytes.fromhex(key)).hex(),
                      target=generation+1)
        ledger.begin_rotation(intent)
    pin(ledger, proof, evidence)
    require(re.fullmatch('[0-9a-f]{64}', key))
    packet = nonce+sha(raw)+bytes.fromhex(operation)+bytes([bool(record)])+key.encode('ascii')
    require(port.write(packet) == len(packet))
    port.flush()
    echo, raw = receive(port, b'MUR1')
    result, seen, updated = decode(raw, mac, layout)
    require(echo == nonce and evidence == seen and result['generation'] == generation+1 and
            result['floor'] >= proof['floor'] and updated['state'] in (2, 3) and
            updated['operation'] == operation and updated['fingerprint'] == intent['fingerprint'] and
            updated['stage'] == intent['stage'] and updated['floor'] == intent['floor'] and
            all(result[k] == proof[k] for k in ('installation', 'migration', 'management', 'digest', 'active')))
    ledger.rotate(proof['installation'], proof['migration'], generation, intent)
    return proof['installation']


def acknowledge(ledger, send, mac, layout, generation, installation, keys, management_keys):
    record = ledger.read(installation)
    require(record and record.get('rotating') and record['generation'] == generation)
    operation = record['rotating']
    intent = record['rotations'][operation]
    proof, evidence, rotation, nonce, digest = read_proof(send, mac, layout, generation)
    key = keys[operation]
    require(proof['installation'] == installation and proof['migration'] == record['migration'] and
            proof['digest'] == record['digest'] and proof['floor'] >= record['floor'] and
            record['migrations'][proof['migration']] == evidence and rotation['state'] in (2, 3) and
            rotation['operation'] == operation and rotation['fingerprint'] == intent['fingerprint'] ==
            sha(bytes.fromhex(key)).hex())
    exchange(send, 3, 0, nonce, mac, generation, digest)
    management_keys[proof['management']] = key
    require(management_keys[proof['management']] == key)
    ledger.confirm_rotation(installation, operation, generation)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['enroll', 'rotate', 'ack'])
    parser.add_argument('--ledger', required=True, type=Path)
    parser.add_argument('--mac', required=True)
    parser.add_argument('--layout', required=True, help='SHA-256 of the verified 3072-byte partition table')
    parser.add_argument('--generation', required=True, type=int)
    parser.add_argument('--installation')
    parser.add_argument('--port')
    parser.add_argument('--maintenance', type=Path)
    parser.add_argument('--recorder', type=Path)
    args = parser.parse_args()
    mac, layout, generation = args.mac, args.layout, args.generation
    require(0 < generation < 2**32 and re.fullmatch('[0-9a-f]{64}', layout))
    identity = management(mac)
    keys, management_keys = Keychain(), Keychain(management=True)
    with ServiceLedger(args.ledger) as ledger:
        if args.action == 'rotate':
            import serial
            require(args.port and args.maintenance and args.recorder)
            maintenance, recorder = args.maintenance.read_bytes(), args.recorder.read_bytes()
            check_image(maintenance)
            require(b'MUK1\n' in maintenance and b'MUR1\n' in maintenance)
            check_app(recorder)
            with serial.Serial(args.port, 115200, timeout=1, write_timeout=1, exclusive=True) as port:
                flash_app(port, mac, layout, maintenance)
                installation = rotation_exchange(port, ledger, mac, layout, generation, keys)
                flash_app(port, mac, layout, recorder)
                until = time.monotonic()+25
                while time.monotonic() < until:
                    if b'MEETING_STORAGE_MOUNTED' in port.readline(512):
                        break
                else:
                    raise TimeoutError('USB rotation saved but recorder mount unconfirmed')
                print(f'USB receipt saved for {installation}. Open management BLE and run ack at generation {generation+1}.')
        elif args.action == 'enroll':
            with EnrollmentSession(bytes.fromhex(management_keys[identity])) as send:
                print('Registered installation', enroll(ledger, send, mac, layout, generation))
        else:
            require(args.installation, 'ack requires --installation')
            record = ledger.read(identifier(args.installation))
            require(record and record.get('rotating') and record['management'] == identity)
            with EnrollmentSession(bytes.fromhex(keys[record['rotating']])) as send:
                acknowledge(ledger, send, mac, layout, generation, args.installation, keys, management_keys)
                print('Management rotation acknowledged')


if __name__ == '__main__':
    main()
