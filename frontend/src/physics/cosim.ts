/**
 * Firmware ⇄ electronics ⇄ physics co-simulation.
 *
 * The MCU emulator runs the real compiled firmware. Every physics step this
 * engine reads what the firmware is driving (servo pulse widths, H-bridge
 * inputs, STEP edges), turns it into joint torques through the datasheet part
 * models, loads the power rails with the currents those parts draw, steps
 * MuJoCo, and writes the sensors (IMU, sonar, switches, load cell,
 * potentiometer) back into the emulated parts the firmware reads.
 */
import type { HardwareProject } from '../lib/hardware'
import type { Mujoco, MjModel, MjData } from './mujoco'
import { Nets, PowerNetwork, type PinResolver, type Rail } from './electrical'
import {
  DRIVERS, G, SERVOS, dcMotorSpec, dcMotorTorque, round, servoSpec, servoTorque, stepperAvailableTorque, stepperSpec,
  type DcMotorSpec, type DriverSpec, type ServoSpec, type StepperSpec,
} from './specs'
import { JNT, OBJ, compileWorld, isDescendant, type CompiledLink, type CompiledWorld, type PhysicsGoal, type PhysicsWorld } from './world'

/** What the bridge needs from the MCU emulator. */
export interface McuPort {
  /** Simulated MCU time, seconds since its last reset. */
  timeS(): number
  running(): boolean
  /** Level the MCU drives on a pin (null if unknown). */
  digital(pin: number): boolean | null
  /** analogWrite duty 0..1 if the pin is a hardware-PWM output, else null. */
  pwmDuty(pin: number): number | null
  onEdge(listener: (pin: number, level: boolean, timeMs: number) => void): () => void
  sensor(componentId: string, values: Record<string, unknown>): void
  button(componentId: string, pressed: boolean): void
  /** Restart the firmware after a brown-out ends. */
  powerCycle(): void
}

type PinRef = { kind: 'mcu'; pin: number; name: string } | { kind: 'const'; level: number; name: string } | { kind: 'open'; name: string }

/** `repeats`/`until`: the same event recurring within half a second, merged into one entry. */
export type CoSimEvent = { t: number; kind: string; component?: string; message: string; repeats?: number; until?: number }

type ServoState = {
  link: CompiledLink; spec: ServoSpec; signal: PinRef; rail: Rail | null; grounded: boolean
  pulseUs: number | null; pulseAt: number; target: number; torque: number; current: number
  saturatedFor: number; saturatedSteps: number; steps: number; stalled: boolean
  peakCurrent: number; currentSum: number; peakTorque: number; maxError: number
}

type MotorState = {
  link: CompiledLink; spec: DcMotorSpec
  driver: { part: string; spec: DriverSpec; in1: PinRef; in2: PinRef; pwm: PinRef; enable: PinRef; vm: Rail | null; mode: 'tb6612' | 'l293d' } | null
  direct: { a: PinRef; b: PinRef } | null
  rail: Rail | null
  voltage: number; current: number; torque: number; overFor: number; shutdown: boolean; shutdownUntil: number
  peakCurrent: number; currentSum: number; steps: number; peakTorque: number
  contactSamples: number; samples: number
}

type StepperState = {
  link: CompiledLink; spec: StepperSpec; step: PinRef; dir: PinRef; enable: PinRef; sleep: PinRef; ms: PinRef[]
  rail: Rail | null; driverId: string | null
  stepCount: number; lastSlip: number; skipped: number; torque: number; current: number; peakTorque: number
}

type SensorState = { link: CompiledLink; lastPressed: boolean; last: Record<string, number> }

export type TelemetrySample = {
  t: number
  joints: Record<string, { q: number; target: number | null; torque: number; current: number }>
  rails: Record<string, number>
  mcu_v: number
}

export type GoalResult = { id: string; type: string; passed: boolean; detail: string }

export type CoSimReport = {
  passed: boolean
  sim_time_s: number
  goals: GoalResult[]
  events: CoSimEvent[]
  actuators: Record<string, unknown>[]
  rails: ReturnType<PowerNetwork['summary']>
  mcu: { min_v: number; brownouts: number }
  wiring_issues: string[]
  warnings: string[]
  telemetry: TelemetrySample[]
  /** What happened to each loose (free-joint) object: what touched it, when it tipped, where it ended. */
  objects: ObjectReport[]
}

export type ObjectReport = {
  body: string
  start_m: number[]
  final_m: number[]
  max_z_m: number
  moved_m: number
  tilt_deg: number
  tipped_at_s: number | null
  /** First touch by each other body, in order. Bodies touching it at t = 0 are what it rests on. */
  touched: { body: string; t: number }[]
  /** Closest any actuated part of the robot came to it, and when (centre to nearest geom surface, approx.). */
  closest_robot: { body: string; distance_m: number; t: number } | null
}

type ObjectState = {
  body: number; start: number[]; z0: number[]; maxZ: number; tippedAt: number | null
  touched: Map<number, number>; closest: { body: number; distance: number; t: number } | null
}

const SENSOR_PERIOD = 0.005
const TELEMETRY_PERIOD = 0.01
const TELEMETRY_CAPACITY = 6000
const EVENT_MERGE_S = 0.5
const MAX_EVENTS = 200
const SERVO_SIGNAL_TIMEOUT = 0.1

export class CoSimulation {
  readonly world: CompiledWorld
  readonly power: PowerNetwork
  readonly nets: Nets
  readonly wiringIssues: string[] = []
  readonly warnings: string[]
  private servos: ServoState[] = []
  private motors: MotorState[] = []
  private steppers: StepperState[] = []
  private sensors: SensorState[] = []
  private port: McuPort | null = null
  private unsubscribe: (() => void) | null = null
  private rising = new Map<number, number>()
  private mcuEpoch = 0
  private lastMcuTime = 0
  private physicsZero = 0
  private nextSensor = 0
  private nextTelemetry = 0
  private telemetry: TelemetrySample[] = []
  private events: CoSimEvent[] = []
  private eventCounts = new Map<string, number>()
  private openEvents = new Map<string, CoSimEvent>()
  private objects: ObjectState[] = []
  private robotBodies: number[] = []
  private brownedOut = false
  private brownouts = 0
  private mcuMinV = Infinity
  private initialQpos: Float64Array
  private initialQvel: Float64Array
  private goalState = new Map<number, Record<string, number | boolean>>()
  private startCom = new Map<number, [number, number, number]>()
  private disturbanceUntil = new Map<number, { until: number; force: [number, number, number] }>()
  private disturbancesFired = new Set<number>()
  private limitHits = new Set<number>()
  disposed = false

  constructor(private mj: Mujoco, readonly project: HardwareProject, readonly spec: PhysicsWorld, private resolvePin: PinResolver) {
    this.world = compileWorld(mj, spec, project)
    this.warnings = [...this.world.warnings]
    this.nets = new Nets(project)
    this.power = new PowerNetwork(project, this.nets)
    this.wiringIssues.push(...this.power.warnings)
    this.initialQpos = Float64Array.from(this.world.data.qpos)
    this.initialQvel = Float64Array.from(this.world.data.qvel)
    this.objects = this.findObjects()
    this.bind()
    this.robotBodies = this.findRobotBodies()
    this.reset()
  }

  // ── Topology ──────────────────────────────────────────────────────────────

  private pinRef(component: string, pin: string): PinRef {
    const name = `${component}.${pin}`
    if (!this.nets.connected(component, pin)) return { kind: 'open', name }
    const pins = this.nets.boardPins(component, pin, this.resolvePin)
    if (pins.length) return { kind: 'mcu', pin: pins[0], name: `${name}→${this.nets.boardPinNames(component, pin)[0]}` }
    if (this.nets.net(component, pin) === this.power.boardGround) return { kind: 'const', level: 0, name: `${name}→GND` }
    if (this.power.railOf(component, pin)) return { kind: 'const', level: 1, name: `${name}→rail` }
    return { kind: 'open', name }
  }

  private bind() {
    const parts = new Map(this.project.components.map(part => [part.id, part]))
    for (const link of this.world.links) {
      const part = parts.get(link.component)!
      const props = part.properties ?? {}
      if (link.kind === 'servo') {
        const spec = servoSpec(link.model ?? props.model)
        const signal = this.pinRef(part.id, this.nets.connected(part.id, 'PWM') ? 'PWM' : 'SIG')
        const rail = this.power.railOf(part.id, 'V+')
        const grounded = this.power.groundedToBoard(part.id, 'GND')
        if (signal.kind !== 'mcu') this.wiringIssues.push(`${part.id}: the servo signal (PWM) is not wired to a board GPIO, so it never receives a pulse.`)
        if (!rail) this.wiringIssues.push(`${part.id}: V+ is not connected to any supply, so the servo has no power.`)
        else if (rail.spec.voc > spec.max_v + 0.05) this.wiringIssues.push(`${part.id}: V+ is on ${rail.label} (${rail.spec.voc} V), above the ${spec.max_v} V ${spec.label} tolerates. It would burn out.`)
        if (!grounded) this.wiringIssues.push(`${part.id}: GND does not reach the board GND, so the servo cannot read the signal (no common ground).`)
        if (rail && rail.id.startsWith('board:') && spec.stall_current_a > 0.5) this.wiringIssues.push(`${part.id}: ${spec.label} is powered from the board ${rail.id.slice(6)} pin. At stall it draws ${spec.stall_current_a} A, more than the board can supply: expect brown-out resets. Use a separate 5–6 V supply with a common ground.`)
        this.servos.push({ link, spec, signal, rail, grounded, pulseUs: null, pulseAt: -Infinity, target: 0, torque: 0, current: 0, saturatedFor: 0, saturatedSteps: 0, steps: 0, stalled: false, peakCurrent: 0, currentSum: 0, peakTorque: 0, maxError: 0 })
      } else if (link.kind === 'dc_motor') {
        this.motors.push(this.bindMotor(link, part.id, props))
      } else if (link.kind === 'stepper') {
        this.steppers.push(this.bindStepper(link, part.id, props))
      } else {
        this.sensors.push({ link, lastPressed: false, last: {} })
        if (link.kind === 'imu' || link.kind === 'distance' || link.kind === 'load_cell') {
          const vcc = this.power.railOf(part.id, 'VCC')
          if (!vcc) this.wiringIssues.push(`${part.id}: VCC is not powered, so the ${part.type} would not answer.`)
          if (!this.power.groundedToBoard(part.id, 'GND')) this.wiringIssues.push(`${part.id}: GND does not reach the board GND.`)
        }
      }
    }
  }

