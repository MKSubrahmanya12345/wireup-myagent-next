import asyncio

import pytest
from fastapi import HTTPException

from backend.wireup.hardware.hardware import HardwareService, RuntimeBridge
from backend.wireup.physics.service import PART_SPECS, reference, validate_world
from backend.tests.test_hardware import FakeCompiler

ARM = """<mujoco model="desk arm"><option timestep="0.001"/><worldbody>
  <geom name="desk" type="plane" size="1 1 0.05"/>
  <body name="base" pos="0 0 0.05"><geom type="cylinder" size="0.04 0.02" mass="0.3"/>
    <body name="upper" pos="0 0 0.05"><joint name="shoulder" type="hinge" axis="0 1 0" range="-90 90"/>
      <geom type="capsule" fromto="0 0 0 0.15 0 0" size="0.012" mass="0.08"/><site name="tip" pos="0.15 0 0"/>
    </body></body>
  <body name="pen" pos="0.2 0 0.01"><freejoint/><geom type="cylinder" size="0.005 0.07" mass="0.012"/></body>
  <body name="stand" pos="0.3 0 0"><geom type="box" size="0.03 0.03 0.003" mass="0.05"/><site name="stand_zone" type="box" size="0.03 0.03 0.05" pos="0 0 0.05"/></body>
</worldbody></mujoco>"""


@pytest.fixture
def service(tmp_path):
    return HardwareService(tmp_path / 'projects', compiler=FakeCompiler(), runtime=RuntimeBridge(timeout=0.2))


def project_with_servo(service):
    project = service.create_project(board='arduino-uno')
    asyncio.run(service.command(project['id'], 'add_component', {'id': 'servo1', 'type': 'servo'}))
    asyncio.run(service.command(project['id'], 'add_component', {'id': 'led1', 'type': 'led'}))
    return service.get_project(project['id'])


def test_reference_carries_the_simulator_part_tables():
    ref = reference()
    assert 'set_physics_world' in ref['guide']
    models = {s['model'] for s in ref['part_specs']['servos']}
    assert {'sg90', 'mg996r'} <= models
    mg = next(s for s in PART_SPECS['servos'] if s['model'] == 'mg996r')
    assert mg['stall_current_a'] == 2.5 and mg['stall_torque_kgcm'] == 9.4


def test_validate_world_reports_every_problem_at_once(service):
    project = project_with_servo(service)
    with pytest.raises(HTTPException) as caught:
        validate_world(project, {
            'world_xml': ARM,
            'links': [
                {'component': 'servo1', 'joint': 'elbow'},
                {'component': 'led1', 'joint': 'shoulder'},
                {'component': 'ghost', 'joint': 'shoulder'},
            ],
            'goals': [{'type': 'body_in_site', 'body': 'pen', 'site': 'cup'}, {'type': 'fly'}],
        })
    detail = caught.value.detail
    assert 'joint "elbow" is not in world_xml' in detail
    assert 'led1 is a led, which has no physical coupling' in detail
    assert 'component "ghost" is not on the canvas' in detail
    assert 'site "cup" is not in world_xml' in detail
    assert 'type must be one of' in detail


def test_validate_world_rejects_files_and_bad_xml(service):
    project = project_with_servo(service)
    with pytest.raises(HTTPException, match='not well-formed'):
        validate_world(project, {'world_xml': '<mujoco><worldbody>', 'links': []})
    with pytest.raises(HTTPException, match='loads a file'):
        validate_world(project, {'world_xml': '<mujoco><asset><mesh name="m" file="arm.stl"/></asset></mujoco>', 'links': []})
    with pytest.raises(HTTPException, match='root element'):
        validate_world(project, {'world_xml': '<robot name="x"/>', 'links': []})
    with pytest.raises(HTTPException, match='unknown servo model'):
        validate_world(project, {'world_xml': ARM, 'links': [{'component': 'servo1', 'joint': 'shoulder', 'model': 'sg9000'}]})


