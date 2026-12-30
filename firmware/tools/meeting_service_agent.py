"""Crash-resumable management client. Persist public receipts, keep secrets in Keychain."""
import hashlib
import secrets
import time

from meeting_revocation_outbox import HASH, ID
from meeting_service_ledger import require
from meeting_service_destination import DestinationClient
from meeting_service_server import Keychain, ServiceUpgradeRequired
from meeting_service_transport import decode, encode


def operation():
    return secrets.token_hex(16)


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ServiceAgent:
    def __init__(self, ledger, installation, exchange, keys=None, *, recording=None, approve=None):
        self.ledger = ledger
        self.installation = installation
        self.exchange = exchange
        self.keys = keys if keys is not None else Keychain()
        self.recording = recording
        self.approve = approve

    def _ready(self):
        record = self.ledger.read(self.installation)
        require(record and record['state'] == 'ready' and not record.get('rotating'))
        require(not record.get('pending'), 'resume outstanding service attempt first')
        return record

    def _issue(self, record, server, device):
        server.capabilities()
        previous = [job for job in record['cleanup'].values()
                    if job['origin'] == server.origin and job['kind'] == 'revoke']
        for job in previous:
            require(job.get('deviceId') and (device and device != job['deviceId'] or job.get('receipt')),
                    'previous credential revocation not confirmed')
        if not device and previous:
            device = previous[-1]['deviceId']
        require(device and ID.fullmatch(device), 'explicit remote device ID required')
        issues = record['issues']
        current = next((key for key, item in issues.items()
                        if item['origin'] == server.origin and item['state'] in ('issuing', 'issued')), None)
        if current is None:
            current = operation()
            token = secrets.token_urlsafe(32)
            self.keys[current] = token
            require(self.keys[current] == token)
            issues[current] = dict(origin=server.origin, deviceId=device, credentialId=digest(token.encode()),
                                   state='issuing')
            self.ledger.checkpoint(record)
        issue = issues[current]
        require(issue['deviceId'] == device)
        token = self.keys[current]
        require(digest(token.encode()) == issue['credentialId'])
        path = '/admin/device-issuances/' + current
        receipt = server.request(path)
        if receipt is None:
            require(issue['state'] == 'issuing')
            receipt = server.request(path, dict(id=device, token=token))
        require(receipt == dict(id=device, credentialId=issue['credentialId'], revoked=False),
                'candidate credential unavailable or conflicted')
        issue['state'] = 'issued'
        self.ledger.checkpoint(record)
        return current, server.candidate(device, token)

    def bind(self, server, device=None, handoff=None):
        with self.ledger.locked():
            record = self._ready()
            active = record['active']
            if active and active['origin'] == server.origin:
                owner = self._owner(server, active)
                require(device in (None, owner['id']) and owner['revoked'] is False)
                active['deviceId'] = owner['id']
                self.ledger.checkpoint(record)
                return dict(status='credential-verified', service=record['service'])
            issue, payload = self._issue(record, server, device)
            require(0 < len(payload) <= 5080, 'service configuration exceeds device budget')
            action = 1 if record['permit'] else (3 if active else 2)
            return self._start(record, action, issue, payload, handoff)

    def clear(self, handoff=None):
        with self.ledger.locked():
            record = self._ready()
            require(record['active'])
            return self._start(record, 4, None, b'', handoff)

    def _start(self, record, action, issue, payload, handoff):
        jobs = {}
        attempt_id = operation()
        client = DestinationClient(self.exchange, record)
        if record['active']:
            event = operation()
            old = dict(record['active'], generation=record['service'], acked=False)
            jobs[event] = dict(old, kind='revoke')
            if handoff is None:
                for proof in client.proofs():
                    key = proof.pop('operationId')
                    require(key not in jobs and key not in record['cleanup'])
                    jobs[key] = dict(old, kind='cancel', attempt=attempt_id, **proof)
            for task in handoff or ():
                require(set(task) == {'operationId', 'uploadId', 'digest'} and
                        ID.fullmatch(task['operationId']) and ID.fullmatch(task['uploadId']) and
                        HASH.fullmatch(task['digest']) and task['operationId'] not in jobs and
                        task['operationId'] not in record['cleanup'])
                jobs[task['operationId']] = dict(old, kind='cancel', uploadId=task['uploadId'],
                                                 digest=task['digest'])
        else:
            require(not handoff)
        attempt = {k: record[k] for k in
                   ('installation', 'management', 'generation', 'service', 'digest', 'permit')}
        attempt.update(id=attempt_id, action=action, sequence=record['sequence']+1,
                       target=digest(payload or b'clear'), authorized=False, utc=int(time.time()),
                       issue=issue, jobs=jobs)
        record['pending'] = attempt['id']
        record['attempts'][attempt['id']] = attempt
        self.ledger.checkpoint(record)
        nonce = secrets.token_bytes(16)
        result = self._send(1, attempt, nonce)
        if result['status'] == 17:
            if (not any(result['challenge']) or result['service'] != record['service'] or
                    result['digest'] != record['digest'] or result['floor'] < record['floor'] or
                    (action == 1 and result['floor'])):
                return self._maintenance(record)
            record['floor'] = result['floor']
            for job in jobs.values():
                if 'fileId' in job:
                    client.transfer(job, nonce)
            attempt['authorized'] = True
            self.ledger.checkpoint(record)
            result = self._send(2, attempt, nonce, result['challenge'], payload)
        return self._finish(record, attempt, nonce, result)

    def _send(self, op, attempt, nonce, *args):
        packet = encode(op, attempt, nonce, *args)
        return decode(packet, self.exchange(packet))

    def resume(self, attempt_id: str) -> dict:
        with self.ledger.locked():
            record = self.ledger.read(self.installation)
            require(record and attempt_id in record['attempts'])
            attempt = record['attempts'][attempt_id]
            if attempt.get('acked'):
                return dict(status=attempt['status'], attempt=attempt_id)
            require(record.get('pending') == attempt_id)
            if record['state'] == 'maintenance':
                return dict(status=23, attempt=attempt_id)
            require(record['state'] == 'ready' and not record.get('rotating'))
            nonce = secrets.token_bytes(16)
            result = self._send(3, attempt, nonce)
            if result['status'] == 17:
                # A prepared attempt from another session cannot be reauthorized.
                result = self._send(4, attempt, nonce)
                if result['status'] == 22:
                    return self._maintenance(record)
            return self._finish(record, attempt, nonce, result)

    def _maintenance(self, record):
        record['state'] = 'maintenance'
        self.ledger.checkpoint(record)
        return dict(status=23, attempt=record['pending'])

    def _finish(self, record, attempt, nonce, result):
        if result['status'] == 22:
            result = self._send(4, attempt, nonce)
        status = result['status']
        if status == 17 and 'status' not in attempt:
            return dict(status=17, attempt=attempt['id'])
        committed = status == 19
        if (status not in (19, 20) or attempt.get('status', status) != status or
                (committed and not attempt['authorized']) or
                result['service'] != attempt['service'] + committed or
                result['digest'] != attempt['target' if committed else 'digest'] or
                result['floor'] < record['floor'] or bool(result['floor']) != bool(result['service'])):
            return self._maintenance(record)
        record['floor'] = result['floor']
        if 'status' not in attempt:
            record['sequence'] = attempt['sequence']
            attempt['status'] = status
            if committed:
                record.update(service=result['service'], digest=result['digest'], permit=None, active=None)
                record['cleanup'].update(attempt['jobs'])
                if attempt['issue']:
                    issue = record['issues'][attempt['issue']]
                    issue['state'] = 'bound'
                    record['active'] = {k: issue[k] for k in ('origin', 'deviceId', 'credentialId')}
        self.ledger.checkpoint(record)
        ack = self._send(5, attempt, nonce)
        if (ack['status'] != 24 or ack['digest'] != record['digest'] or
                ack['service'] != record['service'] or ack['floor'] < record['floor'] or
                bool(ack['floor']) != bool(ack['service'])):
            return self._maintenance(record)
        record['floor'] = ack['floor']
        attempt['acked'] = True
        del record['pending']
        self.ledger.checkpoint(record)
        return dict(status=status, attempt=attempt['id'])

    def abandon(self, issue_id):
        """Queue revocation only after all associated attempts are conclusively closed."""
        with self.ledger.locked():
            record = self._ready()
            issue = record['issues'][issue_id]
            require(issue['state'] == 'issued' and
                    all(a.get('acked') and a['status'] == 20 for a in record['attempts'].values()
                        if a['issue'] == issue_id))
            issue['state'] = 'abandoned'
            record['cleanup'][operation()] = dict(issue, kind='revoke', acked=False)
            self.ledger.checkpoint(record)

    @staticmethod
    def _owner(server, job):
        owner = server.request('/admin/device-credentials/' + job['credentialId'])
        require(owner['credentialId'] == job['credentialId'] and ID.fullmatch(owner['id']) and
                job.get('deviceId', owner['id']) == owner['id'])
        return owner

    def cleanup(self, server, acknowledge=None):
        """Retry old-origin jobs. Persist each verified receipt before attempting device ACK."""
        with self.ledger.locked():
            record = self._ready()
            for key, job in record['cleanup'].items():
                if job['acked'] or job['origin'] != server.origin:
                    continue
                if 'deviceId' not in job:
                    job['deviceId'] = self._owner(server, job)['id']
                    self.ledger.checkpoint(record)
                if 'receipt' not in job:
                    if job['kind'] == 'revoke':
                        receipt = server.request('/devices/' + job['deviceId'] + '/revoke',
                                                 dict(eventId=key, credentialId=job['credentialId']))
                        require(receipt.get('revoked') is True and receipt.get('eventId') == key)
                        job['receipt'] = 'revoked'
                    else:
                        data = {k: job[k] for k in ('deviceId', 'credentialId', 'uploadId')}
                        receipt = server.request('/admin/upload-cancellations/' + key, data)
                        require(all(receipt.get(k) == v for k, v in dict(data, operationId=key).items()))
                        require(receipt['state'] in ('cancelled', 'committed', 'deleted'))
                        if receipt['state'] == 'committed':
                            require(receipt['id'] == job['uploadId'] and receipt['committed'] is True and
                                    receipt['manifest']['digest'] == job['digest'])
                        job['receipt'] = receipt['state']
                    self.ledger.checkpoint(record)
                if acknowledge is None:
                    confirmed = job['kind'] == 'revoke' or (
                        'fileId' in job and DestinationClient(self.exchange, record).transfer(job))
                else:
                    confirmed = acknowledge(key, dict(job)) is True
                if job.get('state') == 'abandoned' or confirmed:
                    job['acked'] = True
                    self.ledger.checkpoint(record)

    def recordings(self):
        with self.ledger.locked():
            record = self._ready()
            return DestinationClient(self.exchange, record).recordings()

    def migrate(self, recording_id: str, source: str, target_generation: int) -> dict:
        """Authenticated recording/approve callbacks must check the immutable local source."""
        with self.ledger.locked():
            record = self._ready()
            require(record['active'] and target_generation == record['service'] and ID.fullmatch(recording_id))
            client = DestinationClient(self.exchange, record)
            item = (self.recording or client.detail)(recording_id)
            require(item['source'] == source and HASH.fullmatch(item['digest']))
            key = str(target_generation) + '/' + recording_id
            fields = dict(recordingId=recording_id, source=source, digest=item['digest'],
                          targetGeneration=target_generation, targetDigest=record['digest'])
            if 'recording' in item:
                fields['recording'] = item['recording']
            decision = record['migrations'].setdefault(key, dict(fields, uploadId=operation()))
            require(all(decision[k] == v for k, v in fields.items()))
            self.ledger.checkpoint(record)
            result = (self.approve or client.migrate)(dict(decision))
            require(result == decision)
            return result