  private bindMotor(link: CompiledLink, id: string, props: Record<string, unknown>): MotorState {
    const spec = dcMotorSpec(link.model ?? props.model, props)
    const state: MotorState = { link, spec, driver: null, direct: null, rail: null, voltage: 0, current: 0, torque: 0, overFor: 0, shutdown: false, shutdownUntil: 0, peakCurrent: 0, currentSum: 0, steps: 0, peakTorque: 0, contactSamples: 0, samples: 0 }
    const netA = this.nets.connected(id, 'A') ? this.nets.net(id, 'A') : null
    const netB = this.nets.connected(id, 'B') ? this.nets.net(id, 'B') : null
    if (!netA || !netB) { this.wiringIssues.push(`${id}: both motor terminals (A and B) must be wired.`); return state }
    for (const driver of this.project.components) {
      const dspec = DRIVERS[driver.type]
      if (!dspec) continue
      const channels = driver.type === 'motor-driver-tb6612fng'
        ? [{ o1: 'AO1', o2: 'AO2', in1: 'AIN1', in2: 'AIN2', pwm: 'PWMA', en: 'STBY', vm: 'VM' }, { o1: 'BO1', o2: 'BO2', in1: 'BIN1', in2: 'BIN2', pwm: 'PWMB', en: 'STBY', vm: 'VM' }]
        : [{ o1: 'OUT1', o2: 'OUT2', in1: 'IN1', in2: 'IN2', pwm: 'EN1', en: 'EN1', vm: 'VCC2' }, { o1: 'OUT3', o2: 'OUT4', in1: 'IN3', in2: 'IN4', pwm: 'EN2', en: 'EN2', vm: 'VCC2' }]
      for (const ch of channels) {
        const o1 = this.nets.connected(driver.id, ch.o1) ? this.nets.net(driver.id, ch.o1) : null
        const o2 = this.nets.connected(driver.id, ch.o2) ? this.nets.net(driver.id, ch.o2) : null
        if (!o1 || !o2) continue
        const forward = o1 === netA && o2 === netB
        const reverse = o1 === netB && o2 === netA
        if (!forward && !reverse) continue
        const vm = this.power.railOf(driver.id, ch.vm)
        const in1 = this.pinRef(driver.id, forward ? ch.in1 : ch.in2)
        const in2 = this.pinRef(driver.id, forward ? ch.in2 : ch.in1)
        state.driver = { part: driver.id, spec: dspec, in1, in2, pwm: this.pinRef(driver.id, ch.pwm), enable: this.pinRef(driver.id, ch.en), vm, mode: driver.type === 'motor-driver-tb6612fng' ? 'tb6612' : 'l293d' }
        state.rail = vm
        if (!vm) this.wiringIssues.push(`${driver.id}: ${ch.vm} (motor supply) is not powered, so ${id} cannot turn.`)
        else if (vm.spec.voc > spec.nominal_v * 1.5) this.wiringIssues.push(`${id}: ${vm.label} (${vm.spec.voc} V) is well above the motor's ${spec.nominal_v} V rating.`)
        if (!this.power.groundedToBoard(driver.id, 'GND')) this.wiringIssues.push(`${driver.id}: GND does not reach the board GND (no common ground).`)
        for (const ref of [in1, in2]) if (ref.kind === 'open') this.wiringIssues.push(`${driver.id}: ${ref.name} is not wired; the input floats low.`)
        if (state.driver.mode === 'tb6612' && state.driver.enable.kind === 'open') this.wiringIssues.push(`${driver.id}: STBY is not wired. The TB6612 stays in standby (outputs off) until STBY is pulled HIGH.`)
        if (state.driver.mode === 'tb6612' && state.driver.pwm.kind === 'open') this.wiringIssues.push(`${driver.id}: ${ch.pwm} is not wired; the channel stays in short brake.`)
        if (!this.power.railOf(driver.id, driver.type === 'motor-driver-tb6612fng' ? 'VCC' : 'VCC1')) this.wiringIssues.push(`${driver.id}: the logic supply (${driver.type === 'motor-driver-tb6612fng' ? 'VCC' : 'VCC1'}) is not powered.`)
        if (spec.stall_current_a > dspec.continuous_a) this.warnings.push(`${id}: stall current ${spec.stall_current_a} A exceeds the ${dspec.label} channel rating (${dspec.continuous_a} A continuous). Hard starts and stalls will trip its protection.`)
        return state
      }
    }
    // No driver: motor terminals straight on GPIOs or rails.
    const a = this.pinRef(id, 'A'), b = this.pinRef(id, 'B')
    state.direct = { a, b }
    if (a.kind === 'mcu' || b.kind === 'mcu') this.wiringIssues.push(`${id}: the motor is wired straight to a GPIO. A pin sources ~20 mA (40 mA absolute max) while this motor needs up to ${spec.stall_current_a} A: it will barely twitch and can kill the pin. Use a motor driver (TB6612FNG or L293D).`)
    state.rail = this.power.railOf(id, 'A') ?? this.power.railOf(id, 'B')
    return state
  }

  private bindStepper(link: CompiledLink, id: string, props: Record<string, unknown>): StepperState {
    const spec = stepperSpec(link.model ?? props.model)
    const coil = ['A+', 'A-', 'B+', 'B-'].map(pin => this.nets.connected(id, pin) ? this.nets.net(id, pin) : null)
    const driver = this.project.components.find(part => part.type === 'a4988' && ['1A', '1B', '2A', '2B'].some(pin => this.nets.connected(part.id, pin) && coil.includes(this.nets.net(part.id, pin))))
    const state: StepperState = {
      link, spec, step: { kind: 'open', name: 'STEP' }, dir: { kind: 'open', name: 'DIR' }, enable: { kind: 'open', name: 'ENABLE' }, sleep: { kind: 'open', name: 'SLEEP' }, ms: [],
      rail: null, driverId: driver?.id ?? null, stepCount: 0, lastSlip: 0, skipped: 0, torque: 0, current: 0, peakTorque: 0,
    }
    if (!driver) { this.wiringIssues.push(`${id}: no A4988 drives its coils (wire 1A/1B/2A/2B to A+/A-/B+/B-).`); return state }
    state.step = this.pinRef(driver.id, 'STEP')
    state.dir = this.pinRef(driver.id, 'DIR')
    state.enable = this.pinRef(driver.id, 'ENABLE')
    state.sleep = this.pinRef(driver.id, 'SLEEP')
    state.ms = ['MS1', 'MS2', 'MS3'].map(pin => this.pinRef(driver.id, pin))
    state.rail = this.power.railOf(driver.id, 'VMOT')
    if (state.step.kind !== 'mcu') this.wiringIssues.push(`${driver.id}: STEP is not on a GPIO, so the stepper never moves.`)
    if (!state.rail) this.wiringIssues.push(`${driver.id}: VMOT is not powered.`)
    if (this.pinRef(driver.id, 'RESET').kind === 'open' && state.sleep.kind === 'open') this.wiringIssues.push(`${driver.id}: RESET and SLEEP are both floating. On a real A4988, tie RESET to SLEEP (or to VDD) or it will not step. Simulated as enabled.`)
    if (!this.power.railOf(driver.id, 'VDD')) this.wiringIssues.push(`${driver.id}: VDD (logic supply) is not powered.`)
    return state
  }

  // ── Running ───────────────────────────────────────────────────────────────

  attach(port: McuPort) {
    this.detach()
    this.port = port
    this.unsubscribe = port.onEdge((pin, level, timeMs) => this.edge(pin, level, timeMs))
  }

  detach() {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.port = null
  }

  private edge(pin: number, level: boolean, timeMs: number) {
    if (this.brownedOut) return
    for (const servo of this.servos) {
      if (servo.signal.kind !== 'mcu' || servo.signal.pin !== pin) continue
      if (level) this.rising.set(pin, timeMs)
      else {
        const rise = this.rising.get(pin)
        if (rise === undefined) continue
        const width = (timeMs - rise) * 1000
        this.rising.delete(pin)
        if (width >= 200 && width <= 3500) { servo.pulseUs = width; servo.pulseAt = this.world.data.time }
      }
    }
    if (!level) return
    for (const stepper of this.steppers) {
      if (stepper.step.kind !== 'mcu' || stepper.step.pin !== pin || !this.stepperEnabled(stepper)) continue
      stepper.stepCount += this.level(stepper.dir) >= 0.5 ? 1 : -1
    }
  }

  private level(ref: PinRef): number {
    if (ref.kind === 'const') return ref.level
    if (ref.kind === 'open' || !this.port || this.brownedOut) return 0
    const duty = this.port.pwmDuty(ref.pin)
    const digital = this.port.digital(ref.pin)
    if (duty !== null && duty > 0 && duty < 1) return duty
    return digital ? 1 : duty ?? 0
  }

