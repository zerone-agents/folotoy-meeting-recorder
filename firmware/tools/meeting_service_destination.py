"""MDC1 commands within the same authenticated Security 2 transport as MSC1."""
import secrets
import struct
import uuid

from meeting_service_ledger import require

COMMAND = struct.Struct('<4sB16s16s16sIQ32sIQ16s16s32s16s16s')
RECORD = struct.Struct('<IQQQ16s32sB')
PROOF = struct.Struct('<I16s16s32s')
UNKNOWN = (1 << 64) - 1


class DestinationClient:
    def __init__(self, exchange, record):
        self.exchange = exchange
        self.record = record

    def _call(self, op, file_id, source=0, recording=bytes(16), upload=bytes(16),
              digest=bytes(32), attempt=bytes(16), session=bytes(16)):
        nonce = secrets.token_bytes(16)
        r = self.record
        packet = COMMAND.pack(b'MDC1', op, nonce, bytes.fromhex(r['installation']),
                              bytes.fromhex(r['management']), r['generation'], r['service'],
                              bytes.fromhex(r['digest']), file_id, source, recording, upload,
                              digest, attempt, session)
        reply = self.exchange(packet)
        require(len(reply) == 109 and reply[:4] == b'MSR1' and reply[5:21] == nonce)
        if reply[4] == 20 and op in (1, 4):
            return None
        require(reply[4] == 19, 'device declined recording command')
        return reply[21:]

    def _record(self, op, index, *args):
        reply = self._call(op, index, *args)
        if reply is None:
            return None
        file_id, source, size, epoch, local_id, digest, uncertain = RECORD.unpack_from(reply)
        require(file_id and (op == 1 or file_id == index))
        return dict(recordingId=str(file_id), source={0: 'unbound', UNKNOWN: 'unknown'}.get(source, str(source)),
                    bytes=size, epoch=epoch or None, recording=local_id.hex(), digest=digest.hex(),
                    possibleRemoteCopy=bool(uncertain))

    def recordings(self):
        items = []
        for index in range(201):
            item = self._record(1, index)
            if item is None:
                return items
            # The listing avoids hashing the audio until one item is selected.
            del item['digest']
            items.append(item)
        raise ValueError('unexpected recording count')

    def detail(self, recording_id):
        require(recording_id.isdecimal() and 0 < int(recording_id) < 2**32 and
                str(int(recording_id)) == recording_id)
        return self._record(2, int(recording_id))

    def migrate(self, decision):
        source = decision['source']
        generation = {'unbound': 0, 'unknown': UNKNOWN}.get(source)
        response = self._record(3, int(decision['recordingId']),
                                int(source) if generation is None else generation,
                                bytes.fromhex(decision['recording']), bytes.fromhex(decision['uploadId']),
                                bytes.fromhex(decision['digest']))
        require(all(response[k] == decision[k] for k in ('recordingId', 'recording', 'source', 'digest')))
        return decision

    def proofs(self):
        cursor = 0
        while True:
            reply = self._call(4, cursor)
            if reply is None:
                return
            file_id, recording, upload, digest = PROOF.unpack_from(reply)
            require(file_id > cursor and any(recording) and any(upload) and any(digest))
            yield dict(operationId=upload.hex(), uploadId=str(uuid.UUID(bytes=upload)),
                       digest=digest.hex(), fileId=file_id, recording=recording.hex())
            cursor = file_id

    def transfer(self, job, session=None):
        self._call(5 if session else 6, job['fileId'], job['generation'],
                   bytes.fromhex(job['recording']), uuid.UUID(job['uploadId']).bytes,
                   bytes.fromhex(job['digest']), bytes.fromhex(job['attempt']), session or bytes(16))
        return True
