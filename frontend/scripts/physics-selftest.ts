/**
 * Headless co-simulation self-test: real MuJoCo, real part models, a scripted
 * stand-in for the MCU. Run with `npm run test:physics`.
 */
import load from '@mujoco/mujoco'
import type { HardwareProject } from '../src/lib/hardware'
import { CoSimulation, type McuPort } from '../src/physics/cosim'
import type { Mujoco } from '../src/physics/mujoco'
import type { PhysicsWorld } from '../src/physics/world'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function project(components: HardwareProject['components'], wires: [string, string, string, string][]): HardwareProject {
  return {
    id: 'test', schema_version: 1, revision: 1, name: 'test', board: 'arduino-uno',
    components: [{ id: 'board', type: 'arduino-uno', x: 0, y: 0, rotation: 0, properties: {} }, ...components],
    wires: wires.map(([a, ap, b, bp], i) => ({ id: `w${i}`, from: { component: a, pin: ap }, to: { component: b, pin: bp }, color: 'red' })),
    firmware: { filename: 'sketch.ino', source: '', revision: 1 }, history: [], compiler: null, runtime_token: '', created_at: '', updated_at: '',
  }
}

/** A scripted MCU: pins we set by hand, edges we emit with exact times. */
class FakeMcu implements McuPort {
  t = 0
  levels = new Map<number, boolean>()
  duty = new Map<number, number>()
  sensors = new Map<string, Record<string, unknown>>()
  buttons = new Map<string, boolean>()
  cycles = 0
  private listeners = new Set<(pin: number, level: boolean, timeMs: number) => void>()
  timeS() { return this.t }
  running() { return true }
  digital(pin: number) { return this.levels.get(pin) ?? false }
  pwmDuty(pin: number) { return this.duty.has(pin) ? this.duty.get(pin)! : null }
  onEdge(listener: (pin: number, level: boolean, timeMs: number) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  sensor(id: string, values: Record<string, unknown>) { this.sensors.set(id, values) }
  button(id: string, pressed: boolean) { this.buttons.set(id, pressed) }
  powerCycle() { this.cycles++ }
  static resolvePin = (name: string) => /^\d+$/.test(name) ? Number(name) : /^A[0-5]$/.test(name) ? 14 + Number(name.slice(1)) : null
  edge(pin: number, level: boolean, tS: number) { this.levels.set(pin, level); for (const l of this.listeners) l(pin, level, tS * 1000) }
}

/** Run `seconds` of servo pulses at 50 Hz; `pulseAt(t)` gives the width in µs. */
function driveServo(sim: CoSimulation, mcu: FakeMcu, pin: number, seconds: number, pulseAt: (t: number) => number) {
  const start = mcu.t
  for (let frame = 0; frame * 0.02 < seconds; frame++) {
    const t0 = start + frame * 0.02
    const width = pulseAt(t0 - start) / 1e6
    mcu.t = t0; sim.sync(); mcu.edge(pin, true, t0)
    mcu.t = t0 + width; sim.sync(); mcu.edge(pin, false, t0 + width)
    mcu.t = t0 + 0.02; sim.sync()
  }
}

const usFor = (deg: number) => 544 + (2400 - 544) * deg / 180

function armWorld(servoModel: string, payload = 0.06): PhysicsWorld {
  return {
    world_xml: `<mujoco model="arm"><option timestep="0.001"/>
      <worldbody><light pos="0 0 2"/><geom name="floor" type="plane" size="1 1 0.05"/>
        <body name="base" pos="0 0 0.1">
          <geom type="cylinder" size="0.04 0.02" mass="0.3"/>
          <body name="upper" pos="0 0 0.04">
            <joint name="shoulder" type="hinge" axis="0 1 0" range="-90 90"/>
            <geom type="capsule" fromto="0 0 0 0.15 0 0" size="0.012" mass="0.08"/>
            <body name="hand" pos="0.15 0 0">
              <geom type="box" size="0.02 0.02 0.02" mass="${payload}"/>
            </body>
          </body>
        </body>
      </worldbody><contact><exclude body1="base" body2="upper"/></contact></mujoco>`,
    links: [{ component: 'servo1', joint: 'shoulder', model: servoModel, direction: -1 }],
    goals: [
      { id: 'reach', type: 'joint_reaches', joint: 'shoulder', target_deg: 30, tolerance_deg: 3, by_s: 2 },
      { id: 'no-stall', type: 'no_event', event: 'stall' },
      { id: 'no-brownout', type: 'no_event', event: 'brownout' },
    ],
  }
}

function armProject(supply: 'psu' | 'board') {
  const comps: HardwareProject['components'] = [{ id: 'servo1', type: 'servo', x: 0, y: 0, rotation: 0, properties: {} }]
  const wires: [string, string, string, string][] = [['servo1', 'PWM', 'board', '9']]
  if (supply === 'psu') {
    comps.push({ id: 'psu', type: 'power-supply', x: 0, y: 0, rotation: 0, properties: { voltage: 6, currentLimit: 3 } })
    wires.push(['servo1', 'V+', 'psu', 'SIG'], ['servo1', 'GND', 'psu', 'GND'], ['psu', 'GND', 'board', 'GND.1'])
  } else {
    wires.push(['servo1', 'V+', 'board', '5V'], ['servo1', 'GND', 'board', 'GND.2'])
  }
  return project(comps, wires)
}

async function main() {
  const mj = await load() as unknown as Mujoco

  // 1. MG996R lifts a 60 g hand on a 15 cm arm to 30° (command 90+30=120° with direction -1 → joint +30°?).
  {
    const sim = new CoSimulation(mj, armProject('psu'), armWorld('mg996r'), FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    check('arm: no wiring issues with a bench supply', sim.wiringIssues.length === 0, sim.wiringIssues.join(' | '))
    driveServo(sim, mcu, 9, 2.5, () => usFor(90 - 30))
    const r = sim.report()
    const q = r.actuators[0].final_deg as number
    check('arm: MG996R reaches the 30° command', Math.abs(q - 30) < 3, `final ${q}°, peak ${r.actuators[0].peak_current_a} A, torque use ${r.actuators[0].torque_use_pct}%`)
    check('arm: goals pass', r.passed, JSON.stringify(r.goals))
    const design = sim.designCheck()
    const torque = design.items.find(i => i.check === 'torque:servo1')
    check('arm: design check passes the MG996R', torque?.status === 'pass', torque?.detail)
    sim.dispose()
  }

  // 2. An SG90 cannot hold the same arm horizontal: the sim must say so.
  {
    const sim = new CoSimulation(mj, armProject('psu'), armWorld('sg90', 0.12), FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    const design = sim.designCheck()
    const torque = design.items.find(i => i.check === 'torque:servo1')
    check('sg90: design check fails the undersized servo', torque?.status === 'fail', torque?.detail)
    driveServo(sim, mcu, 9, 2.5, () => usFor(90 + 20))
    const r = sim.report()
    check('sg90: run reports a stall', r.events.some(e => e.kind === 'stall'), r.events.map(e => e.message).join(' | ').slice(0, 300))
    check('sg90: goals fail', !r.passed)
    sim.dispose()
  }

  // 3. MG996R on the board 5 V pin: wiring warning, and the polyfuse trips under a stalled load.
  {
    const sim = new CoSimulation(mj, armProject('board'), armWorld('mg996r', 0.6), FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    check('board-5V: warns about powering an MG996R from the board', sim.wiringIssues.some(w => w.includes('board 5V pin')), sim.wiringIssues.join(' | '))
    driveServo(sim, mcu, 9, 3, () => usFor(90 - 45))
    const r = sim.report()
    check('board-5V: rail sags and the board browns out or the fuse trips', r.events.some(e => e.kind === 'fuse_trip' || e.kind === 'brownout'), `${r.rails.map(x => `${x.rail} min ${x.min_v} V peak ${x.peak_a} A`).join('; ')} | ${r.events.map(e => e.kind).join(',')}`)
    sim.dispose()
  }

  // 4. No signal wire: the servo goes limp and the arm falls under gravity.
  {
    const p = armProject('psu'); p.wires = p.wires.filter(w => w.from.pin !== 'PWM')
    const sim = new CoSimulation(mj, p, armWorld('mg996r'), FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    check('no-signal: flags the unwired PWM', sim.wiringIssues.some(w => w.includes('signal')))
    driveServo(sim, mcu, 9, 1, () => usFor(60))
    const r = sim.report()
    check('no-signal: the limp arm falls until the hand hits the floor', (r.actuators[0].final_deg as number) > 40, `final ${r.actuators[0].final_deg}°`)
    sim.dispose()
  }

  // 5. Pen in a cup: gravity + contact + the body_in_site goal.
  {
    const world: PhysicsWorld = {
      world_xml: `<mujoco><option timestep="0.002"/><worldbody><geom type="plane" size="1 1 .1"/>
        <body name="stand" pos="0.2 0 0">
          <geom type="box" size="0.035 0.035 0.003" pos="0 0 0.003" mass="0.05"/>
          <geom type="box" size="0.003 0.035 0.05" pos="0.035 0 0.05" mass="0.02"/><geom type="box" size="0.003 0.035 0.05" pos="-0.035 0 0.05" mass="0.02"/>
          <geom type="box" size="0.035 0.003 0.05" pos="0 0.035 0.05" mass="0.02"/><geom type="box" size="0.035 0.003 0.05" pos="0 -0.035 0.05" mass="0.02"/>
          <site name="stand_zone" type="box" size="0.03 0.03 0.05" pos="0 0 0.05" rgba="0 1 0 0.2"/>
        </body>
        <body name="pen" pos="0.2 0 0.2"><freejoint/><geom type="cylinder" size="0.005 0.07" mass="0.012" friction="0.6"/></body>
      </worldbody></mujoco>`,
      links: [], goals: [{ id: 'pen-in-stand', type: 'body_in_site', body: 'pen', site: 'stand_zone', hold_s: 0.3 }],
    }
    const sim = new CoSimulation(mj, project([], []), world, FakeMcu.resolvePin)
    sim.advance(0.5); sim.advance(0.5)
    const r = sim.report()
    check('pen: a dropped pen lands in the stand', r.passed, JSON.stringify(r.goals))
    const pen = r.objects.find(o => o.body === 'pen')
    check('pen: the object journal says it fell from 0.2 m and first touched the stand', Boolean(pen && pen.touched[0]?.body === 'stand' && pen.touched[0].t > 0.1 && pen.max_z_m >= 0.199 && pen.final_m[2] < 0.1), JSON.stringify(pen))
    sim.dispose()
  }

  // 5b. IMU on a fixed mount tilted 10° about y reads gravity like a real MPU6050.
  {
    const world: PhysicsWorld = {
      world_xml: `<mujoco><worldbody><body name="mount" euler="0 10 0"><geom type="box" size="0.02 0.02 0.005" mass="0.01"/><site name="imu_site"/></body></worldbody></mujoco>`,
      links: [{ component: 'imu', site: 'imu_site' }],
    }
    const p = project([{ id: 'imu', type: 'mpu6050', x: 0, y: 0, rotation: 0, properties: {} }], [['imu', 'VCC', 'board', '5V'], ['imu', 'GND', 'board', 'GND.1']])
    const sim = new CoSimulation(mj, p, world, FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    mcu.t = 0.02; sim.sync()
    const imu = mcu.sensors.get('imu') as Record<string, number>
    const ok = Math.abs(imu.accelX + Math.sin(10 * Math.PI / 180)) < 0.01 && Math.abs(imu.accelZ - Math.cos(10 * Math.PI / 180)) < 0.01 && Math.abs(imu.gyroY) < 0.01
    check('imu: a 10° tilt reads accelX = -sin 10°, accelZ = cos 10° (in g), gyro 0', ok, JSON.stringify(imu))
    sim.dispose()
  }

  // 6. Self-balancing robot: TB6612 + two JGA25 motors + MPU6050, closed loop through the "firmware".
  {
    const world: PhysicsWorld = {
      world_xml: `<mujoco><option timestep="0.001"/><worldbody><geom type="plane" size="5 5 .1" friction="1 0.01 0.001"/>
        <body name="chassis" pos="0 0 0.035">
          <freejoint/>
          <geom type="box" size="0.05 0.08 0.01" pos="0 0 0.0" mass="0.25"/>
          <geom type="box" size="0.04 0.07 0.005" pos="0 0 0.12" mass="0.35"/>
          <geom type="cylinder" size="0.005 0.06" pos="0 0 0.06" mass="0.05"/>
          <site name="imu_site" pos="0 0 0.02"/>
          <body name="wheel_l" pos="0 0.095 0"><joint name="wl" type="hinge" axis="0 1 0"/><geom type="cylinder" size="0.034 0.012" euler="90 0 0" mass="0.05" friction="1.2"/></body>
          <body name="wheel_r" pos="0 -0.095 0"><joint name="wr" type="hinge" axis="0 1 0"/><geom type="cylinder" size="0.034 0.012" euler="90 0 0" mass="0.05" friction="1.2"/></body>
        </body>
      </worldbody></mujoco>`,
      links: [{ component: 'ml', joint: 'wl', model: 'jga25-370' }, { component: 'mr', joint: 'wr', model: 'jga25-370' }, { component: 'imu', site: 'imu_site' }],
      goals: [{ id: 'upright', type: 'body_upright', body: 'chassis', max_tilt_deg: 25 }],
    }
    const comps: HardwareProject['components'] = [
      { id: 'drv', type: 'motor-driver-tb6612fng', x: 0, y: 0, rotation: 0, properties: {} },
      { id: 'ml', type: 'dc-motor', x: 0, y: 0, rotation: 0, properties: {} },
      { id: 'mr', type: 'dc-motor', x: 0, y: 0, rotation: 0, properties: {} },
      { id: 'imu', type: 'mpu6050', x: 0, y: 0, rotation: 0, properties: {} },
      { id: 'bat', type: 'battery-lipo-2s', x: 0, y: 0, rotation: 0, properties: {} },
    ]
    const p = project(comps, [
      ['drv', 'AO1', 'ml', 'A'], ['drv', 'AO2', 'ml', 'B'], ['drv', 'BO1', 'mr', 'A'], ['drv', 'BO2', 'mr', 'B'],
      ['drv', 'PWMA', 'board', '5'], ['drv', 'AIN1', 'board', '7'], ['drv', 'AIN2', 'board', '8'],
      ['drv', 'PWMB', 'board', '6'], ['drv', 'BIN1', 'board', '9'], ['drv', 'BIN2', 'board', '10'],
      ['drv', 'STBY', 'board', '5V'], ['drv', 'VCC', 'board', '5V'], ['drv', 'VM', 'bat', '+'], ['drv', 'GND', 'board', 'GND.1'], ['bat', '−', 'board', 'GND.2'],
      ['imu', 'VCC', 'board', '5V'], ['imu', 'GND', 'board', 'GND.3'], ['imu', 'SDA', 'board', 'A4'], ['imu', 'SCL', 'board', 'A5'],
    ])
    p.board = 'arduino-uno'
    const sim = new CoSimulation(mj, p, world, FakeMcu.resolvePin)
    const mcu = new FakeMcu(); sim.attach(mcu); sim.restartWithMcu()
    check('balance: wiring is clean', sim.wiringIssues.length === 0, sim.wiringIssues.join(' | '))
    const lean = (deg: number) => {
      sim.restartWithMcu()
      const q = sim.world.data.qpos, r = deg * Math.PI / 180
      q[3] = Math.cos(r / 2); q[4] = 0; q[5] = Math.sin(r / 2); q[6] = 0
      sim.world.data.qvel.fill(0)
    }
    // Uncontrolled, an inverted pendulum falls.
    lean(3)
    for (let k = 1; k <= 300; k++) { mcu.t = 0.006 + k * 0.005; sim.sync() }
    check('balance: with motors off the robot falls over', sim.report().goals[0].passed === false, sim.report().goals[0].detail)
    // Full forward on both channels, with skids holding the chassis level: it drives +x.
    sim.dispose()
    const skidded = { ...world, world_xml: world.world_xml.replace('<site name="imu_site"', '<geom type="sphere" size="0.01" pos="0.045 0 -0.022" mass="0.005" condim="1"/><geom type="sphere" size="0.01" pos="-0.045 0 -0.022" mass="0.005" condim="1"/><site name="imu_site"') }
    const drive = new CoSimulation(mj, p, skidded, FakeMcu.resolvePin)
    drive.attach(mcu); mcu.t = 0; drive.restartWithMcu()
    for (const pin of [7, 9]) mcu.levels.set(pin, true)
    for (const pin of [8, 10]) mcu.levels.set(pin, false)
    mcu.duty.set(5, 1); mcu.duty.set(6, 1)
    const x0 = drive.world.data.qpos[0]
    for (let k = 1; k <= 400; k++) { mcu.t = k * 0.005; drive.sync(); if (process.env.DEBUG_DRIVE && k % 40 === 0) { const d = drive.world.data; console.log(`t=${mcu.t.toFixed(2)} x=${d.qpos[0].toFixed(3)} z=${d.qpos[2].toFixed(4)} quat=${Array.from(d.qpos.slice(3, 7)).map(v => v.toFixed(3))} wl=${d.qvel[6].toFixed(1)} ncon=${d.ncon}`) } }
    const rpm = (drive.liveActuators()[0] as { speed_rpm: number }).speed_rpm
    const vm = drive.report().rails.find(r => r.rail === 'bat:+')!.voltage_v
    const expected = 280 * vm / 12
    check('drive: AIN1 high spins the wheel near its no-load speed for the battery voltage', rpm > 0.75 * expected && rpm < 1.05 * expected, `${rpm.toFixed(0)} rpm at ${vm} V (no-load ≈ ${expected.toFixed(0)} rpm)`)
    check('drive: forward wheel rotation moves the robot +x', drive.world.data.qpos[0] - x0 > 0.5, `moved ${(drive.world.data.qpos[0] - x0).toFixed(3)} m in 2 s`)
    const design = drive.designCheck()
    check('balance: design check reports a balance item', design.items.some(i => i.check === 'balance'), design.items.find(i => i.check === 'balance')?.detail)
    drive.dispose()
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
  process.exit(failures ? 1 : 0)
}

void main()