  private stepperEnabled(s: StepperState) {
    const enabled = s.enable.kind === 'open' ? true : this.level(s.enable) < 0.5
    const awake = s.sleep.kind === 'open' ? true : this.level(s.sleep) >= 0.5
    return enabled && awake && !!s.rail && s.rail.voltage > 8
  }

  private microsteps(s: StepperState) {
    const [a, b, c] = s.ms.map(ref => this.level(ref) >= 0.5)
    if (a && b && c) return 16
    if (a && b) return 8
    if (b) return 4
    if (a) return 2
    return 1
  }

  /** Bring physics up to the MCU's time. Returns physics steps taken. */
  sync(maxWallSteps = 2000): number {
    if (!this.port || this.disposed) return 0
    const mcuNow = this.port.timeS()
    if (mcuNow + 1e-9 < this.lastMcuTime) this.mcuEpoch += this.lastMcuTime
    this.lastMcuTime = mcuNow
    const target = this.mcuEpoch + mcuNow - this.physicsZero
    let steps = 0
    const dt = this.world.model.opt.timestep
    while (this.world.data.time + dt <= target && steps < maxWallSteps) { this.step(); steps++ }
    // If the MCU raced ahead (tab was hidden), do not try to catch up forever.
    if (steps >= maxWallSteps && target - this.world.data.time > 0.25) this.physicsZero += target - this.world.data.time
    return steps
  }

  /** Free-running physics with no firmware (motors limp), for inspecting a world. */
  advance(seconds: number) {
    const dt = this.world.model.opt.timestep
    const n = Math.min(500, Math.floor(seconds / dt))
    for (let i = 0; i < n; i++) this.step()
  }

  step() {
    const { model, data } = this.world
    const dt = model.opt.timestep
    const t = data.time
    const qfrc = data.qfrc_applied
    for (const s of this.servos) qfrc[s.link.dofAdr] = 0
    for (const m of this.motors) qfrc[m.link.dofAdr] = 0
    for (const s of this.steppers) qfrc[s.link.dofAdr] = 0
    for (const s of this.servos) this.stepServo(s, t, dt)
    for (const m of this.motors) this.stepMotor(m, dt)
    for (const s of this.steppers) this.stepStepper(s)
    this.applyDisturbances(t)
    this.mj.mj_step(model, data)
    for (const event of this.power.solve(dt)) this.event(event.kind, event.message)
    this.checkBrownout()
    this.checkLimits()
    if (data.time >= this.nextSensor) { this.writeSensors(); this.nextSensor = data.time + SENSOR_PERIOD }
    this.trackGoals()
    if (data.time >= this.nextTelemetry) { this.record(); this.nextTelemetry = data.time + TELEMETRY_PERIOD }
  }

  private stepServo(s: ServoState, t: number, dt: number) {
    const { data } = this.world
    const q = data.qpos[s.link.qposAdr]
    const qd = data.qvel[s.link.dofAdr]
    const v = s.rail && s.grounded ? s.rail.voltage : 0
    const signalFresh = s.pulseUs !== null && t - s.pulseAt <= SERVO_SIGNAL_TIMEOUT
    if (!signalFresh || v <= 0) {
      // No pulse: an analog servo goes limp and draws only its idle current.
      s.torque = 0
      s.current = v > 0 ? s.spec.idle_current_a : 0
      this.power.draw(s.rail, s.current)
      return
    }
    const travel = s.spec.travel_deg
    const commandDeg = Math.max(0, Math.min(travel, (s.pulseUs! - s.spec.min_pulse_us) / (s.spec.max_pulse_us - s.spec.min_pulse_us) * travel))
    const zero = s.link.zero_deg ?? travel / 2
    const dir = s.link.direction ?? 1
    // Servo shaft angle space. A slide joint is driven through a horn/linkage of radius r.
    const slide = s.link.jointType === JNT.SLIDE
    const r = s.link.horn_radius_m ?? 0.012
    const targetRad = dir * (commandDeg - zero) * Math.PI / 180
    const qJoint = slide ? q / r : q
    const qdJoint = slide ? qd / r : qd
    s.target = slide ? targetRad * r : targetRad
    const out = servoTorque(s.spec, targetRad, qJoint, qdJoint, v)
    s.torque = out.torque
    s.current = out.current
    this.world.data.qfrc_applied[s.link.dofAdr] += slide ? out.torque / r : out.torque
    this.power.draw(s.rail, out.current)
    s.steps++
    s.currentSum += out.current
    s.peakCurrent = Math.max(s.peakCurrent, out.current)
    s.peakTorque = Math.max(s.peakTorque, Math.abs(out.torque))
    const errDeg = Math.abs(targetRad - qJoint) * 180 / Math.PI
    if (out.saturated) { s.saturatedSteps++; s.saturatedFor += dt } else s.saturatedFor = 0
    if (s.saturatedFor > 0.5 && Math.abs(qdJoint) < 0.05 && errDeg > 3 && !s.stalled) {
      s.stalled = true
      this.event('stall', `${s.link.component} (${s.spec.label}) stalled on "${s.link.joint}": it needs more than its ${(s.spec.stall_torque_nm * Math.min(v, s.spec.max_v) / s.spec.nominal_v).toFixed(2)} N·m at ${v.toFixed(2)} V and sits ${errDeg.toFixed(1)}° short of its target, drawing ${out.current.toFixed(2)} A.`, s.link.component)
    } else if (s.saturatedFor === 0 && s.stalled && errDeg < 2) s.stalled = false
    if (s.saturatedFor === 0) s.maxError = Math.max(s.maxError, Math.min(errDeg, 180))
  }

  private stepMotor(m: MotorState, dt: number) {
    const { data } = this.world
    const qd = data.qvel[m.link.dofAdr] * (m.link.direction ?? 1)
    let applied = 0
    let coast = true
    if (m.driver && !m.shutdown) {
      const d = m.driver
      const vm = d.vm ? d.vm.voltage : 0
      const a = this.level(d.in1), b = this.level(d.in2)
      if (d.mode === 'tb6612') {
        const standby = this.level(d.enable) < 0.5
        const duty = this.level(d.pwm)
        if (!standby) {
          if (a >= 0.5 && b < 0.5) { applied = vm * duty; coast = false }
          else if (b >= 0.5 && a < 0.5) { applied = -vm * duty; coast = false }
          else if (a >= 0.5 && b >= 0.5) { applied = 0; coast = false } // short brake
        }
        applied -= Math.sign(applied) * Math.abs(m.current) * d.spec.r_on_ohm
      } else {
        const en = this.level(d.enable)
        if (en > 0) {
          const supply = Math.max(0, vm - d.spec.drop_v)
          // Fractional inputs mean PWM on an IN pin; EN PWM scales both.
          applied = (a - b) * supply * en
          coast = false
        }
      }
    } else if (m.direct) {
      const mcuV = this.power.mcuVoltage()
      const va = m.direct.a.kind === 'mcu' ? this.level(m.direct.a) * mcuV : m.direct.a.kind === 'const' ? m.direct.a.level * (m.rail?.voltage ?? 0) : 0
      const vb = m.direct.b.kind === 'mcu' ? this.level(m.direct.b) * mcuV : m.direct.b.kind === 'const' ? m.direct.b.level * (m.rail?.voltage ?? 0) : 0
      applied = va - vb
      coast = m.direct.a.kind === 'open' || m.direct.b.kind === 'open'
      // A GPIO has ~25 Ω of output resistance.
      if (m.direct.a.kind === 'mcu' || m.direct.b.kind === 'mcu') {
        const r = m.spec.nominal_v / m.spec.stall_current_a
        applied *= r / (r + 50)
      }
    }
    const out = dcMotorTorque(m.spec, applied, qd, coast)
    m.voltage = applied
    m.current = out.current
    m.torque = out.torque
    data.qfrc_applied[m.link.dofAdr] += out.torque * (m.link.direction ?? 1)
    const supplyCurrent = Math.abs(out.current)
    this.power.draw(m.rail, supplyCurrent)
    m.steps++
    m.currentSum += supplyCurrent
    m.peakCurrent = Math.max(m.peakCurrent, supplyCurrent)
    m.peakTorque = Math.max(m.peakTorque, Math.abs(out.torque))
    if (m.driver) {
      if (supplyCurrent > m.driver.spec.continuous_a) m.overFor += dt; else m.overFor = Math.max(0, m.overFor - dt)
      if (m.overFor > 0.3 || supplyCurrent > m.driver.spec.peak_a * 1.05) {
        if (m.driver.mode === 'tb6612' && !m.shutdown) {
          m.shutdown = true
          m.shutdownUntil = this.world.data.time + 1
          this.event('driver_overcurrent', `${m.driver.part} shut the channel for ${m.link.component} down: ${supplyCurrent.toFixed(2)} A exceeds its ${m.driver.spec.continuous_a} A rating (thermal shutdown, ~1 s to recover).`, m.link.component)
        } else if (m.overFor > 0.3) {
          this.event('driver_overcurrent', `${m.driver.part} is carrying ${supplyCurrent.toFixed(2)} A for ${m.link.component}, above its ${m.driver.spec.continuous_a} A rating. A real L293D overheats here.`, m.link.component)
          m.overFor = 0
        }
      }
      // Thermal shutdown recovers once the die cools (~1 s).
      if (m.shutdown && this.world.data.time >= m.shutdownUntil) { m.shutdown = false; m.overFor = 0 }
    }
    if (m.direct && (m.direct.a.kind === 'mcu' || m.direct.b.kind === 'mcu') && supplyCurrent > 0.04) this.event('overcurrent', `${m.link.component} pulls ${(supplyCurrent * 1000).toFixed(0)} mA from a GPIO pin (40 mA absolute maximum).`, m.link.component)
  }

