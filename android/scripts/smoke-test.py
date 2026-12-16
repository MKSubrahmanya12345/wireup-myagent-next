#!/usr/bin/env python3
"""End-to-end check of a running WireUp Android runtime.

    smoke-test.py <ui-origin> [timeout-seconds]

Used in two places: inside the rootfs image right after it is built, and
against the x86_64 APK running in an Android emulator (through adb forward).
It waits for the UI server, backend and local agent, then opens a real
project terminal (the backend's PTY) and runs opencode in it, which is the
same path the app's OpenCode tab takes.
"""
import base64
import json
import sys
import time
import urllib.request

origin = sys.argv[1].rstrip('/')
timeout = int(sys.argv[2]) if len(sys.argv) > 2 else 300


def call(method, path, body=None, timeout=10):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(origin + path, data=data, method=method,
                                 headers={'Content-Type': 'application/json'} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode('utf-8', 'replace')
        return resp.status, raw


deadline = time.time() + timeout
health = None
while time.time() < deadline:
    try:
        _, raw = call('GET', '/__wireup_health', timeout=5)
        health = json.loads(raw)
        if health['backend']['up'] and health['agent']['up']:
            break
    except Exception as exc:  # noqa: BLE001 - just keep polling
        health = {'error': str(exc)}
    time.sleep(3)
else:
    print('services did not come up in time:', json.dumps(health, indent=2))
    sys.exit(1)

print('health:', json.dumps(health))
assert health.get('opencode') and any(ch.isdigit() for ch in health['opencode']), f"opencode did not run: {health.get('opencode')}"

status, html = call('GET', '/')
assert status == 200 and '<html' in html.lower(), 'SPA index did not load'
print('index.html ok')

status, raw = call('GET', '/api/health')
print('api/health:', status, raw[:200])

status, raw = call('POST', '/api/hardware/projects', {'name': 'android-smoke'})
project = json.loads(raw)
project_id = project.get('id') or project.get('project', {}).get('id')
assert project_id, f'no project id in {raw[:300]}'
print('project:', project_id)

status, raw = call('POST', f'/api/hardware/project/{project_id}/terminal')
term = json.loads(raw)
session = term['session']
print('terminal session:', session, 'cwd', term.get('cwd'))


def send(text):
    call('POST', f'/api/hardware/project/{project_id}/terminal/{session}/input',
         {'data': base64.b64encode(text.encode()).decode()})


send('echo WIREUP_SHELL_OK; opencode --version; echo WIREUP_OC_EXIT=$?\r')
out = ''
end = time.time() + 120
while time.time() < end and 'WIREUP_OC_EXIT=' not in out:
    time.sleep(1)
    _, raw = call('GET', f'/api/hardware/project/{project_id}/terminal/{session}/output')
    out += base64.b64decode(json.loads(raw).get('data', '')).decode('utf-8', 'replace')
print('terminal output:\n' + out[-1500:])
assert 'WIREUP_SHELL_OK' in out, 'the project shell did not run'
assert 'WIREUP_OC_EXIT=0' in out, 'opencode did not run in the project terminal'
print('SMOKE TEST PASSED')
