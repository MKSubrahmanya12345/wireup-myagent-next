"""Workbench features built on the canonical project: build guide, priced BOM,
"Prove it" test evidence, KiCad netlist export and project management.

Everything here is deterministic and derived from the stored project, so the
same project always produces the same guide, cost and netlist.
"""
from __future__ import annotations

import copy
import hashlib
import secrets
import shutil
import uuid
from typing import Any
from urllib.parse import quote_plus

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from backend.wireup.accounts.hardware_auth import get_current_user_optional
from backend.wireup.hardware.preflight import (
    BOARD_PROFILES,
    _canonical_type,
    _pin_rail,
    analyze_preflight,
    build_electrical_nets,
    generate_bom_report,
)

# ── Prices ──────────────────────────────────────────────────────────────────
# Rough single-unit hobby prices in USD (genuine/clone mix). These are
# estimates for budgeting, not quotes; every row links to live supplier search.
PRICE_USD: dict[str, float] = {
    'arduino-uno': 27.0, 'arduino-nano': 24.0, 'arduino-mega': 48.0,
    'pi-pico': 4.0, 'pi-pico-w': 6.0, 'raspberry-pi-pico': 4.0, 'raspberry-pi-pico-w': 6.0,
    'esp32-devkit-v1': 8.0, 'esp32-devkit-c-v4': 10.0, 'esp32-s3': 15.0, 'esp32-c3': 6.0,
    'attiny85': 2.0,
    'led': 0.10, 'rgb-led': 0.35, 'led-bar-graph': 1.5, 'neopixel': 0.6, 'led-ring': 6.0,
    'neopixel-matrix': 12.0, 'resistor': 0.05, 'capacitor': 0.10, 'inductor': 0.30,
    'pushbutton': 0.15, 'slide-switch': 0.30, 'dip-switch-8': 0.80, 'potentiometer': 0.80,
    'slide-potentiometer': 1.5, 'servo': 3.0, 'buzzer': 0.60, 'hc-sr04': 2.0, 'dht22': 4.5,
    'dht11': 1.8, 'bmp280': 2.5, 'mpu6050': 3.0, 'ds1307': 2.0, 'ds3231': 3.5, 'ssd1306': 4.0,
    'ssd1306-i2c-4pin': 4.0, 'velxio-ssd1306-i2c-4pin': 4.0, 'lcd1602-i2c': 5.0,
    'lcd2004-i2c': 8.0, 'ili9341': 10.0, 'pir-motion-sensor': 2.0, 'photoresistor-sensor': 1.0,
    'ntc-temperature-sensor': 1.0, 'ky-040': 1.5, 'nrf24l01-plus': 2.5, 'dc-motor': 2.0,
    'battery-lipo-2s': 12.0, 'reg-buck-5v': 2.0, 'motor-driver-tb6612fng': 4.0,
    'relay-module': 2.0, 'membrane-keypad': 2.0, 'seven-segment': 0.8, 'stepper-motor': 6.0,
    'breadboard': 3.0, 'breadboard-half': 2.5, 'breadboard-mini': 1.5,
}
NON_PART_TYPES = {'ground', 'power', 'vcc', 'gnd', 'junction', 'label', 'text', 'net-label'}
JUMPER_WIRE_USD = 0.05
DEFAULT_PART_USD = 2.0


def supplier_links(part: str, value: str = '') -> list[dict[str, str]]:
    query = quote_plus(' '.join(x for x in (part, value if value not in ('Standard', '') else '') if x).strip())
    return [
        {'name': 'LCSC', 'url': f'https://www.lcsc.com/search?q={query}'},
        {'name': 'DigiKey', 'url': f'https://www.digikey.com/en/products/result?keywords={query}'},
        {'name': 'AliExpress', 'url': f'https://www.aliexpress.com/wholesale?SearchText={query}'},
    ]