  private stepStepper(s: StepperState) {
    const { data } = this.world
    const q = data.qpos[s.link.qposAdr] * (s.link.direction ?? 1)
    const qd = data.qvel[s.link.dofAdr] * (s.link.direction ?? 1)
    if (!this.stepperEnabled(s)) { s.torque = 0; s.current = 0; return }
    const stepRad = s.spec.step_deg * Math.PI / 180 / this.microsteps(s)
    const target = s.stepCount * stepRad
    // A hybrid stepper has 50 rotor teeth: torque is sinusoidal in the electrical angle.
    const teeth = (2 * Math.PI) / (4 * s.spec.step_deg * Math.PI / 180)
    const electrical = teeth * (target - q)
    const available = stepperAvailableTorque(s.spec, qd) * Math.min(1, s.rail!.voltage / 12)
    const torque = available * Math.sin(electrical) - 0.002 * qd
    s.torque = torque
    s.peakTorque = Math.max(s.peakTorque, Math.abs(torque))
    data.qfrc_applied[s.link.dofAdr] += torque * (s.link.direction ?? 1)
    // Chopper drivers hold coil current; supply current follows copper loss.
    s.current = Math.min(2, 2 * s.spec.rated_current_a ** 2 * 1.65 / Math.max(s.rail!.voltage, 1))
    this.power.draw(s.rail, s.current)
    const slip = Math.round(electrical / (2 * Math.PI))
    if (slip !== s.lastSlip) {
      s.skipped += Math.abs(slip - s.lastSlip) * 4
      s.lastSlip = slip
      this.event('skipped_steps', `${s.link.component} lost sync and skipped steps: the load needs more than its ${available.toFixed(2)} N·m pull-out torque at this speed. Its position is now wrong by ${s.skipped} full steps.`, s.link.component)
    }
  }

  private applyDisturbances(t: number) {
    const { data } = this.world
    const xfrc = data.xfrc_applied
    for (const [body] of this.disturbanceUntil) for (let k = 0; k < 6; k++) xfrc[6 * body + k] = 0
    ;(this.spec.disturbances ?? []).forEach((d, index) => {
      if (this.disturbancesFired.has(index) || t < d.at_s) return
      this.disturbancesFired.add(index)
      this.push(d.body, d.force_n, d.duration_s ?? 0.1)
    })
    for (const [body, push] of [...this.disturbanceUntil]) {
      if (t >= push.until) { this.disturbanceUntil.delete(body); continue }
      xfrc[6 * body] = push.force[0]; xfrc[6 * body + 1] = push.force[1]; xfrc[6 * body + 2] = push.force[2]
    }
  }

  /** Push a body with a force (N, world frame) for a duration. */
  push(bodyName: string, force: [number, number, number], duration = 0.1) {
    const id = this.mj.mj_name2id(this.world.model, OBJ.BODY, bodyName)
    if (id <= 0) throw new Error(`No body named "${bodyName}". Bodies: ${this.world.names.body.slice(1).join(', ')}.`)
    this.disturbanceUntil.set(id, { until: this.world.data.time + duration, force })
    this.event('disturbance', `Pushed ${bodyName} with [${force.map(f => f.toFixed(1)).join(', ')}] N for ${duration}s.`)
  }

  private checkBrownout() {
    const v = this.power.mcuVoltage()
    this.mcuMinV = Math.min(this.mcuMinV, v)
    const bod = this.power.brownoutV
    if (!this.brownedOut && v < bod) {
      this.brownedOut = true
      this.brownouts++
      this.event('brownout', `Brown-out: the MCU supply fell to ${v.toFixed(2)} V (reset below ${bod} V). The firmware stops and every output goes low.${this.power.mcuRail ? ` ${this.power.mcuRail.label} was carrying ${this.power.mcuRail.load_a.toFixed(2)} A.` : ''}`)
      for (const s of this.servos) s.pulseUs = null
    } else if (this.brownedOut && v > bod + 0.3) {
      this.brownedOut = false
      this.event('brownout_recovered', `The MCU supply recovered to ${v.toFixed(2)} V and the board rebooted: setup() runs again.`)
      this.port?.powerCycle()
    }
  }

  private checkLimits() {
    const { model, data } = this.world
    for (const { link, torque } of [...this.servos, ...this.motors, ...this.steppers]) {
      const j = link.jointId
      if (!model.jnt_limited[j]) continue
      const q = data.qpos[link.qposAdr]
      const lo = model.jnt_range[2 * j], hi = model.jnt_range[2 * j + 1]
      const margin = link.jointType === JNT.HINGE ? 0.01 : 0.0005
      // Only a stop the actuator is pushing into is a problem; resting on one under gravity is not.
      const hit = (q <= lo + margin && torque < -1e-4) || (q >= hi - margin && torque > 1e-4)
      if (hit && !this.limitHits.has(j)) {
        this.limitHits.add(j)
        this.event('joint_limit', `"${link.joint}" (${link.component}) is driven into its ${q <= lo + margin ? 'lower' : 'upper'} limit. The mechanism hits a hard stop; the actuator keeps pushing.`, link.component)
      } else if (!hit && q > lo + 3 * margin && q < hi - 3 * margin) this.limitHits.delete(j)
    }
  }

  private writeSensors() {
    if (!this.port) return
    const { data, model } = this.world
    for (const s of this.sensors) {
      const id = s.link.component
      if (s.link.kind === 'imu') {
        const a = s.link.sensorAdr.acc, g = s.link.sensorAdr.gyro
        if (a === undefined || g === undefined) continue
        const values = {
          accelX: data.sensordata[a] / G, accelY: data.sensordata[a + 1] / G, accelZ: data.sensordata[a + 2] / G,
          gyroX: data.sensordata[g] * 180 / Math.PI, gyroY: data.sensordata[g + 1] * 180 / Math.PI, gyroZ: data.sensordata[g + 2] * 180 / Math.PI,
        }
        s.last = values
        this.port.sensor(id, values)
      } else if (s.link.kind === 'distance') {
        const r = s.link.sensorAdr.range
        if (r === undefined) continue
        const m = data.sensordata[r]
        // HC-SR04: 2–400 cm; no echo reads as out of range.
        const cm = m < 0 ? 400 : Math.max(2, Math.min(400, m * 100))
        s.last = { distance: cm }
        this.port.sensor(id, { distance: cm })
      } else if (s.link.kind === 'switch') {
        const t = s.link.sensorAdr.touch
        if (t === undefined) continue
        const force = data.sensordata[t]
        const pressed = force > (s.link.threshold_n ?? 0.5)
        s.last = { force_n: force }
        if (pressed !== s.lastPressed) { s.lastPressed = pressed; this.port.button(id, pressed) }
      } else if (s.link.kind === 'load_cell') {
        const f = s.link.sensorAdr.force
        if (f === undefined) continue
        const grams = Math.abs(data.sensordata[f + 2]) / G * 1000
        s.last = { weight: grams }
        this.port.sensor(id, { weight: Math.round(grams * 10) / 10 })
      } else if (s.link.kind === 'pot') {
        const j = s.link.jointId
        const q = data.qpos[s.link.qposAdr]
        const lo = model.jnt_limited[j] ? model.jnt_range[2 * j] : -Math.PI * 5 / 6
        const hi = model.jnt_limited[j] ? model.jnt_range[2 * j + 1] : Math.PI * 5 / 6
        const value = Math.round(Math.max(0, Math.min(1, (q - lo) / (hi - lo))) * 1023)
        if (value !== s.last.value) { s.last = { value }; this.port.sensor(id, { value }) }
      }
    }
  }

  private record() {
    const { data, model } = this.world
    if (this.motors.length || this.objects.length) {
      // Which bodies touch something: a wheel that never touches the floor spins in the air,
      // and the first touch on a loose object says what knocked it or picked it up.
      const touching = new Set<number>()
      const objectIndex = new Map(this.objects.map(o => [o.body, o]))
      const contacts = data.contact
      try {
        for (let i = 0; i < data.ncon; i++) {
          const c = contacts.get(i)
          if (!c) continue
          const b1 = model.geom_bodyid[c.geom1], b2 = model.geom_bodyid[c.geom2]
          touching.add(b1); touching.add(b2)
          for (const [self, other, otherGeom] of [[b1, b2, c.geom2], [b2, b1, c.geom1]]) {
            const o = objectIndex.get(self)
            // Static scenery all belongs to the world body: name it by its geom (-1 - geom id) instead.
            const key = other === 0 ? -1 - otherGeom : other
            if (o && !o.touched.has(key)) o.touched.set(key, data.time)
          }
        }
      } finally { contacts.delete() }
      for (const m of this.motors) { m.samples++; if (touching.has(model.jnt_bodyid[m.link.jointId])) m.contactSamples++ }
      this.trackObjects()
    }
    const joints: TelemetrySample['joints'] = {}
    for (const s of this.servos) joints[s.link.component] = { q: data.qpos[s.link.qposAdr], target: s.pulseUs === null ? null : s.target, torque: s.torque, current: s.current }
    for (const m of this.motors) joints[m.link.component] = { q: data.qvel[m.link.dofAdr], target: null, torque: m.torque, current: m.current }
    for (const s of this.steppers) joints[s.link.component] = { q: data.qpos[s.link.qposAdr], target: s.stepCount * s.spec.step_deg * Math.PI / 180 / this.microsteps(s), torque: s.torque, current: s.current }
    const rails: Record<string, number> = {}
    for (const rail of this.power.rails) rails[rail.id] = rail.voltage
    this.telemetry.push({ t: data.time, joints, rails, mcu_v: this.power.mcuVoltage() })
    if (this.telemetry.length > TELEMETRY_CAPACITY) this.telemetry.splice(0, this.telemetry.length - TELEMETRY_CAPACITY)
  }

