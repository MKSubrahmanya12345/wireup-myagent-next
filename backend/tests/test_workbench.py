import asyncio

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.wireup.hardware.hardware import HardwareService
from backend.wireup.hardware.workbench import (
    build_guide, create_workbench_router, kicad_netlist, priced_bom, proof_record, proof_status,
)


def run(coro):
    return asyncio.run(coro)


def blink(service):
    project = service.create_project('Blink', 'arduino-uno')
    run(service.command(project['id'], 'add_component', {'type': 'led', 'id': 'led1'}))
    run(service.command(project['id'], 'add_component', {'type': 'resistor', 'id': 'r1', 'properties': {'value': '220'}}))
    return run(service.command(project['id'], 'wire_circuit', {'batch': [
        {'from': {'component': 'board', 'pin': '13'}, 'to': {'component': 'r1', 'pin': '1'}},
        {'from': {'component': 'r1', 'pin': '2'}, 'to': {'component': 'led1', 'pin': 'A'}},
        {'from': {'component': 'led1', 'pin': 'C'}, 'to': {'component': 'board', 'pin': 'GND'}},
    ]}))['project']


def client_for(service):
    app = FastAPI()
    app.include_router(create_workbench_router(service))
    return TestClient(app)


def test_priced_bom_totals_and_links(tmp_path):
    service = HardwareService(tmp_path)
    bom = priced_bom(blink(service), service.catalog)
    types = {row['type']: row for row in bom['items']}
    assert types['arduino-uno']['unit_usd'] > 0
    assert types['jumper-wire']['quantity'] == 3
    assert bom['total_usd'] == round(sum(r['line_usd'] for r in bom['items']), 2)
    assert all(row['suppliers'][0]['url'].startswith('https://') for row in bom['items'])
    assert 'Estimated total' in bom['csv']


def test_build_guide_phases_and_progress(tmp_path):
    service = HardwareService(tmp_path)
    project = blink(service)
    guide = build_guide(project, service.catalog)
    assert [p['id'] for p in guide['phases']] == ['prep', 'power', 'signal', 'firmware', 'bench']
    power_titles = [s['title'] for s in guide['phases'][1]['steps']]
    assert any('GND' in t for t in power_titles)
    assert len(guide['phases'][2]['steps']) == 2
    assert guide['completed'] == 0

    client = client_for(service)
    step = guide['phases'][0]['steps'][0]['id']
    updated = client.put(f"/api/hardware/projects/{project['id']}/build-guide/steps/{step}", json={'done': True}).json()
    assert updated['completed'] == 1
    again = client.get(f"/api/hardware/projects/{project['id']}/build-guide").json()
    assert again['phases'][0]['steps'][0]['done'] is True
    undone = client.put(f"/api/hardware/projects/{project['id']}/build-guide/steps/{step}", json={'done': False}).json()
    assert undone['completed'] == 0
    assert client.put(f"/api/hardware/projects/{project['id']}/build-guide/steps/bad..id", json={}).status_code in (400, 404)


def test_rename_and_duplicate(tmp_path):
    service = HardwareService(tmp_path)
    project = blink(service)
    client = client_for(service)
    renamed = client.patch(f"/api/hardware/projects/{project['id']}", json={'name': '  Night light '})
    assert renamed.status_code == 200 and renamed.json()['name'] == 'Night light'
    assert client.patch(f"/api/hardware/projects/{project['id']}", json={'name': ' '}).status_code == 400
    copy = client.post(f"/api/hardware/projects/{project['id']}/duplicate").json()
    assert copy['id'] != project['id'] and copy['name'] == 'Night light (copy)'
    assert copy['wires'] == service.get_project(project['id'])['wires']
    assert len(service.list_projects()['projects']) == 2


def test_kicad_netlist_has_components_and_nets(tmp_path):
    service = HardwareService(tmp_path)
    project = blink(service)
    net = kicad_netlist(project, service.catalog, 'now')
    assert net.startswith('(export (version "E")')
    assert '(ref "R1")' in net and '(ref "D1")' in net and '(ref "MCU1")' in net
    assert 'LED_THT:LED_D5.0mm' in net
    assert '(name "GND")' in net
    # LED anode maps to pad 2, cathode to pad 1.
    assert '(node (ref "D1") (pin "2") (pinfunction "A"))' in net
    assert net.count('(') == net.count(')')
    response = client_for(service).get(f"/api/hardware/projects/{project['id']}/export/kicad")
    assert response.status_code == 200 and 'attachment' in response.headers['content-disposition']


def test_proof_staleness(tmp_path):
    service = HardwareService(tmp_path)
    project = blink(service)
    result = {'verified': True, 'steps_passed': 1, 'steps_total': 1, 'steps': [{'ok': True}]}
    stored = service._load(project['id'])
    stored['workbench'] = {'proofs': [proof_record(stored, {'steps': [{'name': 'blink'}]}, result, 't0')]}
    service._save(stored)
    status = client_for(service).get(f"/api/hardware/projects/{project['id']}/proof").json()
    assert status['latest']['verified'] is True and status['stale'] is False
    run(service.command(project['id'], 'add_component', {'type': 'buzzer', 'id': 'bz1'}))
    run(service.command(project['id'], 'wire_circuit', {'batch': [
        {'from': {'component': 'board', 'pin': '8'}, 'to': {'component': 'bz1', 'pin': '1'}}]}))
    assert proof_status(service.get_project(project['id']))['stale'] is True
