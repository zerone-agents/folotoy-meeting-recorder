"""Reject maintenance images and embedded installation settings before packaging."""
from pathlib import Path
import sys


def check_defaults(config, image):
    for line in config.splitlines():
        if not line.startswith('CONFIG_MEETING_'):
            continue
        name, _, value = line.partition('=')
        if name in ('CONFIG_MEETING_NETWORK_TASK_STACK_SIZE', 'CONFIG_MEETING_TLS_SMALL_RECORDS'):
            continue
        if value not in ('n', '0', '""'):
            raise ValueError(f'non-production option {name}')
    # Supplemental sentinels. These do not prove arbitrary secrets are absent.
    for marker in (b'meeting-recorder.zerone.life', b'MMP1 %s %s', b'MUK1\n',
                   b'MUR1\n', b'service_probe'):
        if marker in image:
            raise ValueError('installation or maintenance marker in public firmware')


if __name__ == '__main__':
    build = Path(sys.argv[1])
    check_defaults((build / 'sdkconfig').read_text(), (build / 'FoloToy-AI-Passport.bin').read_bytes())
    print('Meeting release defaults: PASS')