  private event(kind: string, message: string, component?: string) {
    this.eventCounts.set(kind, (this.eventCounts.get(kind) ?? 0) + 1)
    const t = round(this.world.data.time, 3)
    // The same thing happening again within half a second is one episode: count it, keep the first message.
    const key = `${kind}|${component ?? ''}`
    const open = this.openEvents.get(key)
    if (open && t - (open.until ?? open.t) <= EVENT_MERGE_S) {
      open.repeats = (open.repeats ?? 1) + 1
      open.until = t
      return
    }
    if (this.events.length >= MAX_EVENTS) return
    const entry: CoSimEvent = { t, kind, component, message }
    this.events.push(entry)
    this.openEvents.set(key, entry)
  }

  // ── Goals ─────────────────────────────────────────────────────────────────

  private bodyId(name: string) { return this.mj.mj_name2id(this.world.model, OBJ.BODY, name) }
  private siteId(name: string) { return this.mj.mj_name2id(this.world.model, OBJ.SITE, name) }

  private bodyInSite(body: number, site: number) {
    const { model, data } = this.world
    const p = [data.xipos[3 * body] - data.site_xpos[3 * site], data.xipos[3 * body + 1] - data.site_xpos[3 * site + 1], data.xipos[3 * body + 2] - data.site_xpos[3 * site + 2]]
    const m = data.site_xmat.subarray(9 * site, 9 * site + 9)
    // Into the site frame: R^T · p (xmat is row-major).
    const local = [0, 1, 2].map(c => m[c] * p[0] + m[3 + c] * p[1] + m[6 + c] * p[2])
    const size = model.site_size.subarray(3 * site, 3 * site + 3)
    const type = model.site_type[site]
    if (type === 2) return Math.hypot(local[0], local[1], local[2]) <= size[0] // sphere
    if (type === 5) return Math.hypot(local[0], local[1]) <= size[0] && Math.abs(local[2]) <= size[1] // cylinder
    if (type === 3) return Math.hypot(local[0], local[1]) <= size[0] && Math.abs(local[2]) <= size[1] + size[0] // capsule
    return Math.abs(local[0]) <= size[0] && Math.abs(local[1]) <= size[1] && Math.abs(local[2]) <= size[2] // box (and ellipsoid, approximately)
  }

  private tiltDeg(body: number) {
    const zz = this.world.data.xmat[9 * body + 8]
    return Math.acos(Math.max(-1, Math.min(1, zz))) * 180 / Math.PI
  }

  private goals(): PhysicsGoal[] { return this.spec.goals ?? [] }

  private trackGoals() {
    const { data, model } = this.world
    const t = data.time
    this.goals().forEach((goal, index) => {
      const st = this.goalState.get(index) ?? {}
      this.goalState.set(index, st)
      if (goal.type === 'body_in_site') {
        const b = this.bodyId(goal.body), s = this.siteId(goal.site)
        if (b <= 0 || s < 0) return
        const inside = this.bodyInSite(b, s)
        if (inside && st.enteredAt === undefined) st.enteredAt = t
        if (!inside) delete st.enteredAt
        if (goal.at_s !== undefined && st.atChecked === undefined && t >= goal.at_s) { st.atChecked = true; st.insideAt = inside }
      } else if (goal.type === 'body_upright') {
        const b = this.bodyId(goal.body)
        if (b <= 0 || t < (goal.from_s ?? 0) || t > (goal.to_s ?? Infinity)) return
        st.maxTilt = Math.max(Number(st.maxTilt ?? 0), this.tiltDeg(b))
      } else if (goal.type === 'body_above') {
        const b = this.bodyId(goal.body)
        if (b <= 0 || t < (goal.from_s ?? 0) || t > (goal.to_s ?? Infinity)) return
        st.minZ = Math.min(Number(st.minZ ?? Infinity), data.xipos[3 * b + 2])
      } else if (goal.type === 'body_lifted') {
        const b = this.bodyId(goal.body)
        if (b <= 0 || st.liftedAt !== undefined || t > (goal.by_s ?? Infinity)) return
        const z = data.xipos[3 * b + 2]
        st.maxZ = Math.max(Number(st.maxZ ?? -Infinity), z)
        if (z >= goal.min_z_m) st.liftedAt = t
      } else if (goal.type === 'joint_reaches') {
        const j = this.mj.mj_name2id(model, OBJ.JOINT, goal.joint)
        if (j < 0 || st.reachedAt !== undefined || t > (goal.by_s ?? Infinity)) return
        const qDeg = data.qpos[model.jnt_qposadr[j]] * (model.jnt_type[j] === JNT.HINGE ? 180 / Math.PI : 1)
        st.closest = Math.min(Number(st.closest ?? Infinity), Math.abs(qDeg - goal.target_deg))
        if (Math.abs(qDeg - goal.target_deg) <= (goal.tolerance_deg ?? 3)) st.reachedAt = t
      } else if (goal.type === 'contact') {
        if (st.touchedAt !== undefined || t > (goal.by_s ?? Infinity)) return
        const a = this.bodyId(goal.body_a), b = this.bodyId(goal.body_b)
        if (a <= 0 || b < 0) return
        const contacts = data.contact
        try {
          for (let i = 0; i < data.ncon; i++) {
            const c = contacts.get(i)
            if (!c) continue
            const ba = model.geom_bodyid[c.geom1], bb = model.geom_bodyid[c.geom2]
            if ((ba === a && bb === b) || (ba === b && bb === a)) { st.touchedAt = t; break }
          }
        } finally { contacts.delete() }
      } else if (goal.type === 'body_moves') {
        const b = this.bodyId(goal.body)
        if (b <= 0 || t > (goal.by_s ?? Infinity)) return
        const start = this.startCom.get(b) ?? [data.xipos[3 * b], data.xipos[3 * b + 1], data.xipos[3 * b + 2]]
        this.startCom.set(b, start)
        st.maxMove = Math.max(Number(st.maxMove ?? 0), Math.hypot(data.xipos[3 * b] - start[0], data.xipos[3 * b + 1] - start[1], data.xipos[3 * b + 2] - start[2]))
      }
    })
  }

  evaluateGoals(): GoalResult[] {
    const t = this.world.data.time
    return this.goals().map((goal, index) => {
      const st = this.goalState.get(index) ?? {}
      const id = goal.id ?? `${goal.type}#${index + 1}`
      const unknownBody = (name: string) => this.bodyId(name) <= 0 ? `No body named "${name}".` : null
      switch (goal.type) {
        case 'body_in_site': {
          const missing = unknownBody(goal.body) ?? (this.siteId(goal.site) < 0 ? `No site named "${goal.site}".` : null)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          if (goal.at_s !== undefined) {
            if (st.atChecked === undefined) return { id, type: goal.type, passed: false, detail: `The run ended at ${t.toFixed(2)}s, before ${goal.at_s}s.` }
            return { id, type: goal.type, passed: Boolean(st.insideAt), detail: st.insideAt ? `${goal.body} was inside ${goal.site} at ${goal.at_s}s.` : `${goal.body} was not inside ${goal.site} at ${goal.at_s}s.` }
          }
          const entered = st.enteredAt as number | undefined
          const held = entered === undefined ? 0 : t - entered
          const need = goal.hold_s ?? 0.5
          return { id, type: goal.type, passed: entered !== undefined && held >= need, detail: entered === undefined ? `${goal.body} ended outside ${goal.site}.` : `${goal.body} has been inside ${goal.site} for ${held.toFixed(2)}s (needs ${need}s).` }
        }
        case 'body_upright': {
          const missing = unknownBody(goal.body)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          const tilt = Number(st.maxTilt ?? NaN)
          return { id, type: goal.type, passed: tilt <= goal.max_tilt_deg, detail: Number.isFinite(tilt) ? `Max tilt of ${goal.body}: ${tilt.toFixed(1)}° (limit ${goal.max_tilt_deg}°).` : 'The run did not reach the goal window.' }
        }
        case 'body_above': {
          const missing = unknownBody(goal.body)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          const z = Number(st.minZ ?? NaN)
          return { id, type: goal.type, passed: z >= goal.min_z_m, detail: Number.isFinite(z) ? `Lowest height of ${goal.body}'s centre of mass${goal.from_s || goal.to_s !== undefined ? ` between ${goal.from_s ?? 0}s and ${goal.to_s ?? 'the end'}` : ''}: ${z.toFixed(3)} m (must stay ≥ ${goal.min_z_m} m; for "gets lifted to", use body_lifted).` : 'The run did not reach the goal window.' }
        }
        case 'body_lifted': {
          const missing = unknownBody(goal.body)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          return { id, type: goal.type, passed: st.liftedAt !== undefined, detail: st.liftedAt !== undefined ? `${goal.body}'s centre of mass reached ${goal.min_z_m} m at ${Number(st.liftedAt).toFixed(2)}s.` : `${goal.body}'s centre of mass got to ${Number(st.maxZ ?? NaN).toFixed(3)} m at most${goal.by_s !== undefined ? ` by ${goal.by_s}s` : ''} (needs ${goal.min_z_m} m).` }
        }
        case 'joint_reaches': {
          if (this.mj.mj_name2id(this.world.model, OBJ.JOINT, goal.joint) < 0) return { id, type: goal.type, passed: false, detail: `No joint named "${goal.joint}".` }
          return { id, type: goal.type, passed: st.reachedAt !== undefined, detail: st.reachedAt !== undefined ? `"${goal.joint}" reached ${goal.target_deg}° at ${Number(st.reachedAt).toFixed(2)}s.` : `"${goal.joint}" got within ${Number(st.closest ?? NaN).toFixed(1)}° of ${goal.target_deg}° (tolerance ${goal.tolerance_deg ?? 3}°).` }
        }
        case 'contact': {
          const missing = unknownBody(goal.body_a) ?? (this.bodyId(goal.body_b) < 0 ? `No body named "${goal.body_b}".` : null)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          return { id, type: goal.type, passed: st.touchedAt !== undefined, detail: st.touchedAt !== undefined ? `${goal.body_a} touched ${goal.body_b} at ${Number(st.touchedAt).toFixed(2)}s.` : `${goal.body_a} never touched ${goal.body_b}.` }
        }
        case 'body_moves': {
          const missing = unknownBody(goal.body)
          if (missing) return { id, type: goal.type, passed: false, detail: missing }
          const moved = Number(st.maxMove ?? 0)
          return { id, type: goal.type, passed: moved >= goal.min_distance_m, detail: `${goal.body} moved ${moved.toFixed(3)} m (needs ${goal.min_distance_m} m).` }
        }
        case 'no_event': {
          const count = this.eventCounts.get(goal.event) ?? 0
          const first = this.events.find(e => e.kind === goal.event)
          return { id, type: goal.type, passed: count === 0, detail: count === 0 ? `No ${goal.event} events.` : `${count} ${goal.event} event(s). First: ${first?.message ?? ''}` }
        }
      }
    })
  }