def priced_bom(project: dict[str, Any], catalog=None) -> dict[str, Any]:
    """The BOM report plus unit/line estimates, supplier links and a total."""
    report = generate_bom_report(project, catalog)
    total = 0.0
    priced_items = []
    for row in report['items']:
        ctype = row['type'] or ''
        if ctype in NON_PART_TYPES:
            continue
        known = ctype in PRICE_USD
        unit = PRICE_USD.get(ctype, DEFAULT_PART_USD)
        line = round(unit * row['quantity'], 2)
        total += line
        priced_items.append({**row, 'unit_usd': unit, 'line_usd': line, 'price_known': known,
                             'suppliers': supplier_links(row['part'], row['value'])})
    wires = len(project.get('wires', []))
    if wires:
        line = round(wires * JUMPER_WIRE_USD, 2)
        total += line
        priced_items.append({'part': 'Jumper wire', 'type': 'jumper-wire', 'value': 'male-male',
                             'quantity': wires, 'designators': [], 'component_ids': [],
                             'unit_usd': JUMPER_WIRE_USD, 'line_usd': line, 'price_known': True,
                             'suppliers': supplier_links('jumper wire kit')})
    lines = ['Designators,Part,Type,Value,Quantity,Unit USD (est.),Line USD (est.)']
    for row in priced_items:
        cells = [' '.join(row['designators']), row['part'], row['type'], row['value'],
                 str(row['quantity']), f"{row['unit_usd']:.2f}", f"{row['line_usd']:.2f}"]
        lines.append(','.join('"' + str(c).replace('"', '""') + '"' for c in cells))
    lines.append(f'"","Estimated total","","","","","{total:.2f}"')
    return {
        **report,
        'items': priced_items,
        'currency': 'USD',
        'total_usd': round(total, 2),
        'estimate_note': 'Typical single-unit hobby prices; check the supplier links for live pricing.',
        'csv': '\n'.join(lines) + '\n',
    }


# ── Build guide ─────────────────────────────────────────────────────────────
def _step_id(*parts: Any) -> str:
    return hashlib.sha1('|'.join(str(p) for p in parts).encode()).hexdigest()[:12]


def _is_power_pin(pin: str) -> bool:
    upper = (pin or '').upper()
    return bool(_pin_rail(None, pin)) or upper in ('VCC', 'VDD', 'V+', '+', '-', 'GND', 'VSS', 'V-')


def build_guide(project: dict[str, Any], catalog=None) -> dict[str, Any]:
    bom = generate_bom_report(project, catalog)
    preflight = analyze_preflight(project, catalog)
    designators: dict[str, str] = {}
    for row in bom['items']:
        for cid, des in zip(row['component_ids'], row['designators']):
            designators[cid] = des

    def label(endpoint: dict[str, Any]) -> str:
        cid = str(endpoint.get('component', ''))
        return f"{designators.get(cid, cid)} {endpoint.get('pin', '')}".strip()

    board_name = (preflight.get('board_profile') or {}).get('name') or BOARD_PROFILES.get(project.get('board') or '', {}).get('name') or project.get('board') or 'your board'
    phases: list[dict[str, Any]] = []

    prep = [{
        'id': _step_id('prep', 'parts', bom['total_parts']),
        'title': f"Gather {bom['total_parts']} part{'s' if bom['total_parts'] != 1 else ''}",
        'detail': ', '.join(f"{r['quantity']}× {r['part']}{'' if r['value'] in ('Standard', r['type']) else ' (' + r['value'] + ')'}" for r in bom['items']) or 'No parts yet — ask the agent to design the circuit first.',
    }, {
        'id': _step_id('prep', 'tools'),
        'title': 'Lay out your bench',
        'detail': 'Breadboard, jumper wires, USB cable for the board and a multimeter. Keep everything unplugged while wiring.',
    }]
    errors = [f for f in preflight['findings'] if f.get('severity') == 'error']
    if errors:
        prep.append({
            'id': _step_id('prep', 'drc', *(f['code'] for f in errors)),
            'title': f'Fix {len(errors)} design-check error{"s" if len(errors) != 1 else ""} first',
            'detail': ' '.join(f"{f['title']}: {f.get('fix', '')}" for f in errors),
            'warn': True,
        })
    phases.append({'id': 'prep', 'title': 'Prep', 'steps': prep})

    power_steps, signal_steps = [], []
    for index, wire in enumerate(project.get('wires', [])):
        src, dst = wire.get('from') or {}, wire.get('to') or {}
        step = {
            'id': _step_id('wire', src.get('component'), src.get('pin'), dst.get('component'), dst.get('pin')),
            'title': f'{label(src)} → {label(dst)}',
            'detail': f"Wire #{index + 1}" + (f" · {wire['color']} jumper" if wire.get('color') and not str(wire['color']).startswith('#') else ''),
        }
        (power_steps if _is_power_pin(str(src.get('pin', ''))) or _is_power_pin(str(dst.get('pin', ''))) else signal_steps).append(step)
    if power_steps:
        power_steps.append({'id': _step_id('power', 'continuity', len(power_steps)), 'title': 'Continuity check',
                            'detail': 'With power off, beep between every supply rail and GND. There must be NO beep.'})
    phases.append({'id': 'power', 'title': 'Power & ground', 'steps': power_steps or [{
        'id': _step_id('power', 'none'), 'title': 'No power wiring', 'detail': 'This circuit has no explicit power or ground wires.'}]})
    phases.append({'id': 'signal', 'title': 'Signal wiring', 'steps': signal_steps or [{
        'id': _step_id('signal', 'none'), 'title': 'No signal wiring', 'detail': 'This circuit has no signal wires yet.'}]})

    firmware = project.get('firmware') or {}
    phases.append({'id': 'firmware', 'title': 'Firmware', 'steps': [
        {'id': _step_id('fw', 'compile', firmware.get('revision')), 'title': f"Compile {firmware.get('filename', 'the sketch')}",
         'detail': 'Use Compile in WireUp and make sure it finishes without errors.'},
        {'id': _step_id('fw', 'flash', project.get('board')), 'title': f'Connect {board_name} by USB and flash',
         'detail': 'Use “Connect board & flash” in the status bar, or upload from the Arduino IDE.'},
    ]})
    bench = [{'id': _step_id('bench', item), 'title': item.split(' — ')[0].split('. ')[0][:90], 'detail': item}
             for item in bom['checklist']]
    bench.append({'id': _step_id('bench', 'prove'), 'title': 'Compare with the simulation',
                  'detail': 'Run “Prove it” in WireUp and check the real board behaves like the passing test report.'})
    phases.append({'id': 'bench', 'title': 'Bench check', 'steps': bench})

    done = set(((project.get('workbench') or {}).get('build_done')) or [])
    total = sum(len(p['steps']) for p in phases)
    completed = 0
    for phase in phases:
        for step in phase['steps']:
            step['done'] = step['id'] in done
            completed += step['done']
    return {'project_id': project.get('id'), 'revision': project.get('revision', 1), 'board': board_name,
            'phases': phases, 'total': total, 'completed': completed}


