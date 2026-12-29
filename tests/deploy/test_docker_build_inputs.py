"""Offline checks for the inputs to Triune container builds."""

from pathlib import Path

import pytest

_DEPLOY = Path(__file__).resolve().parents[2] / "deploy"


@pytest.mark.parametrize("filename", ["Dockerfile", "Dockerfile.ubi"])
def test_builders_use_checkout_notices_and_sdks(filename: str) -> None:
    dockerfile = (_DEPLOY / "docker" / filename).read_text().replace("\\\n", " ")
    web, python = dockerfile.split(" AS web-builder\n")[1].split(" AS builder\n")
    web_inputs, build, _ = web.partition("RUN pnpm --filter web run build")
    assert build
    assert "COPY LICENSE LICENSING.md NOTICE MODIFICATIONS.md ./" in web_inputs
    assert "COPY LICENSES/ ./LICENSES/" in web_inputs

    builder = python.split("FROM builder AS server-builder")[0]
    inputs, install, args = builder.partition("RUN uv pip install")
    assert "COPY sdks/ ./sdks/" in inputs
    assert install
    assert args.splitlines()[0].strip().endswith("-e ./sdks/python-client -e ./sdks/ui -e .")


@pytest.mark.parametrize(
    "filename", ["docker/Dockerfile.prebuilt", "cloudflare/Dockerfile", "hf-spaces/Dockerfile"]
)
def test_wrapper_requires_explicit_server_image(filename: str) -> None:
    lines = (_DEPLOY / filename).read_text().splitlines()
    instructions = [line for line in lines if line and not line.startswith("#")]
    assert instructions[:2] == ["ARG TRIUNE_IMAGE", "FROM ${TRIUNE_IMAGE}"]