  // ── Reports ───────────────────────────────────────────────────────────────

  reset() {
    const { model, data } = this.world
    this.mj.mj_resetData(model, data)
    data.qpos.set(this.initialQpos)
    data.qvel.set(this.initialQvel)
    this.mj.mj_forward(model, data)
    this.objects = this.findObjects()
    this.power.reset()
    this.physicsZero = this.port ? this.mcuEpoch + this.port.timeS() : 0
    this.lastMcuTime = this.port ? this.port.timeS() : 0
    this.nextSensor = 0
    this.nextTelemetry = 0
    this.telemetry = []
    this.events = []
    this.eventCounts.clear()
    this.openEvents.clear()
    this.brownedOut = false
    this.brownouts = 0
    this.mcuMinV = Infinity
    this.goalState.clear()
    this.startCom.clear()
    this.disturbanceUntil.clear()
    this.disturbancesFired.clear()
    this.limitHits.clear()
    this.rising.clear()
    for (const s of this.servos) Object.assign(s, { pulseUs: null, pulseAt: -Infinity, target: 0, torque: 0, current: 0, saturatedFor: 0, saturatedSteps: 0, steps: 0, stalled: false, peakCurrent: 0, currentSum: 0, peakTorque: 0, maxError: 0 })
    for (const m of this.motors) Object.assign(m, { voltage: 0, current: 0, torque: 0, overFor: 0, shutdown: false, shutdownUntil: 0, peakCurrent: 0, currentSum: 0, steps: 0, peakTorque: 0, contactSamples: 0, samples: 0 })
    for (const s of this.steppers) Object.assign(s, { stepCount: 0, lastSlip: 0, skipped: 0, torque: 0, current: 0, peakTorque: 0 })
    for (const s of this.sensors) { s.lastPressed = false; s.last = {} }
  }

  /** Time base after an MCU (re)start: physics restarts with it. */
  restartWithMcu() { this.mcuEpoch = 0; this.lastMcuTime = 0; this.reset(); this.physicsZero = 0 }

  get time() { return this.world.data.time }
  get mujoco() { return this.mj }
  get isBrownedOut() { return this.brownedOut }
  getTelemetry() { return this.telemetry }
  getEvents() { return this.events }

  liveActuators() {
    const { data } = this.world
    return [
      ...this.servos.map(s => ({ component: s.link.component, joint: s.link.joint!, kind: 'servo', model: s.spec.label, angle_deg: data.qpos[s.link.qposAdr] * (s.link.jointType === JNT.HINGE ? 180 / Math.PI : 1000), target_deg: s.pulseUs === null ? null : s.target * (s.link.jointType === JNT.HINGE ? 180 / Math.PI : 1000), unit: s.link.jointType === JNT.HINGE ? '°' : 'mm', torque_nm: s.torque, current_a: s.current, pulse_us: s.pulseUs, stalled: s.stalled })),
      ...this.motors.map(m => ({ component: m.link.component, joint: m.link.joint!, kind: 'dc_motor', model: m.spec.label, speed_rpm: data.qvel[m.link.dofAdr] * 60 / (2 * Math.PI), voltage_v: m.voltage, torque_nm: m.torque, current_a: m.current, shutdown: m.shutdown })),
      ...this.steppers.map(s => ({ component: s.link.component, joint: s.link.joint!, kind: 'stepper', model: s.spec.label, angle_deg: data.qpos[s.link.qposAdr] * 180 / Math.PI, steps: s.stepCount, skipped: s.skipped, torque_nm: s.torque, current_a: s.current })),
    ]
  }

  liveSensors() { return this.sensors.map(s => ({ component: s.link.component, kind: s.link.kind, values: s.last })) }

  /** Loose objects: bodies on a free joint that no actuator drives (pens, balls, boxes, a balancing chassis). */
  private findObjects(): ObjectState[] {
    const { model, data } = this.world
    const out: ObjectState[] = []
    for (let j = 0; j < model.njnt; j++) {
      if (model.jnt_type[j] !== JNT.FREE) continue
      const body = model.jnt_bodyid[j]
      out.push({
        body, start: [data.xipos[3 * body], data.xipos[3 * body + 1], data.xipos[3 * body + 2]],
        z0: [data.xmat[9 * body + 2], data.xmat[9 * body + 5], data.xmat[9 * body + 8]],
        maxZ: data.xipos[3 * body + 2], tippedAt: null, touched: new Map(), closest: null,
      })
    }
    return out
  }

  /** Bodies moved by an actuator (the link's body and everything below it). */
  private findRobotBodies() {
    const { model } = this.world
    const roots = [...this.servos, ...this.motors, ...this.steppers].map(a => model.jnt_bodyid[a.link.jointId])
    const out: number[] = []
    for (let b = 1; b < model.nbody; b++) if (roots.some(r => isDescendant(model, b, r))) out.push(b)
    return out
  }

  private trackObjects() {
    const { data } = this.world
    for (const o of this.objects) {
      const b = o.body
      o.maxZ = Math.max(o.maxZ, data.xipos[3 * b + 2])
      const z = [data.xmat[9 * b + 2], data.xmat[9 * b + 5], data.xmat[9 * b + 8]]
      const tilt = Math.acos(Math.max(-1, Math.min(1, z[0] * o.z0[0] + z[1] * o.z0[1] + z[2] * o.z0[2])))
      if (o.tippedAt === null && tilt > Math.PI / 4) o.tippedAt = data.time
      if (this.robotBodies.includes(b)) continue
      for (const rb of this.robotBodies) {
        // Centre-to-centre minus the robot body's geom bounding radius: cheap and good enough to say "missed by 2 cm".
        const reach = this.bodyReach(rb)
        const d = Math.hypot(data.xipos[3 * b] - data.xpos[3 * rb], data.xipos[3 * b + 1] - data.xpos[3 * rb + 1], data.xipos[3 * b + 2] - data.xpos[3 * rb + 2]) - reach
        if (!o.closest || d < o.closest.distance) o.closest = { body: rb, distance: Math.max(0, d), t: data.time }
      }
    }
  }

  private reachCache = new Map<number, number>()
  private bodyReach(body: number) {
    let reach = this.reachCache.get(body)
    if (reach === undefined) {
      const { model, data } = this.world
      reach = 0
      for (let g = 0; g < model.ngeom; g++) {
        if (model.geom_bodyid[g] !== body) continue
        const off = Math.hypot(data.geom_xpos[3 * g] - data.xpos[3 * body], data.geom_xpos[3 * g + 1] - data.xpos[3 * body + 1], data.geom_xpos[3 * g + 2] - data.xpos[3 * body + 2])
        reach = Math.max(reach, off + model.geom_rbound[g])
      }
      this.reachCache.set(body, reach)
    }
    return reach
  }

  private objectReports(): ObjectReport[] {
    const { data, names } = this.world
    const name = (b: number) => b < 0 ? (names.geom[-1 - b] || 'world') : names.body[b]
    return this.objects.map(o => {
      const b = o.body
      const final = [data.xipos[3 * b], data.xipos[3 * b + 1], data.xipos[3 * b + 2]]
      const z = [data.xmat[9 * b + 2], data.xmat[9 * b + 5], data.xmat[9 * b + 8]]
      return {
        body: name(b), start_m: o.start.map(v => round(v, 4)), final_m: final.map(v => round(v, 4)),
        max_z_m: round(o.maxZ, 4), moved_m: round(Math.hypot(final[0] - o.start[0], final[1] - o.start[1], final[2] - o.start[2]), 4),
        tilt_deg: round(Math.acos(Math.max(-1, Math.min(1, z[0] * o.z0[0] + z[1] * o.z0[1] + z[2] * o.z0[2]))) * 180 / Math.PI, 1),
        tipped_at_s: o.tippedAt === null ? null : round(o.tippedAt, 3),
        touched: [...o.touched].sort((a, c) => a[1] - c[1]).map(([other, t]) => ({ body: name(other), t: round(t, 3) })),
        closest_robot: o.closest ? { body: name(o.closest.body), distance_m: round(o.closest.distance, 4), t: round(o.closest.t, 3) } : null,
      }
    })
  }