# ── Prove it ────────────────────────────────────────────────────────────────
def proof_record(project: dict[str, Any], args: dict[str, Any], result: dict[str, Any], timestamp: str) -> dict[str, Any]:
    firmware = project.get('firmware') or {}
    return {
        'verified': bool(result.get('verified')),
        'steps_passed': result.get('steps_passed', 0),
        'steps_total': result.get('steps_total', 0),
        'steps': result.get('steps', []),
        'electrical_sanity': result.get('electrical_sanity'),
        'scope': result.get('scope'),
        'remediation': result.get('remediation'),
        'plan': [{k: v for k, v in step.items() if k in ('name', 'description', 'stimulus', 'actions', 'assertions', 'wait_ms', 'settle_ms')}
                 for step in (args.get('steps') or []) if isinstance(step, dict)],
        'firmware_revision': firmware.get('revision'),
        'project_revision': project.get('revision'),
        'circuit_fingerprint': circuit_fingerprint(project),
        'ran_at': timestamp,
    }


def circuit_fingerprint(project: dict[str, Any]) -> str:
    data = repr((sorted((c.get('id'), c.get('type')) for c in project.get('components', []) if isinstance(c, dict)),
                 sorted(repr(w.get('from')) + repr(w.get('to')) for w in project.get('wires', []) if isinstance(w, dict)),
                 (project.get('firmware') or {}).get('source', '')))
    return hashlib.sha1(data.encode()).hexdigest()[:16]


def proof_status(project: dict[str, Any]) -> dict[str, Any]:
    history = list(((project.get('workbench') or {}).get('proofs')) or [])
    latest = history[-1] if history else None
    stale = bool(latest and latest.get('circuit_fingerprint') != circuit_fingerprint(project))
    return {'project_id': project.get('id'), 'latest': latest, 'stale': stale,
            'history': [{k: h.get(k) for k in ('verified', 'steps_passed', 'steps_total', 'ran_at', 'firmware_revision')} for h in history]}


