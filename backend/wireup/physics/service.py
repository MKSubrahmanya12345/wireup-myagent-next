"""Physics worlds for WireUp projects.

The AI writes a MuJoCo MJCF world for the project (the robot, the objects it
handles, the room it works in) and links circuit parts to it: servos and
motors to joints, sensors to sites. The browser runtime compiles the world
with MuJoCo and co-simulates it with the firmware and the electronics; this
module validates, stores and relays.
"""

from __future__ import annotations

import copy
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from fastapi import HTTPException

PART_SPECS = json.loads((Path(__file__).with_name('part_specs.json')).read_text(encoding='utf-8'))

MAX_WORLD_BYTES = 400_000
MAX_LINKS = 48
MAX_GOALS = 24

LINKABLE = {
    'servo': 'servo', 'dc-motor': 'dc_motor', 'stepper-motor': 'stepper', 'biaxial-stepper': 'stepper',
    'mpu6050': 'imu', 'hc-sr04': 'distance', 'pushbutton': 'switch', 'pushbutton-6mm': 'switch', 'tilt-switch': 'switch',
    'hx711': 'load_cell', 'potentiometer': 'pot', 'slide-potentiometer': 'pot',
}
NEEDS_JOINT = {'servo', 'dc_motor', 'stepper', 'pot'}
GOAL_TYPES = {
    'body_in_site': ('body', 'site'), 'body_upright': ('body', 'max_tilt_deg'), 'body_above': ('body', 'min_z_m'), 'body_lifted': ('body', 'min_z_m'),
    'joint_reaches': ('joint', 'target_deg'), 'contact': ('body_a', 'body_b'), 'no_event': ('event',),
    'body_moves': ('body', 'min_distance_m'),
}
EVENTS = {'brownout', 'stall', 'fuse_trip', 'overcurrent', 'driver_overcurrent', 'skipped_steps', 'joint_limit'}

PHYSICS_COMMANDS = frozenset({
    'set_physics_world', 'read_physics_world', 'check_physics_design', 'run_physics', 'read_physics', 'push_physics_body',
})


def fail(status: int, detail: str):
    raise HTTPException(status, detail)


REFERENCE = """WireUp physics worlds — how to build one

WireUp co-simulates the firmware (the real compiled binary in the MCU emulator), the electronics
(supply rails with internal resistance, current limits, polyfuses, brown-out) and a MuJoCo rigid-body
world, in lockstep every millisecond. You write the world; the part models (servos, motors, drivers,
supplies, sensors) are fixed datasheet models — see `part_specs`.

1. WORLD (`world_xml`): a complete MuJoCo MJCF document. Units: metres, kilograms, seconds; z is up;
   angles in degrees (MJCF default). Everything must be inline: no <include>, no mesh/texture files
   (inline <mesh vertex="…" face="…"/> is fine). Model the real thing at real size and mass:
   - Every link that a servo moves is a <body> with a <joint type="hinge" axis="…" range="lo hi"/>.
     Give geoms real masses (mass="0.055" for an MG996R case) or density.
   - Include the actuators' own mass where they sit (part_specs gives case size and mass).
   - Objects the robot handles (pens, balls, boxes) are free bodies: <body><freejoint/>…</body>, with
     realistic mass and friction (friction="1 0.005 0.0001" for rubber pads, 0.4–0.6 for plastic).
   - Grippers: two finger bodies on slide joints, or a hinge jaw. Friction pads matter.
   - Mark goal zones and sensor mounts with <site>: a box/cylinder site for "the pen stand opening",
     a site at the MPU6050 position (its axes are the chip's X/Y/Z), a site for an HC-SR04 whose +Z
     points along the sound beam, a site with a size (volume) for a contact switch.
   - A link that sits on a base welded to the world (no joint) WILL collide with it. Leave clearance
     or add <contact><exclude body1="base" body2="upper_arm"/></contact>.
   - Use <option timestep="0.001"/> for servo-driven mechanisms (0.002 at most).
2. LINKS (`links`): tie each circuit component to the world. The component's type decides how:
   - servo        → {"component":"servo1","joint":"shoulder","model":"mg996r","zero_deg":90,"direction":1}
                    The servo command (0–180°, from the pulse width the firmware sends) minus zero_deg,
                    times direction, is the joint target in degrees. Slide joints need "horn_radius_m".
   - dc-motor     → {"component":"m1","joint":"wheel_left","model":"jga25-370","direction":1}
                    Driven through a TB6612FNG or L293D on the canvas (wired to the motor's A/B pins).
   - stepper-motor→ {"component":"st1","joint":"base_yaw","model":"nema17"}  (via an A4988)
   - mpu6050      → {"component":"imu","site":"imu_site"}       accel (g) + gyro (°/s) at the site
   - hc-sr04      → {"component":"sonar","site":"sonar_site"}   range along the site's +Z (2–400 cm)
   - pushbutton / tilt-switch → {"component":"limit1","site":"limit_site","threshold_n":0.5}  closes on contact force
   - hx711        → {"component":"scale","site":"pan_site"}     weight in grams from the force at the site
   - potentiometer→ {"component":"pot1","joint":"knee"}         joint angle → 0–1023 across the joint range
3. GOALS (`goals`): what "it works" means, checked every step:
   body_in_site {body, site, hold_s?|at_s?} · body_upright {body, max_tilt_deg, from_s?, to_s?} ·
   body_above {body, min_z_m, from_s?, to_s?} (stays above) · body_lifted {body, min_z_m, by_s?} (gets lifted to) · joint_reaches {joint, target_deg, tolerance_deg?, by_s?} ·
   contact {body_a, body_b, by_s?} · body_moves {body, min_distance_m, by_s?} ·
   no_event {event: brownout|stall|fuse_trip|overcurrent|driver_overcurrent|skipped_steps|joint_limit}
4. DISTURBANCES (`disturbances`): [{"at_s":3,"body":"chassis","force_n":[2,0,0],"duration_s":0.1}]
   push tests for balancing robots. PAYLOADS (`payloads`): [{"body":"gripper","mass_kg":0.015}] extra
   mass the static torque check should assume is carried.

Workflow: set_physics_world → fix every compile problem, overlap and wiring issue it reports →
check_physics_design (torque margins at the worst pose, power budget, balance) → pick parts and wiring
that pass → write firmware → compile_firmware → run_physics {duration_s} → read the goals, events and
actuator table, fix, repeat. The run report also has `objects`: for every loose object, what touched it
first and when (a palm hitting the pen before the fingers close shows up here), when it tipped over, its
highest point and where it ended. Repeated events are merged (`repeats`, `until`). The user watches the same world live in the 3D bench.
Wire servos and motors to a supply that can feed them (part_specs: stall current), never the board
5V pin for anything bigger than an SG90, and join every supply's ground to the board GND.
"""