  report(): CoSimReport {
    const goals = this.evaluateGoals()
    const actuators: Record<string, unknown>[] = [
      ...this.servos.map(s => ({
        component: s.link.component, joint: s.link.joint, kind: 'servo', model: s.spec.id, label: s.spec.label,
        stall_torque_nm: round(s.spec.stall_torque_nm, 3), peak_torque_nm: round(s.peakTorque, 3), torque_use_pct: Math.round(100 * s.peakTorque / s.spec.stall_torque_nm),
        peak_current_a: round(s.peakCurrent, 3), mean_current_a: round(s.steps ? s.currentSum / s.steps : 0, 3),
        saturated_pct: s.steps ? round(100 * s.saturatedSteps / s.steps, 1) : 0, max_tracking_error_deg: round(s.maxError, 1),
        final_deg: round(this.world.data.qpos[s.link.qposAdr] * 180 / Math.PI, 1), received_signal: s.steps > 0,
      })),
      ...this.motors.map(m => ({
        component: m.link.component, joint: m.link.joint, kind: 'dc_motor', model: m.spec.id, label: m.spec.label, driver: m.driver?.part ?? null,
        stall_torque_nm: round(m.spec.stall_torque_nm, 3), peak_torque_nm: round(m.peakTorque, 3),
        peak_current_a: round(m.peakCurrent, 3), mean_current_a: round(m.steps ? m.currentSum / m.steps : 0, 3),
        final_speed_rpm: round(this.world.data.qvel[m.link.dofAdr] * 60 / (2 * Math.PI), 1),
        body_contact_pct: m.samples ? Math.round(100 * m.contactSamples / m.samples) : null,
        note: m.samples > 10 && m.contactSamples / m.samples < 0.5 ? `The body "${this.world.names.body[this.world.model.jnt_bodyid[m.link.jointId]]}" this motor turns touched nothing ${100 - Math.round(100 * m.contactSamples / m.samples)}% of the time: if it is a wheel, it is spinning in the air (check wheel radius against the chassis height and skids).` : undefined,
      })),
      ...this.steppers.map(s => ({ component: s.link.component, joint: s.link.joint, kind: 'stepper', model: s.spec.id, driver: s.driverId, steps_commanded: s.stepCount, skipped_full_steps: s.skipped, peak_torque_nm: round(s.peakTorque, 3), holding_torque_nm: s.spec.holding_torque_nm })),
    ]
    const telemetry = decimate(this.telemetry, 120)
    const passed = goals.length > 0 && goals.every(g => g.passed)
    return {
      passed, sim_time_s: round(this.world.data.time, 3), goals, events: this.events,
      actuators, rails: this.power.summary(),
      mcu: { min_v: round(Number.isFinite(this.mcuMinV) ? this.mcuMinV : this.power.mcuVoltage(), 2), brownouts: this.brownouts },
      wiring_issues: this.wiringIssues, warnings: this.warnings, telemetry, objects: this.objectReports(),
    }
  }

  /**
   * Static engineering checks, before anything runs: can each actuator hold
   * its load anywhere in its range, can each rail feed its worst case, and is
   * a free-standing robot able to catch itself?
   */
  designCheck() {
    const { model } = this.world
    const data = new this.mj.MjData(model)
    const items: { check: string; status: 'pass' | 'warn' | 'fail'; detail: string; recommendation?: string }[] = []
    try {
      // Every actuated hinge or slide. Servo torque is at the shaft; a slide servo pushes through its horn.
      const hornOf = (link: CompiledLink) => link.jointType === JNT.SLIDE ? (link.horn_radius_m ?? 0.012) : 1
      const actuated = [
        ...this.servos.map(s => ({ link: s.link, kind: 'servo' as const, label: s.spec.label, rail: s.rail, state: s,
          torque: (v: number) => s.spec.stall_torque_nm * Math.min(v, s.spec.max_v) / s.spec.nominal_v / hornOf(s.link),
          speed: (v: number) => s.spec.no_load_speed_rad_s * Math.min(v, s.spec.max_v) / s.spec.nominal_v * (s.link.jointType === JNT.SLIDE ? hornOf(s.link) : 1) })),
        ...this.motors.map(m => ({ link: m.link, kind: 'dc_motor' as const, label: m.spec.label, rail: m.rail, state: m,
          torque: () => m.spec.stall_torque_nm, speed: () => m.spec.no_load_speed_rad_s })),
        ...this.steppers.map(s => ({ link: s.link, kind: 'stepper' as const, label: s.spec.label, rail: s.rail, state: s,
          torque: () => s.spec.holding_torque_nm, speed: () => 0 })),
      ].filter(a => a.link.jointType === JNT.HINGE || a.link.jointType === JNT.SLIDE)
      const sweepable = actuated.filter(a => a.link.jointType === JNT.HINGE && model.jnt_limited[a.link.jointId])
      const samples = poseSamples(sweepable.map(a => [model.jnt_range[2 * a.link.jointId], model.jnt_range[2 * a.link.jointId + 1]]))
      const payloads = (this.spec.payloads ?? []).map(p => ({ id: this.bodyId(p.body), mass: p.mass_kg, name: p.body })).filter(p => p.id > 0)
      for (const p of this.spec.payloads ?? []) if (this.bodyId(p.body) <= 0) items.push({ check: 'payload', status: 'warn', detail: `Payload body "${p.body}" is not in the world; it was ignored.` })
      const worst = new Map<number, { torque: number; pose: number[] }>()
      const inertiaMax = new Map<number, number>()
      for (const pose of samples) {
        data.qpos.set(this.initialQpos)
        data.qvel.fill(0)
        sweepable.forEach((a, i) => { data.qpos[a.link.qposAdr] = pose[i] })
        this.mj.mj_forward(model, data)
        for (const a of actuated) {
          const dof = a.link.dofAdr
          let tau = data.qfrc_bias[dof]
          const j = a.link.jointId
          const anchor = [data.xanchor[3 * j], data.xanchor[3 * j + 1], data.xanchor[3 * j + 2]]
          const axis = [data.xaxis[3 * j], data.xaxis[3 * j + 1], data.xaxis[3 * j + 2]]
          const slide = a.link.jointType === JNT.SLIDE
          for (const p of payloads) {
            if (!isDescendant(model, p.id, model.jnt_bodyid[j])) continue
            if (slide) { tau -= axis[2] * -p.mass * G; continue }
            const r = [data.xipos[3 * p.id] - anchor[0], data.xipos[3 * p.id + 1] - anchor[1], data.xipos[3 * p.id + 2] - anchor[2]]
            const f = [0, 0, -p.mass * G]
            const moment = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]]
            tau -= axis[0] * moment[0] + axis[1] * moment[1] + axis[2] * moment[2]
          }
          const need = Math.abs(tau)
          if (need > (worst.get(dof)?.torque ?? -1)) worst.set(dof, { torque: need, pose: sweepable.map(s => data.qpos[s.link.qposAdr] * 180 / Math.PI) })
          const inertia = reflectedInertia(model, data, j, slide, payloads)
          if (inertia > (inertiaMax.get(dof) ?? 0)) inertiaMax.set(dof, inertia)
        }
      }
      const holding = new Map<Rail, number>()
      for (const a of actuated) {
        const w = worst.get(a.link.dofAdr)
        if (!w) continue
        const slide = a.link.jointType === JNT.SLIDE
        const unit = slide ? 'N' : 'N·m'
        const v = a.rail?.spec.voc ?? 5
        const available = a.torque(v)
        // Inertial load: reaching the actuator's full speed within 0.1 s at the heaviest pose.
        const omega = a.speed(v)
        const accel = omega / 0.1
        const inertial = (inertiaMax.get(a.link.dofAdr) ?? 0) * accel
        const gravityFree = w.torque < 1e-3 * Math.max(available, 1e-6)
        const need = w.torque + inertial
        const ratio = available / Math.max(need, 1e-6)
        const poseText = sweepable.length && !gravityFree ? ` (worst pose: ${sweepable.map((s, i) => `${s.link.joint}=${w.pose[i].toFixed(0)}°`).join(', ')})` : ''
        const status = ratio >= 2 ? 'pass' : ratio >= 1.2 ? 'warn' : 'fail'
        const better = a.kind === 'servo' && !slide ? SERVOS_BY_TORQUE.find(s => s.stall_torque_nm >= 2 * need) : undefined
        const loadText = gravityFree
          ? `carries no gravity load (its axis is ${slide ? 'horizontal' : 'vertical'}); accelerating ${slide ? 'what it moves' : 'the arm it turns'} to full speed (${slide ? `${(omega * 1000).toFixed(0)} mm/s` : `${(omega * 180 / Math.PI).toFixed(0)}°/s`}) in 0.1 s needs ${inertial.toFixed(3)} ${unit}`
          : `must hold ${w.torque.toFixed(3)} ${unit} against gravity${payloads.length ? ' with payload' : ''}${poseText}${inertial > 0 ? `, plus ${inertial.toFixed(3)} ${unit} to reach full speed in 0.1 s` : ''}`
        items.push({
          check: `torque:${a.link.component}`, status,
          detail: `${a.link.component} on "${a.link.joint}" ${loadText}; ${a.label} gives ${available.toFixed(3)} ${unit}${slide ? ` through a ${(hornOf(a.link) * 1000).toFixed(0)} mm horn` : ''} at ${v} V (${ratio >= 100 ? '>100' : ratio.toFixed(1)}× margin, aim for 2×).`,
          recommendation: status === 'pass' ? undefined : better ? `Use a ${better.label} (${better.stall_torque_nm.toFixed(2)} N·m), shorten the links after this joint, or move mass closer to the joint.` : slide ? 'Use a shorter horn (more force, less travel) or a stronger servo.' : 'Use a stronger actuator, add gearing, shorten the arm or lighten what it carries.',
        })
        if (a.kind === 'servo' && slide && Math.abs(data.xaxis[3 * a.link.jointId + 2]) < 0.5) {
          const mu = fingerFriction(model, a.link)
          const holds = 2 * mu * available / G
          items.push({
            check: `grip:${a.link.component}`, status: 'pass',
            detail: `${a.link.component} squeezes with up to ${available.toFixed(1)} N at stall. With pads of friction ${mu.toFixed(2)} on both sides it can hold about ${(holds * 1000).toFixed(0)} g against gravity (2·μ·F/g; the world uses the higher friction of the pad and the object). Driving the jaw past contact keeps the servo at stall: ${a.state.spec.stall_current_a} A while it grips.`,
          })
        }
        if (a.rail && a.kind === 'servo') {
          const s = a.state as ServoState
          const share = Math.min(1, w.torque / Math.max(available, 1e-6))
          holding.set(a.rail, (holding.get(a.rail) ?? 0) + s.spec.idle_current_a + (s.spec.stall_current_a - s.spec.idle_current_a) * share)
        }
      }
      // Power budget: the current to hold the worst pose must fit; every actuator stalled at once
      // (jammed arm, gripper squeezing) is the case worth surviving.
      const worstLoad = new Map<Rail, number>()
      for (const s of this.servos) if (s.rail) worstLoad.set(s.rail, (worstLoad.get(s.rail) ?? 0) + s.spec.stall_current_a)
      for (const m of this.motors) if (m.rail) {
        worstLoad.set(m.rail, (worstLoad.get(m.rail) ?? 0) + m.spec.stall_current_a)
        holding.set(m.rail, (holding.get(m.rail) ?? 0) + m.spec.no_load_current_a)
      }
      for (const s of this.steppers) if (s.rail) {
        worstLoad.set(s.rail, (worstLoad.get(s.rail) ?? 0) + 2 * s.spec.rated_current_a)
        holding.set(s.rail, (holding.get(s.rail) ?? 0) + 2 * s.spec.rated_current_a)
      }
      for (const [rail, amps] of worstLoad) {
        const hold = holding.get(rail) ?? 0
        const board = rail.id.startsWith('board:')
        const sagAt = (i: number) => Math.max(0, rail.spec.behaviour === 'cc' && i > rail.spec.limit_a ? rail.spec.voc * rail.spec.limit_a / i : rail.spec.voc - rail.spec.r_int * i)
        const holdFits = hold <= rail.spec.limit_a && sagAt(hold) > rail.spec.voc * 0.85 && (!board || hold < 0.5)
        const stallFits = amps <= rail.spec.limit_a && sagAt(amps) > rail.spec.voc * 0.85 && (!board || amps < 0.5)
        const status = !holdFits || (board && !stallFits) ? 'fail' : stallFits ? 'pass' : 'warn'
        items.push({
          check: `power:${rail.id}`, status,
          detail: `${rail.label} (${rail.spec.limit_a} A): holding the worst pose draws about ${hold.toFixed(2)} A (rail ≈ ${sagAt(hold).toFixed(2)} V); every actuator stalled at once draws ${amps.toFixed(2)} A (rail ≈ ${sagAt(amps).toFixed(2)} V${rail.spec.behaviour === 'cc' && amps > rail.spec.limit_a ? ', current-limited' : ''}).${status === 'warn' ? ' Moves that stall several joints together (a jam, the gripper squeezing while the arm lifts) will pull the rail down.' : ''}`,
          recommendation: status === 'pass' ? undefined : board ? 'Power motors and servos from a separate supply (a 5–6 V 3 A+ adapter, or a 2S LiPo through a 5 V buck) and join its ground to the board GND.' : `Use a supply rated for ${(status === 'fail' ? hold * 1.5 : amps * 1.1).toFixed(1)} A or more, or stagger the moves so fewer joints strain at once.`,
        })
      }
      // A robot standing on its own: how hard must its motors push to catch a fall?
      const free = Array.from({ length: model.njnt }, (_, j) => j).find(j => model.jnt_type[j] === JNT.FREE)
      if (free !== undefined && this.motors.length) {
        data.qpos.set(this.initialQpos); data.qvel.fill(0)
        this.mj.mj_forward(model, data)
        const root = model.jnt_bodyid[free]
        const mass = subtreeMass(model, root)
        const com = [data.subtree_com[3 * root], data.subtree_com[3 * root + 1], data.subtree_com[3 * root + 2]]
        const wheelAxle = Math.min(...this.motors.map(m => data.xanchor[3 * m.link.jointId + 2]))
        const h = com[2] - wheelAxle
        const need = mass * G * h * Math.sin(10 * Math.PI / 180)
        const have = this.motors.reduce((sum, m) => sum + m.spec.stall_torque_nm, 0)
        items.push({
          check: 'balance', status: have >= 1.5 * need ? 'pass' : have >= need ? 'warn' : 'fail',
          detail: `Robot mass ${mass.toFixed(3)} kg with its centre of mass ${(h * 100).toFixed(1)} cm above the wheel axles. Catching a 10° lean needs about ${need.toFixed(3)} N·m at the wheels; the motors give ${have.toFixed(3)} N·m together at stall.`,
          recommendation: have >= 1.5 * need ? undefined : 'Use higher-torque motors (JGA25-370 at 12 V), lower the centre of mass, or reduce the mass of the top deck.',
        })
      }
      for (const issue of this.wiringIssues) items.push({ check: 'wiring', status: 'fail', detail: issue })
      for (const warning of this.warnings) items.push({ check: 'model', status: 'warn', detail: warning })
    } finally {
      data.delete()
    }
    return {
      verdict: items.some(i => i.status === 'fail') ? 'fail' : items.some(i => i.status === 'warn') ? 'warn' : 'pass',
      items,
      summary: this.world.summary,
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.detach()
    this.world.data.delete()
    this.world.model.delete()
  }
}

