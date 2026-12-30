"""Exercise the real language selector and the release packaging guard."""
import os
from pathlib import Path
import re
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from package_firmware_release import verify_language


def labels(*flags):
    # Expand the same macros as IDF without depending on ESP/LVGL headers.
    source = "\n".join((ROOT / "main" / name).read_text(encoding="utf8")
                       for name in ("sc_ui.c", "sc_ui_text.c"))
    source = re.sub(r"^#include .*", "", source, flags=re.MULTILINE)
    expanded = subprocess.run(
        [os.environ.get("CC", "cc"), "-E", "-P", "-x", "c", *flags,
         "-include", str(ROOT / "components/bsp/include/bsp_locale.h"), "-"],
        input=source, capture_output=True, text=True, check=True,
    ).stdout
    return re.findall(r'"([^"\n]*)"', expanded)


class ReleaseLanguages(unittest.TestCase):
    def test_default_and_english(self):
        zh = labels()
        en = labels("-DBSP_ENGLISH=1")
        self.assertEqual(zh, labels("-DBSP_ENGLISH=0"))
        self.assertIn("配置", zh)
        self.assertIn("Settings", en)
        self.assertIn("Verify setup", en)
        self.assertIn("Clock: %s", "\n".join(en))
        self.assertTrue(all(s.isascii() for s in en))
        for lang, strings, wrong in (("zh", zh, "en"), ("en", en, "zh")):
            image = b"".join(s.encode() + b"\0" for s in strings)
            verify_language(image, lang)
            with self.assertRaises(ValueError):
                verify_language(image, wrong)
        with self.assertRaises(ValueError):
            verify_language(b"", "zh")

    def test_service_settings(self):
        flag = "-DCONFIG_MEETING_SERVICE_EXPERIMENTAL=1"
        zh, en = labels(flag), labels(flag, "-DBSP_ENGLISH=1")
        self.assertIn("会议服务 %s", zh)
        self.assertIn("Service: %s", en)
        self.assertTrue(all(s.isascii() for s in en))
        for lang, strings in (("zh", zh), ("en", en)):
            verify_language(b"".join(s.encode() + b"\0" for s in strings), lang)

    def test_english_widths(self):
        font = (ROOT / "assets/fonts/meeting_font_16.c").read_text()
        advances = [(int(v) + 8) // 16 for v in re.findall(r"\.adv_w\s*=\s*(\d+)", font)]

        def width(text):
            return sum(advances[ord(ch) - 31] for ch in text)

        for line in ("Wi-Fi: Missing", "Wi-Fi: Joining", "Wi-Fi: Offline",
                     "Wi-Fi: Online", "BT: Waiting", "BT: Linking", "BT: Linked"):
            self.assertLessEqual(width(line), 120, line)
        self.assertLessEqual(width("Recording"), 91)
        # Toast keys are internal messages. Only the localized values are drawn.
        strings = labels("-DBSP_ENGLISH=1")
        keys = set(re.findall(r'\{"([^"]+)",BSP_LANG', (ROOT / "main/sc_ui_text.c").read_text()))
        for key in keys:
            strings.remove(key)
        strings.extend(["Service: Check setup", "Service: Checking",
                        "Not synced (UTC+08:00)", "Kept: 200 / 5056 KB", "> 88-88-88 88:88 30:00", "> #8888888888 N/A 30:00",
                        "200 files | 8192 KB free", "Clock: Not synced", "UTC: 9999999999",
                        max("ABCDEF0123456789", key=width) * 16])
        for text in strings:
            for line in text.split(r"\n"):
                if "%" not in line:
                    self.assertLessEqual(width(line), 200, line)


if __name__ == "__main__":
    unittest.main()
