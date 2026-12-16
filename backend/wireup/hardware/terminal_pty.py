"""Local interactive PTY shell sessions for the WireUp terminal dock.

Each session spawns a real ``bash`` (login shell) in the project root, so
``wireup-files``, ``android-files``, and ``website-files`` are all visible
together as one ecosystem.
"""

from __future__ import annotations

import os
import pty
import select
import subprocess
import threading
import time
import uuid
from typing import Any


def host_terminal_disabled_reason() -> str | None:
    """Return a reason when host-shell execution is unsafe by default in production."""
    is_production = os.getenv('WIREUP_DEPLOYMENT', '').strip().lower() == 'production'
    opted_in = os.getenv('WIREUP_ALLOW_UNSANDBOXED_TERMINAL', '').strip().lower() in ('1', 'true', 'yes')
    if is_production and not opted_in:
        return 'Host terminal is disabled in production; use an isolated execution service.'
    return None


def _attach_controlling_tty() -> None:
    """Runs in the child before exec: own session, PTY (fd 0) as its controlling tty."""
    import fcntl
    import termios
    os.setsid()
    try:
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    except OSError:
        pass


class PtySession:
    def __init__(self, cwd: str, project_id: str, owner_id: str | None):
        self.id = uuid.uuid4().hex
        self.cwd = cwd
        self.project_id = project_id
        self.owner_id = owner_id
        self.master, slave = pty.openpty()
        env = dict(os.environ)
        # Full-screen programs (the OpenCode TUI, vim, htop) need a real
        # terminal type and colour support.
        env.setdefault('TERM', 'xterm-256color')
        env.setdefault('COLORTERM', 'truecolor')
        self.process = subprocess.Popen(
            ['/bin/bash', '-i'],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            cwd=cwd,
            env=env,
            # New session + the PTY as its controlling terminal, so job control,
            # Ctrl+C and TUI programs behave like a normal terminal window.
            preexec_fn=_attach_controlling_tty,
            close_fds=True,
        )
        os.close(slave)
        self._buffer = bytearray()
        self._lock = threading.Lock()
        self._alive = True
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def belongs_to(self, project_id: str, owner_id: str | None) -> bool:
        """Check the project and authenticated owner bound at session creation."""
        return self.project_id == project_id and self.owner_id == owner_id

    def _read_loop(self) -> None:
        while self._alive:
            try:
                ready, _, _ = select.select([self.master], [], [], 0.02)
            except (OSError, ValueError):
                break
            if ready:
                try:
                    data = os.read(self.master, 4096)
                except OSError:
                    data = b''
                if not data:
                    self._alive = False
                    break
                with self._lock:
                    self._buffer.extend(data)
            # reap
            if self.process.poll() is not None:
                self._alive = False
                break
        try:
            os.close(self.master)
        except OSError:
            pass

    def read(self) -> bytes:
        with self._lock:
            data = bytes(self._buffer)
            self._buffer.clear()
            return data

    def write(self, data: bytes) -> None:
        try:
            os.write(self.master, data)
        except OSError:
            self._alive = False

    def resize(self, rows: int, cols: int) -> None:
        try:
            import fcntl
            import struct
            import termios
            winsize = struct.pack('HHHH', rows, cols, 0, 0)
            fcntl.ioctl(self.master, termios.TIOCSWINSZ, winsize)
        except Exception:
            pass

    def close(self) -> None:
        self._alive = False
        try:
            self.process.terminate()
        except Exception:
            pass
        try:
            self.process.wait(timeout=2)
        except Exception:
            try:
                self.process.kill()
            except Exception:
                pass
        try:
            os.close(self.master)
        except OSError:
            pass

    @property
    def alive(self) -> bool:
        return self._alive and self.process.poll() is None

    def snapshot(self) -> dict[str, Any]:
        return {
            'session': self.id,
            'cwd': self.cwd,
            'alive': self.alive,
            'pid': self.process.pid,
        }


_SESSIONS: dict[str, PtySession] = {}
_LOCK = threading.Lock()


def create_session(cwd: str, project_id: str, owner_id: str | None) -> PtySession:
    session = PtySession(cwd, project_id, owner_id)
    with _LOCK:
        _SESSIONS[session.id] = session
    return session


def get_session(session_id: str) -> PtySession | None:
    with _LOCK:
        return _SESSIONS.get(session_id)


def drop_session(session_id: str) -> bool:
    with _LOCK:
        session = _SESSIONS.pop(session_id, None)
    if session is not None:
        session.close()
        return True
    return False


def list_sessions() -> list[str]:
    with _LOCK:
        return list(_SESSIONS.keys())