def reference() -> dict[str, Any]:
    return {'guide': REFERENCE, 'part_specs': PART_SPECS}


def _names(root: ET.Element, tag: str) -> set[str]:
    return {el.get('name') for el in root.iter(tag) if el.get('name')}


def _bad(problems: list[str], message: str):
    problems.append(message)


def validate_world(project: dict, args: dict) -> dict:
    """Structural checks before the world reaches MuJoCo. Raises 400 with every problem found."""
    problems: list[str] = []
    xml = args.get('world_xml')
    if not isinstance(xml, str) or not xml.strip():
        fail(400, 'world_xml must be a complete MuJoCo MJCF document.')
    if len(xml.encode('utf-8')) > MAX_WORLD_BYTES:
        fail(400, f'world_xml is larger than {MAX_WORLD_BYTES // 1000} kB.')
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as error:
        fail(400, f'world_xml is not well-formed XML: {error}.')
    if root.tag != 'mujoco':
        fail(400, f'The root element must be <mujoco>, not <{root.tag}>.')
    for el in root.iter():
        if el.tag == 'include':
            _bad(problems, '<include> is not supported: put everything in one document.')
        if el.get('file') and el.tag in ('mesh', 'texture', 'hfield', 'skin', 'model'):
            _bad(problems, f'<{el.tag} file="{el.get("file")}"> loads a file; only inline data works (e.g. <mesh vertex="…" face="…"/>).')
        if el.tag == 'plugin' or el.tag == 'extension':
            _bad(problems, f'<{el.tag}> (engine plugins) is not available in the browser build.')
    joints = _names(root, 'joint')
    sites = _names(root, 'site')
    bodies = _names(root, 'body') | {'world'}
    parts = {part['id']: part for part in project.get('components', [])}

    links = args.get('links', [])
    if not isinstance(links, list) or len(links) > MAX_LINKS:
        fail(400, f'links must be a list of at most {MAX_LINKS} entries.')
    clean_links = []
    seen = set()
    for index, link in enumerate(links):
        if not isinstance(link, dict) or not isinstance(link.get('component'), str):
            _bad(problems, f'links[{index}] needs "component" (a canvas component id).')
            continue
        cid = link['component']
        part = parts.get(cid)
        if part is None:
            others = ', '.join(sorted(k for k in parts if k != 'board')) or 'none'
            _bad(problems, f'links[{index}]: component "{cid}" is not on the canvas (components: {others}).')
            continue
        kind = LINKABLE.get(part['type'])
        if kind is None:
            _bad(problems, f'links[{index}]: {cid} is a {part["type"]}, which has no physical coupling. Linkable: {", ".join(sorted(LINKABLE))}.')
            continue
        if cid in seen:
            _bad(problems, f'{cid} is linked twice.')
            continue
        seen.add(cid)
        if kind in NEEDS_JOINT:
            if not isinstance(link.get('joint'), str):
                _bad(problems, f'{cid} ({part["type"]}) needs "joint".')
            elif link['joint'] not in joints:
                _bad(problems, f'{cid}: joint "{link["joint"]}" is not in world_xml (named joints: {", ".join(sorted(joints)) or "none"}).')
        else:
            if not isinstance(link.get('site'), str):
                _bad(problems, f'{cid} ({part["type"]}) needs "site".')
            elif link['site'] not in sites:
                _bad(problems, f'{cid}: site "{link["site"]}" is not in world_xml (named sites: {", ".join(sorted(sites)) or "none"}).')
        allowed = {'component', 'joint', 'site', 'model', 'zero_deg', 'direction', 'horn_radius_m', 'threshold_n'}
        extra = set(link) - allowed
        if extra:
            _bad(problems, f'{cid}: unknown link fields {sorted(extra)} (allowed: {sorted(allowed)}).')
        for key in ('zero_deg', 'horn_radius_m', 'threshold_n'):
            if key in link and not isinstance(link[key], (int, float)):
                _bad(problems, f'{cid}: {key} must be a number.')
        if 'direction' in link and link['direction'] not in (1, -1):
            _bad(problems, f'{cid}: direction must be 1 or -1.')
        model = link.get('model')
        if model is not None:
            table = {'servo': 'servos', 'dc_motor': 'dc_motors', 'stepper': 'steppers'}.get(kind)
            known = {entry['model'] for entry in PART_SPECS.get(table, [])} if table else set()
            if not table:
                _bad(problems, f'{cid}: "model" only applies to servos, DC motors and steppers.')
            elif re.sub(r'[^a-z0-9-]', '', str(model).lower()) not in known and str(model).lower() not in known:
                _bad(problems, f'{cid}: unknown {kind} model "{model}". Known: {", ".join(sorted(known))}.')
        clean_links.append({k: v for k, v in link.items() if k in allowed})

    goals = args.get('goals', [])
    if not isinstance(goals, list) or len(goals) > MAX_GOALS:
        fail(400, f'goals must be a list of at most {MAX_GOALS} entries.')
    for index, goal in enumerate(goals):
        if not isinstance(goal, dict) or goal.get('type') not in GOAL_TYPES:
            _bad(problems, f'goals[{index}]: type must be one of {", ".join(GOAL_TYPES)}.')
            continue
        for field in GOAL_TYPES[goal['type']]:
            if field not in goal:
                _bad(problems, f'goals[{index}] ({goal["type"]}) needs "{field}".')
        for field, names, label in (('body', bodies, 'body'), ('body_a', bodies, 'body'), ('body_b', bodies, 'body'), ('site', sites, 'site'), ('joint', joints, 'joint')):
            if field in goal and goal[field] not in names:
                _bad(problems, f'goals[{index}]: {label} "{goal[field]}" is not in world_xml.')
        if goal['type'] == 'no_event' and goal.get('event') not in EVENTS:
            _bad(problems, f'goals[{index}]: event must be one of {", ".join(sorted(EVENTS))}.')
    disturbances = args.get('disturbances', [])
    if not isinstance(disturbances, list) or len(disturbances) > 20:
        fail(400, 'disturbances must be a list of at most 20 entries.')
    for index, d in enumerate(disturbances):
        force = d.get('force_n') if isinstance(d, dict) else None
        if not isinstance(d, dict) or d.get('body') not in bodies or not isinstance(d.get('at_s'), (int, float)) or not (isinstance(force, list) and len(force) == 3 and all(isinstance(v, (int, float)) for v in force)):
            _bad(problems, f'disturbances[{index}] needs at_s (s), body (a body in world_xml) and force_n [x, y, z] in newtons.')
    payloads = args.get('payloads', [])
    if not isinstance(payloads, list) or len(payloads) > 10:
        fail(400, 'payloads must be a list of at most 10 entries.')
    for index, p in enumerate(payloads):
        if not isinstance(p, dict) or p.get('body') not in bodies or not isinstance(p.get('mass_kg'), (int, float)) or p['mass_kg'] <= 0:
            _bad(problems, f'payloads[{index}] needs body (in world_xml) and a positive mass_kg.')
    if problems:
        fail(400, 'The physics world has problems:\n- ' + '\n- '.join(problems))
    return {'world_xml': xml, 'links': clean_links, 'goals': goals, 'disturbances': disturbances, 'payloads': payloads}


