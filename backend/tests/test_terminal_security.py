from __future__ import annotations

import pytest
from backend.wireup.hardware.terminal_pty import PtySession, host_terminal_disabled_reason


def test_terminal_session_is_bound_to_project_and_owner():
    session = PtySession.__new__(PtySession)
    session.project_id = "project-a"
    session.owner_id = "user-a"

    assert session.belongs_to("project-a", "user-a")
    assert not session.belongs_to("project-b", "user-a")
    assert not session.belongs_to("project-a", "user-b")
    assert not session.belongs_to("project-a", None)


def test_host_terminal_is_available_in_development(monkeypatch):
    monkeypatch.delenv("WIREUP_DEPLOYMENT", raising=False)
    monkeypatch.delenv("WIREUP_ALLOW_UNSANDBOXED_TERMINAL", raising=False)

    assert host_terminal_disabled_reason() is None


def test_host_terminal_fails_closed_in_production_by_default(monkeypatch):
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.delenv("WIREUP_ALLOW_UNSANDBOXED_TERMINAL", raising=False)

    assert "disabled in production" in host_terminal_disabled_reason()


def test_host_terminal_requires_explicit_production_opt_in(monkeypatch):
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.setenv("WIREUP_ALLOW_UNSANDBOXED_TERMINAL", "1")

    assert host_terminal_disabled_reason() is None
