import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
from check_meeting_release import check_defaults, check_release

check_defaults('CONFIG_MEETING_SUPERVISED_DEVICE_MAC=""\nCONFIG_MEETING_TLS_SMALL_RECORDS=y', b'application')
for config, image in [
    ('CONFIG_MEETING_SUPERVISED_DEVICE_MAC="112233445566"', b''),
    ('CONFIG_MEETING_AGENT_MGMT_PROVISION=y', b''),
    ('CONFIG_MEETING_SERVICE_MEMORY_PROBE=y', b''),
    ('CONFIG_MEETING_AGENT_TIME_PUBLIC_KEY="test"', b''),
    ('CONFIG_MEETING_SERVICE_ORIGIN="https://test.invalid"', b''),
    ('', b'prefix meeting-recorder.zerone.life'),
    ('', b'MMP1 %s %s'),
]:
    try:
        check_defaults(config, image)
    except ValueError:
        continue
    raise AssertionError('release accepted injected configuration')
print('Release configuration guard: PASS')

feature = 'CONFIG_MEETING_SERVICE_EXPERIMENTAL=y'
endpoint = b'/meeting-service/device/identity'
for label in ('会议服务 %s', 'Service: %s'):
    image = endpoint + b'\0' + label.encode() + b'\0'
    check_release(feature, image)
    for cfg, data in [('', image), (feature, endpoint), (feature, label.encode()),
                      (feature + '\nCONFIG_MEETING_SERVICE_MEMORY_PROBE=y', image)]:
        try:
            check_release(cfg, data)
        except ValueError:
            continue
        raise AssertionError('invalid service build accepted')