def _strip_report(report: dict) -> dict:
    slim = {k: v for k, v in report.items() if k != 'telemetry'}
    telemetry = report.get('telemetry') or []
    slim['telemetry_points'] = len(telemetry)
    return slim


async def handle(service, project_id: str, name: str, args: dict, runtime_token: str | None):
    if name == 'set_physics_world':
        with service.lock:
            project = service._load(project_id)
            service._check_revision(project, args)
            world = validate_world(project, args)
            previous = project.get('physics') or {}
            world['revision'] = int(previous.get('revision', 0)) + 1
            project['physics'] = world
            project['revision'] += 1
            project['updated_at'] = _now()
            project['history'] = (project['history'] + [{'revision': project['revision'], 'operation': 'set_physics_world', 'timestamp': project['updated_at']}])[-200:]
            service._save(project)
            saved_revision = project['revision']
        result: dict[str, Any] = {'saved': True, 'revision': saved_revision, 'physics_revision': world['revision'], 'links': len(world['links']), 'goals': len(world['goals'])}
        result['compile'] = await _relay(service, project_id, 'physics_load', {'world': world}, optional=True)
        compiled = result['compile']
        if isinstance(compiled, dict) and compiled.get('loaded') is False and compiled.get('error'):
            result['next_step'] = 'MuJoCo rejected the world; fix it and call set_physics_world again.'
        elif isinstance(compiled, dict) and compiled.get('loaded'):
            issues = (compiled.get('wiring_issues') or []) + (compiled.get('warnings') or [])
            result['next_step'] = ('Fix the issues listed, then ' if issues else '') + 'call check_physics_design.'
        return result
    project = service.get_project(project_id)
    world = project.get('physics')
    if name == 'read_physics_world':
        return {'world': world, 'has_world': bool(world)}
    if not world:
        fail(409, 'This project has no physics world yet. Call physics_reference, then set_physics_world.')
    # Commands that reach the browser runtime need the same token as run_simulation.
    service.authorize_runtime(project, runtime_token)
    if name == 'check_physics_design':
        return await _relay(service, project_id, 'physics_check', {})
    if name == 'read_physics':
        live = await _relay(service, project_id, 'physics_read', {}, optional=True)
        if isinstance(live, dict) and isinstance(live.get('report'), dict):
            live['report'] = _strip_report(live['report'])
        return {'live': live, 'last_run': world.get('last_run')}
    if name == 'push_physics_body':
        force = args.get('force_n')
        if not isinstance(args.get('body'), str) or not (isinstance(force, list) and len(force) == 3 and all(isinstance(v, (int, float)) for v in force)):
            fail(400, 'push_physics_body needs body and force_n [x, y, z] (newtons).')
        return await _relay(service, project_id, 'physics_push', {'body': args['body'], 'force_n': force, 'duration_s': float(args.get('duration_s', 0.1))})
    if name == 'run_physics':
        duration = float(args.get('duration_s', 5))
        if not (0.1 <= duration <= 60):
            fail(400, 'duration_s must be between 0.1 and 60 seconds of simulated time.')
        compiled = project.get('compiler') or {}
        artifact = compiled.get('artifact')
        if not artifact:
            fail(409, 'Compile the firmware (compile_firmware) before run_physics.')
        if artifact.get('source_revision') != project['firmware']['revision']:
            fail(409, 'The compiled firmware is stale. Call compile_firmware again before run_physics.')
        runtime_project = copy.deepcopy(project)
        runtime_project.pop('runtime_token', None)
        report = await _relay(service, project_id, 'physics_run', {'duration_s': duration, 'project': runtime_project, 'artifact': artifact}, timeout=duration * 4 + 30)
        if isinstance(report, dict):
            try:
                with service.lock:
                    stored = service._load(project_id)
                    if stored.get('physics'):
                        stored['physics']['last_run'] = {**_strip_report(report), 'duration_s': duration, 'firmware_revision': project['firmware']['revision'], 'at': _now()}
                        service._save(stored)
            except Exception:  # The report is still returned; storage is best-effort.
                pass
        return report
    fail(400, f'Unknown physics command {name}.')


async def _relay(service, project_id: str, name: str, args: dict, *, optional: bool = False, timeout: float | None = None):
    runtime = service.runtime
    if project_id not in getattr(runtime, 'sessions', {}):
        if optional:
            return {'loaded': None, 'note': 'The WireUp app is not open on this project, so the world was saved but not compiled yet. Open the project (3D bench) to compile and run it.'}
        fail(503, 'Open the project in the WireUp app: the physics engine runs in its 3D bench.')
    try:
        response = await runtime.command(project_id, name, args, timeout=timeout)
    except HTTPException as error:
        if optional and error.status_code == 502:
            return {'loaded': False, 'error': str(error.detail)}
        raise
    return response.get('result') if isinstance(response, dict) else response


def _now() -> str:
    from backend.wireup.hardware.hardware import now
    return now()