# ── KiCad netlist ───────────────────────────────────────────────────────────
FOOTPRINTS: dict[str, str] = {
    'resistor': 'Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal',
    'led': 'LED_THT:LED_D5.0mm',
    'rgb-led': 'LED_THT:LED_D5.0mm-4_RGB',
    'capacitor': 'Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm',
    'pushbutton': 'Button_Switch_THT:SW_PUSH_6mm',
    'potentiometer': 'Potentiometer_THT:Potentiometer_Bourns_3386P_Vertical',
    'buzzer': 'Buzzer_Beeper:Buzzer_12x9.5RM7.6',
    'servo': 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical',
    'dht22': 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical',
    'hc-sr04': 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical',
    'ssd1306': 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical',
    'lcd1602-i2c': 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical',
    'arduino-uno': 'Module:Arduino_UNO_R3',
    'arduino-nano': 'Module:Arduino_Nano',
    'pi-pico': 'Module:RaspberryPi_Pico_Common_THT',
    'esp32-devkit-v1': 'Module:ESP32-DevKitC',
}
# Map simulator pin names to footprint pad numbers where the footprint is standard.
PAD_MAP: dict[str, dict[str, str]] = {
    'resistor': {'1': '1', '2': '2'},
    'capacitor': {'1': '1', '2': '2'},
    'led': {'C': '1', 'K': '1', 'A': '2'},
    'pushbutton': {'1.l': '1', '2.l': '2', '1.r': '3', '2.r': '4'},
    'potentiometer': {'GND': '1', 'SIG': '2', 'VCC': '3'},
    'buzzer': {'1': '1', '2': '2'},
}
SKIP_TYPES = NON_PART_TYPES | {'breadboard', 'breadboard-half', 'breadboard-mini'}


def _sexpr(value: Any) -> str:
    return '"' + str(value).replace('\\', '\\\\').replace('"', '\\"') + '"'


def kicad_netlist(project: dict[str, Any], catalog=None, timestamp: str = '') -> str:
    """KiCad (export (version "E")) netlist importable by Pcbnew / KiCad 6+."""
    bom = generate_bom_report(project, catalog)
    components = {c['id']: c for c in project.get('components', []) if isinstance(c, dict) and 'id' in c}
    board_id = project.get('board') or ''
    refs: dict[str, tuple[str, str, str]] = {}  # cid -> (ref, value, type)
    for row in bom['items']:
        for cid, des in zip(row['component_ids'], row['designators']):
            ctype = _canonical_type((components.get(cid) or {}).get('type', '')) if cid in components else board_id
            if cid == 'board':
                ctype = _canonical_type(components.get('board', {}).get('type', board_id)) or board_id
            if ctype in SKIP_TYPES:
                continue
            refs[cid] = (des, row['value'] if row['value'] != 'Standard' else row['part'], ctype)

    out = ['(export (version "E")',
           f'  (design (source {_sexpr((project.get("name") or "wireup") + ".wireup")}) (date {_sexpr(timestamp)}) (tool "WireUp")',
           f'    (sheet (number "1") (name "/") (tstamps "/") (title_block (title {_sexpr(project.get("name") or "WireUp circuit")}) (company "Generated by WireUp"))))',
           '  (components']
    for cid, (ref, value, ctype) in refs.items():
        out.append(f'    (comp (ref {_sexpr(ref)}) (value {_sexpr(value)})'
                   + (f' (footprint {_sexpr(FOOTPRINTS[ctype])})' if ctype in FOOTPRINTS else '')
                   + f' (libsource (lib "wireup") (part {_sexpr(ctype or "part")}) (description {_sexpr(cid)}))'
                   + f' (property (name "WireUpId") (value {_sexpr(cid)})) (tstamps {_sexpr(_step_id(cid))}))')
    out.append('  )')

    # Breadboard strips merge nets but are not placed on a PCB.
    nets = build_electrical_nets(project)
    out.append('  (nets')
    code = 0
    for members in nets.values():
        nodes = [(cid, pin) for cid, pin in members if cid in refs]
        if len(nodes) < 1:
            continue
        code += 1
        rails = {r for cid, pin in nodes if (r := _pin_rail(board_id, pin))}
        name = sorted(rails)[0] if rails else f'Net-({refs[nodes[0][0]][0]}-{nodes[0][1]})'
        out.append(f'    (net (code {_sexpr(code)}) (name {_sexpr(name)})')
        for cid, pin in sorted(set(nodes)):
            ref, _value, ctype = refs[cid]
            pad = PAD_MAP.get(ctype, {}).get(pin, pin)
            out.append(f'      (node (ref {_sexpr(ref)}) (pin {_sexpr(pad)}) (pinfunction {_sexpr(pin)}))')
        out.append('    )')
    out.append('  )')
    out.append(')')
    return '\n'.join(out) + '\n'


# ── Router ──────────────────────────────────────────────────────────────────
class RenameProject(BaseModel):
    name: str


class StepDone(BaseModel):
    done: bool = True


