import asyncio
import base64
import binascii
import os
import re
import tempfile
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictInt
from starlette.requests import HTTPConnection

ROOT = Path(__file__).resolve().parents[3]
OUTPUT_LIMIT = 256000
SERIAL_INPUT_LIMIT = 4096

# Classic ESP32 GPIO writes are not exposed over a chardev or monitor push
# channel in the official Espressif QEMU build. Its generic MMIO write trace is
# the stable, supported observation point: every guest register write arrives on
# stderr tagged with the peripheral name. Replaying the output/enable registers
# gives real firmware pin levels without patching QEMU.
GPIO_BASE = 0x3FF44000
GPIO_PINS = 40
# GPIO6-11 are connected to the integrated SPI flash on every classic module.
GPIO_FLASH_MASK = 0xFC0
GPIO_REGISTERS = {
    0x04: ('out', 0, 'assign'), 0x08: ('out', 0, 'set'), 0x0C: ('out', 0, 'clear'),
    0x10: ('out', 1, 'assign'), 0x14: ('out', 1, 'set'), 0x18: ('out', 1, 'clear'),
    0x20: ('enable', 0, 'assign'), 0x24: ('enable', 0, 'set'), 0x28: ('enable', 0, 'clear'),
    0x2C: ('enable', 1, 'assign'), 0x30: ('enable', 1, 'set'), 0x34: ('enable', 1, 'clear'),
}
GPIO_WRITE_TRACE = re.compile(
    rb"memory_region_ops_write .* addr 0x(?P<address>[0-9a-fA-F]+) "
    rb"value 0x(?P<value>[0-9a-fA-F]+) size \d+ name 'esp32\.gpio'")
TRACE_PREFIX = b'memory_region_ops_'
GPIO_TRACE_OPTION = 'enable=memory_region_ops_write'
STDERR_TAIL_LIMIT = 65536


def fail(status, message):
    raise HTTPException(status, message)


class NativeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    runtime_token: str = Field(min_length=1, max_length=200)
    expected_revision: StrictInt = Field(ge=1)
    source_revision: StrictInt = Field(ge=1)


class RunRequest(NativeRequest):
    artifact_id: str | None = Field(default=None, min_length=1, max_length=80)


class StopRequest(NativeRequest):
    run_id: str | None = Field(default=None, min_length=1, max_length=80)


class SerialRequest(StopRequest):
    data: str = Field(min_length=1, max_length=SERIAL_INPUT_LIMIT)


def qemu_executable():
    configured = os.getenv('WIREUP_QEMU_XTENSA')
    if configured:
        path = Path(configured)
        if path.is_file():
            return str(path.resolve())
        fail(503, 'WIREUP_QEMU_XTENSA does not point to a QEMU executable.')
    vendor = ROOT / 'vendor/qemu'
    if vendor.is_dir():
        # Prefer the native executable for this host, but keep accepting the
        # Windows build so an operator-installed tree works unchanged.
        for name in ('qemu-system-xtensa', 'qemu-system-xtensa.exe'):
            candidates = sorted(vendor.rglob(name))
            if candidates:
                return str(candidates[0].resolve())
    fail(503, 'Native ESP32 QEMU is unavailable. Install pinned Espressif QEMU v9.2.2 in vendor/qemu or configure WIREUP_QEMU_XTENSA.')


def qemu_data_dir(executable):
    """Locate the firmware/ROM directory shipped next to a QEMU binary."""
    binary_dir = Path(executable).resolve().parent
    for candidate in (binary_dir.parent / 'share/qemu', binary_dir / 'share/qemu'):
        if (candidate / 'esp32-v3-rom.bin').is_file():
            return str(candidate)
    return None


def authorize(service, project_id, token, expected_revision, source_revision):
    project = service.get_project(project_id)
    service.authorize_runtime(project, token)
    if (type(expected_revision) is not int or type(source_revision) is not int
            or project['revision'] != expected_revision
            or project['firmware']['revision'] != source_revision):
        fail(409, 'Project or firmware revision changed. Reload the current project.')
    return project