def await_result(ledger, installation, attempt, connect, *, timeout=75):
    """Reconnect only to query the original operation, never resend the candidate."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with connect() as session:
                return ServiceAgent(ledger, installation, session).resume(attempt)
        except (TimeoutError, ConnectionError, OSError):
            time.sleep(1)
    return dict(status=17, attempt=attempt)


def main():
    import argparse
    import getpass
    import json
    from pathlib import Path
    from meeting_service_ledger import ServiceLedger
    from meeting_service_server import ServiceServer
    from meeting_service_transport import BleSession

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--store', required=True, help='private USB provisioning ledger')
    parser.add_argument('--installation', required=True, help='installation ID in lowercase hex')
    parser.add_argument('--name', default='PASSPORT-SETUP')
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('status', help='show the last local receipt and pending attempt')
    commands.add_parser('clear')
    commands.add_parser('resume')
    commands.add_parser('recordings', help='list local recording IDs, sources and possible remote copies')
    migrate = commands.add_parser('migrate', help='approve one local ID for the named active generation')
    migrate.add_argument('--recording-id', required=True)
    migrate.add_argument('--source', required=True, help='unbound, unknown, or the exact recorded generation')
    migrate.add_argument('--target-generation', required=True, type=int)
    cleanup = commands.add_parser('cleanup', help='retry revocation and cancellation on the old service')
    cleanup.add_argument('--origin', required=True)
    cleanup.add_argument('--ca', required=True, type=Path)
    bind = commands.add_parser('bind')
    bind.add_argument('--origin', required=True)
    bind.add_argument('--ca', required=True, type=Path)
    bind.add_argument('--remote-id', help='explicit device ID, required for a new origin')
    args = parser.parse_args()
    with ServiceLedger(args.store) as ledger:
        record = ledger.read(args.installation)
        require(record, 'trusted provisioning ledger unavailable')
        if args.action == 'status':
            print(json.dumps(dict(state=record['state'], generation=record['service'],
                                  origin=(record['active'] or {}).get('origin'),
                                  pending=record.get('pending'),
                                  cleanup=sum(not job['acked'] for job in record['cleanup'].values()))))
            return 0
        if args.action in ('bind', 'cleanup'):
            server = ServiceServer(args.origin, args.ca.read_text(), getpass.getpass('Service administrator token: '))
        if args.action == 'bind':
            # Fail before opening BLE or interrupting the device's current Wi-Fi.
            server.capabilities()
        secret = bytes.fromhex(Keychain(management=True)[record['management']])
        with BleSession(secret, args.name) as session:
            agent = ServiceAgent(ledger, args.installation, session)
            if args.action == 'bind':
                result = agent.bind(server, args.remote_id)
            elif args.action == 'recordings':
                result = dict(status=19, generation=record['service'], items=agent.recordings())
            elif args.action == 'migrate':
                result = dict(status=19, approval=agent.migrate(args.recording_id, args.source,
                                                               args.target_generation))
            elif args.action == 'cleanup':
                agent.cleanup(server)
                remaining = sum(not job['acked'] and job['origin'] == server.origin
                                for job in ledger.read(args.installation)['cleanup'].values())
                result = dict(status=17 if remaining else 19, remaining=remaining)
            elif args.action == 'clear':
                result = agent.clear()
            else:
                result = agent.resume(record['pending'])
        if args.action in ('bind', 'clear') and result['status'] == 17:
            result = await_result(ledger, args.installation, result['attempt'],
                                  lambda: BleSession(secret, args.name))
        print(json.dumps(result))
        return 0 if result['status'] in (19, 'credential-verified') else 3


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except ServiceUpgradeRequired as error:
        raise SystemExit(str(error)) from None
    except Exception:
        raise SystemExit('Service operation incomplete. Check local status, then resume any pending attempt. '
                         'If maintenance is indicated, verify via USB.')
