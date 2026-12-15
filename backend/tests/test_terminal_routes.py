from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.wireup.accounts.hardware_auth import get_current_user_optional
from backend.wireup.hardware import terminal_pty
from backend.wireup.hardware.hardware import HardwareService, RuntimeBridge, create_router


class StubTerminalSession:
    def __init__(self, project_id: str, owner_id: str | None):
        self.id = "terminal-route-test"
        self.project_id = project_id
        self.owner_id = owner_id
        self.read_calls = 0

    def belongs_to(self, project_id: str, owner_id: str | None) -> bool:
        return self.project_id == project_id and self.owner_id == owner_id

    def read(self) -> bytes:
        self.read_calls += 1
        return b"ok"

    def write(self, _data: bytes) -> None:
        pass

    def resize(self, _rows: int, _cols: int) -> None:
        pass


@pytest.fixture
def service(tmp_path):
    return HardwareService(tmp_path / "hardware", runtime=RuntimeBridge(timeout=0.2))


def make_client(service, user_id: str | None):
    app = FastAPI()
    app.include_router(create_router(service))
    app.dependency_overrides[get_current_user_optional] = lambda: (
        SimpleNamespace(id=user_id) if user_id is not None else None
    )

    async def allow_test_project(project_id: str, _user_id: str):
        return service.get_project(project_id)

    service.get_project_multitenant = allow_test_project
    return TestClient(app)


def test_terminal_session_routes_enforce_creator_and_project(monkeypatch, service):
    project = service.create_project()
    other_project = service.create_project()
    sessions: dict[str, StubTerminalSession] = {}

    def create_stub(_cwd: str, project_id: str, owner_id: str | None):
        session = StubTerminalSession(project_id, owner_id)
        sessions[session.id] = session
        return session

    monkeypatch.setattr(terminal_pty, "create_session", create_stub)
    monkeypatch.setattr(terminal_pty, "get_session", lambda session_id: sessions.get(session_id))

    with make_client(service, "user-a") as client:
        created = client.post(f"/api/hardware/project/{project['id']}/terminal")
        assert created.status_code == 200
        session_id = created.json()["session"]

    with make_client(service, "user-b") as client:
        wrong_owner = client.get(
            f"/api/hardware/project/{project['id']}/terminal/{session_id}/output"
        )
        assert wrong_owner.status_code == 404

    with make_client(service, "user-a") as client:
        wrong_project = client.get(
            f"/api/hardware/project/{other_project['id']}/terminal/{session_id}/output"
        )
        assert wrong_project.status_code == 404
        assert sessions[session_id].read_calls == 0

        own_session = client.get(
            f"/api/hardware/project/{project['id']}/terminal/{session_id}/output"
        )
        assert own_session.status_code == 200
        assert sessions[session_id].read_calls == 1


def test_host_terminal_is_disabled_by_default_in_production(monkeypatch, service):
    project = service.create_project()
    monkeypatch.setenv("WIREUP_DEPLOYMENT", "production")
    monkeypatch.delenv("WIREUP_ALLOW_UNSANDBOXED_TERMINAL", raising=False)

    with make_client(service, None) as client:
        response = client.post(f"/api/hardware/project/{project['id']}/terminal")

    assert response.status_code == 503
    assert "disabled in production" in response.json()["detail"]
