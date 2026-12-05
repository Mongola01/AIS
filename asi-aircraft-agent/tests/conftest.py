import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _close_test_databases():
    yield
    from tests.unit.storage_helpers import close_all
    close_all()