def create_workbench_router(hardware_service) -> APIRouter:
    from backend.wireup.hardware.hardware import now, public

    router = APIRouter(prefix='/api/hardware', tags=['workbench'])

    async def authorize(project_id: str, current_user) -> dict[str, Any]:
        if current_user is None:
            return hardware_service.get_project(project_id)
        return await hardware_service.get_project_multitenant(project_id, str(current_user.id))

    def mutate(project_id: str, change, bump: bool = False) -> dict[str, Any]:
        with hardware_service.lock:
            project = hardware_service._load(project_id)
            change(project)
            if bump:
                project['revision'] = int(project.get('revision', 1)) + 1
                project['updated_at'] = now()
            hardware_service._save(project)
            return project

    @router.patch('/projects/{project_id}')
    async def rename_project(project_id: str, body: RenameProject, current_user=Depends(get_current_user_optional)):
        await authorize(project_id, current_user)
        name = body.name.strip()
        if not name or len(name) > 120:
            raise HTTPException(400, 'Project name must contain 1 to 120 characters.')
        project = mutate(project_id, lambda p: p.__setitem__('name', name), bump=True)
        if current_user is not None:
            await hardware_service._save_to_db(project, str(current_user.id))
        return public(project)

    @router.post('/projects/{project_id}/duplicate')
    async def duplicate_project(project_id: str, current_user=Depends(get_current_user_optional)):
        await authorize(project_id, current_user)
        with hardware_service.lock:
            source = hardware_service._load(project_id)
            clone = copy.deepcopy(source)
            clone['id'] = uuid.uuid4().hex
            clone['name'] = (source.get('name') or 'Untitled circuit')[:112] + ' (copy)'
            clone['revision'] = 1
            clone['runtime_token'] = secrets.token_urlsafe(32)
            clone['created_at'] = clone['updated_at'] = now()
            clone['history'] = []
            clone['_undo'] = []
            clone.pop('workbench', None)
            old_files = hardware_service._project_files_dir(project_id)
            new_files = hardware_service._project_files_dir(clone['id'])
            if old_files.is_dir():
                new_files.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(old_files, new_files, dirs_exist_ok=True)
            hardware_service._ensure_project_files(clone)
            hardware_service._save(clone)
        if current_user is not None:
            clone['_user_id'] = str(current_user.id)
            await hardware_service._save_to_db(clone, str(current_user.id))
        return public(clone)

    @router.get('/projects/{project_id}/build-guide')
    async def get_build_guide(project_id: str, current_user=Depends(get_current_user_optional)):
        project = await authorize(project_id, current_user)
        return build_guide(project, hardware_service.catalog)

    @router.put('/projects/{project_id}/build-guide/steps/{step_id}')
    async def set_step(project_id: str, step_id: str, body: StepDone, current_user=Depends(get_current_user_optional)):
        await authorize(project_id, current_user)
        if not step_id.isalnum() or len(step_id) > 40:
            raise HTTPException(400, 'Invalid step id.')

        def change(p):
            bench = p.setdefault('workbench', {})
            done = [s for s in bench.get('build_done', []) if s != step_id]
            if body.done:
                done.append(step_id)
            bench['build_done'] = done[-500:]
        project = mutate(project_id, change)
        return build_guide(public(project), hardware_service.catalog)

    @router.get('/projects/{project_id}/bom/priced')
    async def get_priced_bom(project_id: str, format: str = 'json', current_user=Depends(get_current_user_optional)):
        project = await authorize(project_id, current_user)
        report = priced_bom(project, hardware_service.catalog)
        if format.lower() == 'csv':
            return Response(report['csv'], media_type='text/csv; charset=utf-8',
                            headers={'Content-Disposition': 'attachment; filename="wireup-bom.csv"'})
        return report

    @router.get('/projects/{project_id}/proof')
    async def get_proof(project_id: str, current_user=Depends(get_current_user_optional)):
        project = await authorize(project_id, current_user)
        return proof_status(project)

    @router.get('/projects/{project_id}/export/kicad')
    async def export_kicad(project_id: str, current_user=Depends(get_current_user_optional)):
        project = await authorize(project_id, current_user)
        slug = ''.join(ch if ch.isalnum() else '-' for ch in (project.get('name') or 'wireup')).strip('-')[:60] or 'wireup'
        return Response(kicad_netlist(project, hardware_service.catalog, now()), media_type='application/x-kicad-netlist',
                        headers={'Content-Disposition': f'attachment; filename="{slug}.net"'})

    return router
