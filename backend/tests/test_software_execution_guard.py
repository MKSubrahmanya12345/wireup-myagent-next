from __future__ import annotations

import asyncio

import pytest

from backend.wireup.software.software_box import SoftwareBoxBridge, SoftwareBoxError, _local_runner_or_raise


def test_local_software_runner_is_available_outside_production(monkeypatch):
    monkeypatch.delenv("WIREUP_DEPLOYMENT", raising=False)

    assert _local_runner_or_raise() is not None


def test_local_software_runner_is_blocked_in_production(monkeypatch):
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.setenv("SOFTWARE_BOX_URL", "")

    with pytest.raises(SoftwareBoxError, match="disabled in production"):
        _local_runner_or_raise()


def test_production_status_reports_missing_isolated_box(monkeypatch):
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.setenv("SOFTWARE_BOX_URL", "")

    status = asyncio.run(SoftwareBoxBridge().status())

    assert status["ok"] is False
    assert status["configured"] is False
    assert status["mode"] == "disabled"
    assert "SOFTWARE_BOX_URL" in status["error"]


def test_production_exec_never_uses_local_fallback(monkeypatch):
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.setenv("SOFTWARE_BOX_URL", "")

    with pytest.raises(SoftwareBoxError, match="disabled in production"):
        asyncio.run(SoftwareBoxBridge().exec_command("wireup-test", "echo should-not-run"))
