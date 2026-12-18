import os
from pathlib import Path

import pytest

from tests.sitl.px4_process import Px4Process


def pytest_collection_modifyitems(config, items):
    if os.environ.get("ASI_SITL") == "1" and os.environ.get("PX4_BUILD_DIR"):
        return
    skip = pytest.mark.skip(reason="SITL tests need ASI_SITL=1 and PX4_BUILD_DIR=<...>/build/px4_sitl_default")
    for item in items:
        if "sitl" in item.keywords:
            item.add_marker(skip)


@pytest.fixture
def px4(tmp_path):
    proc = Px4Process(Path(os.environ["PX4_BUILD_DIR"]), tmp_path / "px4.log")
    proc.start()
    yield proc
    proc.stop()
