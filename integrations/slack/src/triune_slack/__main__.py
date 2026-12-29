# Modified for Triune.
from __future__ import annotations

import asyncio

from triune_slack.app import run


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
