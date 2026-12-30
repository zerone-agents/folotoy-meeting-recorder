import ctypes
from contextlib import nullcontext
import sys
from test_service_agent import Fixture, INSTALL, Server, ServiceAgent

from meeting_service_agent import await_result

lib = ctypes.CDLL(sys.argv[1])
lib.send_wire.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_int]
assert lib.init_wire() == 0
reject = False

def exchange(packet):
    reply = ctypes.create_string_buffer(109)
    assert lib.send_wire(packet, len(packet), reply, reject) == 0
    if packet[4] == 2:
        # The device closes BLE to try the network. Only the query is conclusive.
        raise TimeoutError()
    return reply.raw

case = Fixture()
case.setUp()
try:
    agent = ServiceAgent(case.ledger, INSTALL, exchange, case.keys)
    for i, expected in enumerate([19, 20, 19, 19, 19]):
        server = Server()
        server.origin = f'https://test{i}.invalid'
        reject = expected == 20
        try:
            if i == 3:
                agent.clear(handoff=[])
            else:
                agent.bind(server, 'demo', handoff=[])
        except TimeoutError:
            pass
        else:
            raise AssertionError('authorize was not sent')
        result = await_result(case.ledger, INSTALL, case.record()['pending'], lambda: nullcontext(exchange))
        assert result['status'] == expected, result
        assert case.record()['service'] == [1, 1, 2, 3, 4][i]
        assert not case.record().get('pending')
    print('Python Agent to firmware transactions: PASS')
finally:
    case.doCleanups()
