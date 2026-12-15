# Physics co-simulation: from a prompt to a robot you can watch

WireUp runs three simulations in lockstep, every simulated millisecond:

1. **Firmware.** The real compiled binary runs in the MCU emulator (AVR or RP2040). It is not a model of your code.
2. **Electronics.** Supplies have internal resistance, current limits and polyfuses. Regulators have dropout. Grounds are checked, and the MCU browns out when its rail sags.
3. **Physics.** A MuJoCo rigid-body world that your agent writes: links, masses, joints, friction, the objects to handle and the goal zones.

Parts are datasheet models, fixed in WireUp:

| Part | Model |
| --- | --- |
| Servos | SG90, MG90S, MG996R, DS3218 |
| DC motors | TT, N20, JGA25-370, driven through a TB6612FNG or L293D |
| Steppers | NEMA 17, driven through an A4988 |
| Sensors | MPU6050, HC-SR04, HX711, pots, limit switches |

The agent never hand-tunes a part model. It builds the world, wires the circuit and writes the firmware. Then it reads what happened and fixes its own design.

The world renders in the **3D Bench** tab of a project, in the desktop app and on the site. That tab is the 2D ↔ 3D switch. It shows centre-of-mass and inertia overlays, contact forces, live joint labels, rail meters, goals and events. A push tool applies disturbances.

## Connect an agent

Run the WireUp desktop app, then open the project you want to work on. Physics runs in the app's 3D Bench, so the app must be open.

**Claude Code**

```bash
claude mcp add --transport http wireup http://127.0.0.1:8000/api/mcp/http
```

**Any other MCP client** (Streamable HTTP):

```json
{ "mcpServers": { "wireup": { "type": "http", "url": "http://127.0.0.1:8000/api/mcp/http" } } }
```

Loopback needs no token. From another machine, set `WIREUP_MCP_TOKEN` on the backend and send it as `Authorization: Bearer …`.

You do not need Gazebo, a separate MuJoCo server or a SPICE server. WireUp ships the physics engine (MuJoCo 4.1, WebAssembly), the electrical model and the renderer. External CAD tools are optional. Meshes must be inline (`<mesh vertex=… face=…/>`), so a CAD export has to be turned into vertices first.

## The workflow the agent follows

The full guide is what the `physics_reference` tool returns. In short:

1. `status`, then `select_project` / `create_project`.
2. `search_components`, then `build_scene` with the board, servos, a supply that can feed them, the wires and the firmware.
3. `physics_reference`, then `set_physics_world` with:
   - `world_xml`: MJCF at real size and mass;
   - `links`: which servo drives which joint, which sensor sits at which site;
   - `goals`: what success is.
4. `check_physics_design`. It reports:
   - worst-pose gravity torque plus the torque to reach full speed, against each servo's stall torque;
   - grip force and the mass that grip can hold;
   - the supply budget for holding and for every servo stalled at once.
5. `compile_firmware`, then `run_physics {duration_s}`. It returns:
   - pass/fail goals;
   - events (stall, brownout, fuse trip, joint limit, supply limit; repeats are merged);
   - a per-actuator table (peak torque, current, tracking error);
   - `objects`: what touched each loose object first and when, when it tipped, its highest point and where it ended.
6. Fix the world, wiring or firmware, then repeat until every goal passes.

## Worked example: "a robotic arm to pick my pens and drop them in my pen stand"

[`examples/pen-sorting-arm/`](examples/pen-sorting-arm/) is a complete run made through the MCP tools.

**Circuit** ([`circuit.json`](examples/pen-sorting-arm/circuit.json))
- Arduino Uno.
- 5 servos: MG996R for the base yaw, shoulder and elbow; MG90S for the wrist; SG90 for the gripper.
- A 6 V / 5 A bench supply, with its ground joined to the Uno GND.

**World** ([`world.xml`](examples/pen-sorting-arm/world.xml), [`physics.json`](examples/pen-sorting-arm/physics.json))
- A 4-DOF arm with 13 cm links.
- A parallel gripper: two slide fingers coupled by an equality constraint, driven through a 10 mm horn.
- A 14 cm, 10 g pen standing on the desk.
- A pen stand with a goal site inside it.

**Firmware** ([`sketch.ino`](examples/pen-sorting-arm/sketch.ino)): Servo.h with smoothstep moves through IK waypoints.

**Goals**
- The fingers touch the pen.
- The pen is lifted to 0.13 m.
- The pen stays in the stand for 0.5 s.
- No brownout and no fuse trip.

What the loop caught on the way:

- **First run.** The `objects` journal showed `touched: desk @0.00, gripper @1.475, finger_r @1.475` and `tipped_at_s: 1.77`. The palm hit the top of the pen before the fingers closed. The approach was moved above the pen, followed by a descent.
- **Design check.** The shoulder had a 1.7× margin when accelerating at full speed. That is a warning, which is fine for slow smoothstep moves.
- **Power.** Holding draws 0.8 A, but all five servos stalled at once draw 8.85 A. When every servo slams to its start angle at power-up, the 5 A supply current-limits for about 20 ms. That happens on a real bench too.
- **Final run.** All five goals pass. The pen is gripped at 2.78 s, reaches 0.13 m at 3.87 s and sits in the stand from about 7 s.

## Development checks

```bash
npm --prefix frontend run test:physics   # 19 physics/electrical checks against real MuJoCo
npm --prefix frontend run physics:specs  # regenerate backend/wireup/physics/part_specs.json
.venv/bin/python -m pytest backend/tests/test_physics.py
```
