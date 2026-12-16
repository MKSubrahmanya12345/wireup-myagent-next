"""The PTY must actually start a shell: a session id alone is not a terminal.

Regression: belongs_to() once sat in the middle of PtySession.__init__, so
everything after its return (openpty, the bash process) never ran and the
terminal dock stayed blank while every route test still passed.
"""

import sys
import time

import pytest

pytestmark = pytest.mark.skipif(sys.platform == 'win32', reason='POSIX PTY')


def _read_until(session, needle: bytes, timeout: float = 5.0) -> bytes:
    seen = b''
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        seen += session.read()
        if needle in seen:
            return seen
        time.sleep(0.05)
    return seen


def test_session_spawns_an_interactive_shell(tmp_path):
    from backend.wireup.hardware.terminal_pty import create_session, drop_session

    session = create_session(str(tmp_path), 'project-a', None)
    try:
        assert session.alive
        assert session.snapshot()['pid'] > 0
        session.write(b'echo "wu-$((40+2)) $TERM"; tty\n')
        output = _read_until(session, b'/dev/')
        assert b'wu-42 xterm-256color' in output
        assert b'/dev/' in output  # the shell has a controlling terminal
        assert session.belongs_to('project-a', None)
        assert not session.belongs_to('project-b', None)
    finally:
        drop_session(session.id)
