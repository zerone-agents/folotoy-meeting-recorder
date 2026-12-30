"""Offline layout experiment. Run with esp-idf-nvs-partition-gen==0.4.0.

Synthetic images exist only in memory. One erased page is reserved for GC.
This measures packed pages, not runtime GC or the actual device free space.
"""
from io import BytesIO
from esp_idf_nvs_partition_gen.nvs_partition_gen import NVS, Page, InsufficientSizeError

PAGE = 4096
LEGACY = 6144 + 12
# Binary upper bound: PEM, origin, token, device ID, credential ID,
# time anchor, and allowance for format, lengths, generation and checksum.
SLOT = 4096 + 200 + 512 + 100 + 64 + 108 + 64


def measure(slots, pending, legacy=True):
    output = BytesIO()
    records = {
        **({"meeting_config": [LEGACY, 108]} if legacy else {}),
        "meeting_clock": [16],
        "meeting_mgmt": [64, 128],
        "meeting_wifi": [161, 161, 17, 57],
        "meeting_snap": [88, 88],
        "meeting_delete": [64, 64],
        "meeting_dproof": [148],
        "service": slots + [32, 256] + [384] * pending + [256, 32],
    }
    try:
        with NVS(output, 5 * PAGE, Page.VERSION2) as nvs:
            for name, sizes in records.items():
                nvs.write_namespace(name)
                for index, size in enumerate(sizes):
                    nvs.write_entry(f"k{index}", bytes([index + 1]) * size, "binary")
    except InsufficientSizeError:
        return None
    image = output.getvalue()
    assert len(image) == 6 * PAGE and image[-PAGE:] == b"\xff" * PAGE
    # Two bits per entry in each page bitmap, 11 means unused.
    return sum((image[p + 32 + i // 4] >> (2 * (i % 4))) & 3 != 3
               for p in range(0, 5 * PAGE, PAGE) for i in range(126))


if __name__ == "__main__":
    cases = [
        ("three JSON copies", [LEGACY, LEGACY], True),
        ("legacy plus two binary slots", [SLOT, SLOT], True),
        ("legacy as active plus candidate", [SLOT], True),
        ("two binary slots after migration", [SLOT, SLOT], False),
    ]
    for label, slots, legacy in cases:
        for count in (0, 1, 4):
            used = measure(slots, count, legacy)
            result = f"{used}/630 entries" if used is not None else "NO_SPACE"
            print(f"{label}, pending={count}: {result}")
