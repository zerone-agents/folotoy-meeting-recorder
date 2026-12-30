"""One explicit HTTPS origin, one administrator credential and one trusted CA."""
import hashlib
import json
import re
import secrets
import ssl
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

from meeting_revocation_outbox import ORIGIN, _NoRedirect, _strict_json
from meeting_service_ledger import require


class Keychain:
    """Use the native macOS Keychain backend, never a plaintext fallback."""

    def __init__(self, management=False):
        self.service = 'meeting-recorder-management' if management else 'meeting-recorder-service'

    def __setitem__(self, reference, token):
        # The interactive command is sent on stdin. Only generated, unquoted
        # base64url/hex fields are allowed; no passwords in the argument list.
        require(re.fullmatch('[0-9a-f]{32}', reference) and re.fullmatch('[A-Za-z0-9_-]{43,64}', token))
        line = f'add-generic-password -s {self.service} -a {reference} -w {token} -U\n'
        subprocess.run(['/usr/bin/security', '-i'], input=line, text=True, check=True, capture_output=True)
        require(self[reference] == token)

    def __getitem__(self, reference):
        require(re.fullmatch('[0-9a-f]{32}', reference))
        result = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', self.service,
                                 '-a', reference, '-w'], text=True, capture_output=True, check=True)
        return result.stdout.strip()


def verify_time(origin, signer, nonce, proof, now):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    public = bytes.fromhex(signer['publicKey'])
    require(len(public) == 65 and public[0] == 4 and signer['origin'] == origin and
            signer['keyId'] == hashlib.sha256(public).hexdigest() == proof['keyId'])
    message = bytes.fromhex(proof['message'])
    require(len(message) == 76 and message[:68] == b'MTP1'+nonce+hashlib.sha256(origin.encode()).digest())
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
    key.verify(bytes.fromhex(proof['signature']), message, ec.ECDSA(hashes.SHA256()))
    require(abs(now-int.from_bytes(message[-8:], 'big')) <= 60, 'signed service time differs from UTC')


class ServiceUpgradeRequired(RuntimeError):
    def __init__(self):
        super().__init__('Meeting service lacks device binding support. Check the service address and upgrade the server before binding.')


class ServiceServer:
    def __init__(self, origin, ca_pem, admin_token):
        require(ORIGIN.fullmatch(origin) and len(origin) <= 200 and len(ca_pem) <= 4096)
        parsed = urllib.parse.urlsplit(origin)
        require(parsed.port != 0 and parsed.hostname and len(parsed.hostname) <= 180 and
                all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', part)
                    for part in parsed.hostname.split('.')))
        require(re.fullmatch(r'[!-~]+', admin_token))
        self.origin = origin
        self.ca = ca_pem
        self.admin = admin_token
        require(ca_pem.count('-----BEGIN CERTIFICATE-----') == 1)
        self.ca_digest = hashlib.sha256(ssl.PEM_cert_to_DER_cert(ca_pem)).hexdigest()
        context = ssl.create_default_context(cadata=ca_pem)
        context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                                  urllib.request.HTTPSHandler(context=context),
                                                  _NoRedirect())

    def request(self, path, body=None):
        proof = path.startswith('/time-proof/')
        origin = 'http://' + urllib.parse.urlsplit(self.origin).hostname if proof else self.origin
        headers = {} if proof else {'Authorization': 'Bearer ' + self.admin}
        method = 'GET'
        data = None
        if body is not None:
            require(not proof)
            headers['Content-Type'] = 'application/json'
            data = json.dumps(body).encode()
            method = 'POST' if path.endswith('/revoke') else 'PUT'
        request = urllib.request.Request(origin + '/meeting-service' + path, data, headers, method=method)
        try:
            with self.opener.open(request, timeout=10) as response:
                require(response.status == 200)
                raw = response.read(8193)
        except urllib.error.HTTPError as error:
            if error.code == 404 and path == '/admin/device-capabilities':
                raise ServiceUpgradeRequired() from None
            if error.code == 404 and method == 'GET' and path.startswith('/admin/device-issuances/'):
                return None
            raise RuntimeError('service request rejected, HTTP ' + str(error.code)) from None
        require(len(raw) <= 8192)
        value = _strict_json(raw)
        require(isinstance(value, dict))
        return value

    def capabilities(self):
        value = self.request('/admin/device-capabilities')
        if not all(value.get(key) is True for key in
                    ('identity', 'idempotentIssuance', 'credentialLookup', 'uploadCancellation')):
            raise ServiceUpgradeRequired()

    def candidate(self, device, token):
        signer = self.request('/admin/time-signer')
        nonce = secrets.token_bytes(32)
        proof = self.request('/time-proof/' + nonce.hex())
        verify_time(self.origin, signer, nonce, proof, int(time.time()))
        payload = dict(origin=self.origin, deviceId=device, deviceToken=token,
                       credentialId=hashlib.sha256(token.encode()).hexdigest(),
                       caPem=self.ca, caSha256=self.ca_digest, publicKey=signer['publicKey'])
        return json.dumps(payload, separators=(',', ':')).encode()