def merged_flash(board, artifact):
    try:
        size = board['flash_size_bytes']
        if (artifact.get('format') != 'bin' or artifact.get('encoding') != 'base64'
                or artifact.get('image_kind') != 'merged-flash' or artifact.get('chip') != 'esp32'
                or artifact.get('load_address') != 0 or artifact.get('size_bytes') != size
                or artifact.get('flash_size_bytes') != size or not isinstance(artifact.get('bin'), str)
                or len(artifact['bin']) != (size + 2) // 3 * 4):
            raise ValueError
        binary = base64.b64decode(artifact['bin'], validate=True)
        if len(binary) != size:
            raise ValueError
        segments = artifact['flash_segments']
        expected = [('bootloader', 'sketch.ino.bootloader.bin', 0x1000),
                    ('partitions', 'sketch.ino.partitions.bin', 0x8000),
                    ('boot_app0', 'boot_app0.bin', 0xe000),
                    ('application', 'sketch.ino.bin', 0x10000)]
        if not isinstance(segments, list) or len(segments) != len(expected):
            raise ValueError
        for index, (name, filename, offset) in enumerate(expected):
            segment = segments[index]
            length = segment['size_bytes']
            end = expected[index + 1][2] if index + 1 < len(expected) else size
            if (segment.get('name') != name or segment.get('filename') != filename
                    or segment.get('offset') != offset or type(length) is not int
                    or not 0 < length <= end - offset):
                raise ValueError
            data = binary[offset:offset + length]
            if name in ('bootloader', 'application'):
                if len(data) < 24 or data[0] != 0xe9 or int.from_bytes(data[12:14], 'little') != 0:
                    raise ValueError
            if name == 'partitions' and not data.startswith(b'\xaa\x50'):
                raise ValueError
        return binary
    except (ValueError, TypeError, KeyError, AttributeError, binascii.Error):
        fail(409, 'No valid complete classic ESP32 merged flash image is available. Recompile the project.')


@dataclass
class Session:
    project_id: str
    board: str
    artifact_id: str
    project_revision: int
    source_revision: int
    run_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    process: object = None
    directory: object = None
    task: object = None
    serial: bytearray = field(default_factory=bytearray)
    stderr: bytearray = field(default_factory=bytearray)
    stderr_tail: bytearray = field(default_factory=bytearray)
    gpio_out: list = field(default_factory=lambda: [0, 0])
    gpio_enable: list = field(default_factory=lambda: [0, 0])
    serial_offset: int = 0
    stderr_offset: int = 0
    status: str = 'starting'
    error: str | None = None
    returncode: int | None = None


class NativeESP32:
    def __init__(self, *, lifetime=3600, startup_timeout=10, stop_timeout=5,
                 output_limit=OUTPUT_LIMIT, max_running=4, history_limit=32):
        self.lifetime = lifetime
        self.startup_timeout = startup_timeout
        self.stop_timeout = stop_timeout
        self.output_limit = output_limit
        self.max_running = max_running
        self.history_limit = history_limit
        self.sessions = {}
        self.lock = asyncio.Lock()

    def active(self, project_id):
        session = self.sessions.get(project_id)
        return bool(session and session.directory is not None)

    async def _drain(self, session, stream, name):
        buffer = getattr(session, name)
        while chunk := await stream.read(8192):
            if name == 'stderr':
                self._consume_stderr(session, chunk)
            else:
                buffer.extend(chunk)
            self._trim(session, name)
            if name == 'serial' and any(marker in buffer for marker in (b'Guru Meditation', b'Cache disabled but cached memory region accessed')):
                session.status = 'error'
                session.error = 'The actual ESP32 guest firmware panicked during execution. This image is not verified compatible with the installed QEMU runtime. See UART output.'
                await self._terminate(session.process)
                return
        if name == 'stderr' and session.stderr_tail:
            # QEMU writes line-buffered diagnostics, but flush a trailing
            # fragment so the final error is never lost when the process exits.
            self._stderr_line(session, bytes(session.stderr_tail))
            session.stderr_tail.clear()
            self._trim(session, name)

    def _trim(self, session, name):
        buffer = getattr(session, name)
        excess = max(0, len(buffer) - self.output_limit)
        if excess:
            del buffer[:excess]
            key = name + '_offset'
            setattr(session, key, getattr(session, key) + excess)

    @staticmethod
    def _apply_gpio_write(session, address, value):
        register = GPIO_REGISTERS.get(address - GPIO_BASE)
        if register is None:
            return
        name, index, action = register
        value &= 0xffffffff
        state = session.gpio_out if name == 'out' else session.gpio_enable
        if action == 'assign':
            state[index] = value
        elif action == 'set':
            state[index] = state[index] | value
        else:
            state[index] = state[index] & ~value & 0xffffffff

    def _consume_stderr(self, session, chunk):
        # Trace output arrives line-buffered but a chunk can split a line; hold
        # the unfinished tail until its newline arrives. Non-trace stderr is the
        # only text retained for the diagnostics panel.
        data = session.stderr_tail + chunk
        lines = data.split(b'\n')
        session.stderr_tail = bytearray(lines.pop())
        for line in lines:
            self._stderr_line(session, line + b'\n')
        if len(session.stderr_tail) > STDERR_TAIL_LIMIT:
            self._stderr_line(session, bytes(session.stderr_tail))
            session.stderr_tail.clear()

    def _stderr_line(self, session, line):
        match = GPIO_WRITE_TRACE.search(line)
        if match:
            self._apply_gpio_write(session, int(match['address'], 16), int(match['value'], 16))
            return
        if TRACE_PREFIX in line:
            return
        session.stderr.extend(line)

    @staticmethod
    def _gpio_levels(session):
        output = (session.gpio_out[0] & 0xffffffff) | ((session.gpio_out[1] & 0xffffffff) << 32)
        enabled = (session.gpio_enable[0] & 0xffffffff) | ((session.gpio_enable[1] & 0xffffffff) << 32)
        enabled &= ((1 << GPIO_PINS) - 1) & ~GPIO_FLASH_MASK
        return [{'pin': pin, 'state': 1 if output >> pin & 1 else 0}
                for pin in range(GPIO_PINS) if enabled >> pin & 1]

    async def _terminate(self, process):
        if process.returncode is not None:
            return
        try:
            process.terminate()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(process.wait(), self.stop_timeout)
        except TimeoutError:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await asyncio.wait_for(process.wait(), self.stop_timeout)

    async def _watch(self, session):
        readers = [asyncio.create_task(self._drain(session, session.process.stdout, 'serial')),
                   asyncio.create_task(self._drain(session, session.process.stderr, 'stderr'))]
        try:
            async with asyncio.timeout(self.lifetime):
                session.returncode = await session.process.wait()
                await asyncio.gather(*readers)
            if session.status != 'error':
                session.status = 'stopped' if session.status == 'stopping' else 'exited'
            if session.returncode != 0 and session.status == 'exited':
                session.status = 'error'
                session.error = 'QEMU exited with a nonzero return code.'
        except TimeoutError:
            session.status = 'timeout'
            session.error = 'Native ESP32 runtime exceeded its lifetime limit.'
        except asyncio.CancelledError:
            session.status = 'stopped'
            raise
        except (OSError, RuntimeError) as error:
            session.status = 'error'
            session.error = 'QEMU UART/process monitoring failed: ' + str(error)[:500]
        finally:
            try:
                await asyncio.shield(self._terminate(session.process))
            finally:
                session.returncode = session.process.returncode
                for reader in readers:
                    reader.cancel()
                await asyncio.gather(*readers, return_exceptions=True)
                session.directory.cleanup()
                session.directory = None

    def _snapshot(self, session, project, cursor=None):
        running = session.process is not None and session.process.returncode is None and session.status == 'running'
        offset = session.serial_offset
        end = offset + len(session.serial)
        requested = offset if cursor is None else cursor
        start = min(max(requested, offset), end) - offset
        return {'project_id': session.project_id, 'run_id': session.run_id,
                'board': session.board, 'chip': 'esp32', 'runtime': 'qemu-native',
                'status': session.status, 'running': running, 'returncode': session.process.returncode if session.process else session.returncode,
                'artifact_id': session.artifact_id, 'project_revision': session.project_revision,
                'source_revision': session.source_revision,
                'stale': project['revision'] != session.project_revision or project['firmware']['revision'] != session.source_revision,
                'serial': bytes(session.serial[start:]).decode('utf-8', errors='replace'),
                'serial_encoding': 'utf-8', 'serial_offset': offset + start, 'serial_cursor': end,
                'serial_truncated': offset > 0 if cursor is None else requested < offset,
                'stderr': bytes(session.stderr).decode('utf-8', errors='replace'),
                'stderr_truncated': session.stderr_offset > 0, 'error': session.error,
                'gpio_available': True, 'gpio': self._gpio_levels(session),
                'simulation_scope': 'Native classic ESP32 CPU, UART0 and output GPIO pin levels; sensor buses, analog inputs and networking are not bridged.'}

    async def run(self, service, project_id, payload):
        from backend.wireup.hardware.board_flash import current_artifact
        async with self.lock:
            project = authorize(service, project_id, payload.runtime_token, payload.expected_revision, payload.source_revision)
            if project['board'] not in ('esp32-devkit-v1', 'esp32-devkit-c-v4'):
                fail(400, 'Native QEMU runtime supports classic ESP32 boards only.')
            if self.active(project_id):
                fail(409, 'Native ESP32 is already running for this project. Stop it before restarting.')
            if sum(self.active(key) for key in self.sessions) >= self.max_running:
                fail(429, 'Native ESP32 runtime concurrency limit reached.')
            project, board, artifact = current_artifact(service, project_id, payload)
            if payload.artifact_id is not None and payload.artifact_id != artifact['id']:
                fail(409, 'Only the current successfully compiled artifact can run.')
            binary = merged_flash(board, artifact)
            executable = qemu_executable()
            directory = tempfile.TemporaryDirectory(prefix='wireup-esp32-')
            session = Session(project_id, project['board'], artifact['id'], project['revision'], project['firmware']['revision'], directory=directory)
            self.sessions[project_id] = session
            try:
                (Path(directory.name) / 'flash.bin').write_bytes(binary)
                # A fixed relative drive filename avoids QEMU comma-option parsing of host paths.
                arguments = [executable, '-machine', 'esp32', '-display', 'none', '-serial', 'stdio',
                             '-monitor', 'none', '-nic', 'none', '-trace', GPIO_TRACE_OPTION]
                data_dir = qemu_data_dir(executable)
                if data_dir:
                    # Bundled binaries may sit beside, rather than inside, the
                    # upstream share/qemu tree that holds the ESP32 boot ROMs.
                    arguments += ['-L', data_dir]
                arguments += ['-drive', 'file=flash.bin,if=mtd,format=raw']
                spawn = asyncio.create_task(asyncio.create_subprocess_exec(
                    *arguments, cwd=directory.name, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                ))
                try:
                    session.process = await asyncio.wait_for(asyncio.shield(spawn), self.startup_timeout)
                except (TimeoutError, asyncio.CancelledError):
                    # Subprocess creation may finish after request cancellation; retain ownership.
                    async def reap_launch():
                        try:
                            session.process = await asyncio.wait_for(spawn, self.startup_timeout)
                            await self._terminate(session.process)
                            session.returncode = session.process.returncode
                        except (TimeoutError, OSError):
                            session.error = 'QEMU launch cleanup timed out or failed.'
                        finally:
                            directory.cleanup()
                            session.directory = None
                            session.status = 'error' if session.error else 'stopped'
                    session.status = 'stopping'
                    session.task = asyncio.create_task(reap_launch())
                    raise
                authorize(service, project_id, payload.runtime_token, payload.expected_revision, payload.source_revision)
                _, _, latest_artifact = current_artifact(service, project_id, payload)
                if latest_artifact['id'] != session.artifact_id:
                    fail(409, 'Compiled artifact changed while QEMU was starting.')
                session.status = 'running'
                session.task = asyncio.create_task(self._watch(session))
                # Allow immediate launch errors to surface without claiming firmware boot success.
                await asyncio.sleep(0)
                return self._snapshot(session, service.get_project(project_id))
            except BaseException as error:
                if session.task is None:
                    if session.process is not None:
                        await asyncio.shield(self._terminate(session.process))
                    directory.cleanup()
                    session.directory = None
                    session.status = 'error'
                elif session.status == 'running':
                    session.status = 'stopping'
                    await asyncio.shield(self._stop_session(session))
                if isinstance(error, TimeoutError):
                    fail(504, 'Native ESP32 QEMU startup timed out.')
                if isinstance(error, OSError):
                    fail(503, 'Native ESP32 QEMU could not be started.')
                raise
            finally:
                completed = [key for key in self.sessions if not self.active(key)]
                for key in completed[:-self.history_limit]:
                    self.sessions.pop(key, None)

    async def _stop_session(self, session):
        if session.process is not None:
            await self._terminate(session.process)
        if session.task is not None:
            await asyncio.shield(session.task)

    def _session(self, project_id, run_id=None):
        session = self.sessions.get(project_id)
        if session is None:
            fail(404, 'No native ESP32 run exists for this project.')
        if run_id is not None and run_id != session.run_id:
            fail(409, 'Native ESP32 run changed. Reload runtime results.')
        return session

    async def stop(self, service, project_id, payload):
        async with self.lock:
            project = authorize(service, project_id, payload.runtime_token, payload.expected_revision, payload.source_revision)
            session = self._session(project_id, payload.run_id)
            if self.active(project_id):
                session.status = 'stopping'
                await asyncio.shield(self._stop_session(session))
            return self._snapshot(session, project)

    async def results(self, service, project_id, token, expected_revision, source_revision, cursor=None, run_id=None):
        async with self.lock:
            project = authorize(service, project_id, token, expected_revision, source_revision)
            session = self._session(project_id, run_id)
            return self._snapshot(session, project, cursor)

    async def serial(self, service, project_id, payload):
        try:
            data = payload.data.encode('utf-8')
        except UnicodeError:
            fail(400, 'UART input must be valid UTF-8 text.')
        if len(data) > SERIAL_INPUT_LIMIT:
            fail(400, 'UART input must not exceed 4096 UTF-8 bytes.')
        async with self.lock:
            project = authorize(service, project_id, payload.runtime_token, payload.expected_revision, payload.source_revision)
            session = self._session(project_id, payload.run_id)
            if (not self.active(project_id) or session.status != 'running'
                    or session.process is None or session.process.returncode is not None):
                fail(409, 'Native ESP32 is not running.')
            if project['revision'] != session.project_revision or project['firmware']['revision'] != session.source_revision:
                fail(409, 'Native ESP32 run is stale. Stop and recompile before writing UART input.')
            try:
                session.process.stdin.write(data)
                await asyncio.wait_for(session.process.stdin.drain(), self.stop_timeout)
            except (OSError, RuntimeError):
                fail(502, 'QEMU UART input is closed.')
            except TimeoutError:
                fail(504, 'QEMU UART input timed out.')
            return {'project_id': project_id, 'run_id': session.run_id, 'bytes_written': len(data), 'gpio_available': True}

    async def close(self):
        async with self.lock:
            for session in list(self.sessions.values()):
                if self.active(session.project_id):
                    session.status = 'stopping'
                await asyncio.shield(self._stop_session(session))


def create_router(service, *, prefix=''):
    from backend.wireup.hardware.board_flash import until_disconnect
    from backend.wireup.hardware.hardware import local_connection

    async def local_only(connection: HTTPConnection, response: Response):
        if not local_connection(connection):
            fail(403, 'Native ESP32 API is local-only.')
        response.headers['Cache-Control'] = 'no-store'
        response.headers['Referrer-Policy'] = 'no-referrer'

    api = APIRouter(prefix=prefix, tags=['hardware'], dependencies=[Depends(local_only)])

    @api.post('/projects/{project_id}/native/run')
    async def run(project_id: str, payload: RunRequest, request: Request):
        return await until_disconnect(request, service.native.run(service, project_id, payload))

    @api.post('/projects/{project_id}/native/stop')
    async def stop(project_id: str, payload: StopRequest, request: Request):
        return await until_disconnect(request, service.native.stop(service, project_id, payload))

    @api.get('/projects/{project_id}/native/results')
    @api.get('/projects/{project_id}/native/serial')
    async def results(project_id: str, request: Request, expected_revision: int, source_revision: int,
                      cursor: int | None = None, run_id: str | None = None):
        if expected_revision < 1 or source_revision < 1 or (cursor is not None and cursor < 0):
            fail(400, 'Revisions must be positive and the UART cursor nonnegative.')
        return await service.native.results(service, project_id, request.headers.get('X-Runtime-Token'),
                                            expected_revision, source_revision, cursor, run_id)

    @api.post('/projects/{project_id}/native/serial')
    async def serial(project_id: str, payload: SerialRequest, request: Request):
        return await until_disconnect(request, service.native.serial(service, project_id, payload))

    api.add_event_handler('shutdown', service.native.close)
    return api