/** Moment of inertia (hinge) or mass (slide) the joint moves, payloads included. */
function reflectedInertia(model: MjModel, data: MjData, joint: number, slide: boolean,
  payloads: { id: number; mass: number }[]) {
  const root = model.jnt_bodyid[joint]
  const anchor = [data.xanchor[3 * joint], data.xanchor[3 * joint + 1], data.xanchor[3 * joint + 2]]
  const axis = [data.xaxis[3 * joint], data.xaxis[3 * joint + 1], data.xaxis[3 * joint + 2]]
  const extra = new Map(payloads.map(p => [p.id, p.mass]))
  let total = 0
  for (let b = 1; b < model.nbody; b++) {
    if (!isDescendant(model, b, root)) continue
    const m = model.body_mass[b] + (extra.get(b) ?? 0)
    if (slide) { total += m; continue }
    const r = [data.xipos[3 * b] - anchor[0], data.xipos[3 * b + 1] - anchor[1], data.xipos[3 * b + 2] - anchor[2]]
    const along = r[0] * axis[0] + r[1] * axis[1] + r[2] * axis[2]
    const perp2 = r[0] ** 2 + r[1] ** 2 + r[2] ** 2 - along ** 2
    // Principal inertia rotated into the world, projected on the axis: Σ I_k (axis · e_k)².
    let own = 0
    for (let k = 0; k < 3; k++) {
      const e = [data.ximat[9 * b + k], data.ximat[9 * b + 3 + k], data.ximat[9 * b + 6 + k]]
      own += model.body_inertia[3 * b + k] * (axis[0] * e[0] + axis[1] * e[1] + axis[2] * e[2]) ** 2
    }
    total += own + m * Math.max(0, perp2)
  }
  return total
}

/** Friction of the pads on the body a slide servo moves (the highest sliding friction among its geoms). */
function fingerFriction(model: MjModel, link: CompiledLink) {
  const body = model.jnt_bodyid[link.jointId]
  let mu = 0
  for (let g = 0; g < model.ngeom; g++) if (model.geom_bodyid[g] === body) mu = Math.max(mu, model.geom_friction[3 * g])
  return mu || 1
}

const SERVOS_BY_TORQUE = Object.values(SERVOS).sort((a, b) => a.stall_torque_nm - b.stall_torque_nm)

function subtreeMass(model: { nbody: number; body_parentid: ArrayLike<number>; body_mass: ArrayLike<number> }, root: number) {
  let total = 0
  for (let b = 1; b < model.nbody; b++) {
    let cursor = b
    while (cursor > 0 && cursor !== root) cursor = model.body_parentid[cursor]
    if (cursor === root) total += model.body_mass[b]
  }
  return total
}

/** Grid over joint ranges (5 per joint), or random samples when the grid is too big. */
function poseSamples(ranges: number[][]): number[][] {
  if (!ranges.length) return [[]]
  const per = 5
  if (per ** ranges.length <= 3125) {
    let out: number[][] = [[]]
    for (const [lo, hi] of ranges) {
      const next: number[][] = []
      for (const prefix of out) for (let i = 0; i < per; i++) next.push([...prefix, lo + (hi - lo) * i / (per - 1)])
      out = next
    }
    return out
  }
  let seed = 7
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  return Array.from({ length: 2000 }, () => ranges.map(([lo, hi]) => lo + (hi - lo) * rand()))
}

function decimate<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items
  const out: T[] = []
  for (let i = 0; i < count; i++) out.push(items[Math.floor(i * (items.length - 1) / (count - 1))])
  return out
}
