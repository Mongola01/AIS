"""Entry point: ``python -m app.main`` (or the ``asi-agent`` console script)."""

from __future__ import annotations

import argparse
import asyncio
import signal
import sys
from pathlib import Path

from pydantic import ValidationError

from app.core.config import ConfigError, load_settings
from app.storage.gateway import StorageError
from app.core.lifecycle import Agent
from app.core.logging import configure_logging, get_logger


def _parse(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="asi-agent",
                                description="ASI Aircraft Agent, Stage 4: read-only PX4 monitor with "
                                            "backend communication and mission sync")
    p.add_argument("--env", help="environment: development|simulation|testing|onboard")
    p.add_argument("--config-dir", help="directory with base.toml and <env>.toml")
    p.add_argument("--display", choices=["table", "jsonl", "off"], help="terminal output mode")
    p.add_argument("--record", metavar="PATH", help="write a JSONL recording to PATH")
    p.add_argument("--duration", type=float, metavar="SECONDS", help="stop after SECONDS")
    p.add_argument("--log-level", choices=["DEBUG", "INFO", "WARNING", "ERROR"])
    return p.parse_args(argv)


def _overrides(args: argparse.Namespace) -> dict:
    out: dict = {}
    if args.display:
        out["display"] = {"mode": args.display}
    if args.record:
        out["recording"] = {"enabled": True, "path": Path(args.record)}
    if args.log_level:
        out["logging"] = {"level": args.log_level}
    return out


async def _run(agent: Agent, duration: float | None) -> int:
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, agent.request_stop)
    return await agent.run(duration)


def cli(argv: list[str] | None = None) -> int:
    args = _parse(argv)
    try:
        settings = load_settings(environment=args.env, config_dir=args.config_dir,
                                 **_overrides(args))
    except ValidationError as exc:
        print("configuration error:", file=sys.stderr)
        for err in exc.errors():
            where = ".".join(str(part) for part in err["loc"]) or "<root>"
            print(f"  {where}: {err['msg']}", file=sys.stderr)
        return 2
    except (ConfigError, FileNotFoundError) as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2

    configure_logging(settings.logging, settings.aircraft_id)
    get_logger("main").info("config.loaded", environment=settings.environment)
    try:
        agent = Agent(settings)
    except ConfigError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    except StorageError as exc:
        print(f"storage error ({exc.code}): {exc}", file=sys.stderr)
        return 3
    try:
        return asyncio.run(_run(agent, args.duration))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(cli())