def test_set_physics_world_saves_with_revision_and_reports_app_closed(service):
    project = project_with_servo(service)
    world = {
        'world_xml': ARM,
        'links': [{'component': 'servo1', 'joint': 'shoulder', 'model': 'mg996r', 'direction': -1}],
        'goals': [{'id': 'pen', 'type': 'body_in_site', 'body': 'pen', 'site': 'stand_zone', 'hold_s': 0.5}],
        'expected_revision': project['revision'],
    }
    result = asyncio.run(service.command(project['id'], 'set_physics_world', world))
    assert result['saved'] and result['revision'] == project['revision'] + 1 and result['physics_revision'] == 1
    assert result['compile']['loaded'] is None and 'not open' in result['compile']['note']
    stored = service.get_project(project['id'])
    assert stored['physics']['links'][0]['joint'] == 'shoulder'
    assert stored['history'][-1]['operation'] == 'set_physics_world'
    again = asyncio.run(service.command(project['id'], 'read_physics_world', {}))
    assert again['has_world'] and again['world']['goals'][0]['id'] == 'pen'
    with pytest.raises(HTTPException) as stale:
        asyncio.run(service.command(project['id'], 'set_physics_world', world))
    assert stale.value.status_code == 409


def test_runtime_commands_need_a_world_and_the_app(service):
    project = project_with_servo(service)
    with pytest.raises(HTTPException) as none:
        asyncio.run(service.command(project['id'], 'check_physics_design', {}, runtime_token=project['runtime_token']))
    assert none.value.status_code == 409 and 'no physics world' in none.value.detail
    asyncio.run(service.command(project['id'], 'set_physics_world', {'world_xml': ARM, 'links': [{'component': 'servo1', 'joint': 'shoulder'}]}))
    with pytest.raises(HTTPException) as closed:
        asyncio.run(service.command(project['id'], 'check_physics_design', {}, runtime_token=project['runtime_token']))
    assert closed.value.status_code == 503 and '3D bench' in closed.value.detail
    with pytest.raises(HTTPException) as uncompiled:
        asyncio.run(service.command(project['id'], 'run_physics', {'duration_s': 2}, runtime_token=project['runtime_token']))
    assert uncompiled.value.status_code == 409 and 'compile_firmware' in uncompiled.value.detail


def test_run_physics_relays_firmware_and_stores_the_summary(service):
    project = project_with_servo(service)
    asyncio.run(service.command(project['id'], 'set_physics_world', {'world_xml': ARM, 'links': [{'component': 'servo1', 'joint': 'shoulder'}]}))
    asyncio.run(service.command(project['id'], 'compile_firmware', {}))
    sent = {}

    class FakeRuntime:
        sessions = {project['id']: object()}

        async def command(self, project_id, name, args, timeout=None):
            sent.update(name=name, args=args, timeout=timeout)
            return {'status': 'acknowledged', 'result': {'passed': True, 'sim_time_s': 3.0, 'goals': [], 'events': [], 'telemetry': [{'t': 0}] * 5}}

    service.runtime = FakeRuntime()
    report = asyncio.run(service.command(project['id'], 'run_physics', {'duration_s': 3}, runtime_token=project['runtime_token']))
    assert report['passed'] and sent['name'] == 'physics_run'
    assert sent['args']['artifact']['id'] == 'test-artifact' and 'runtime_token' not in sent['args']['project']
    assert sent['timeout'] >= 3 * 4
    last = service.get_project(project['id'])['physics']['last_run']
    assert last['passed'] and last['telemetry_points'] == 5 and 'telemetry' not in last


def test_physics_tools_are_in_the_mcp_catalog_and_legacy_prototype_tools_are_not():
    from backend.wireup.agent.mcp_tools import TOOL_NAMES
    for name in ('physics_reference', 'set_physics_world', 'check_physics_design', 'run_physics', 'read_physics', 'push_physics_body'):
        assert name in TOOL_NAMES
    assert 'create_physical_prototype' not in TOOL_NAMES and 'run_physical_prototype' not in TOOL_NAMES
