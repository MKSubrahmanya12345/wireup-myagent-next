/**
 * Hard-coded electromechanical models of the parts WireUp simulates in 3D.
 *
 * These are the part of the stack the AI never invents: every value below is a
 * typical datasheet or bench-measured figure for the named part, and every
 * equation is the standard first-order model engineers size parts with. The AI
 * builds the world (links, masses, objects); these numbers decide whether the
 * machine it built can actually move it.
 */

export const G = 9.80665
export const KGCM = G / 100 // 1 kg·cm in N·m

/** A hobby RC servo: PWM pulse in, position-controlled torque out. */
export type ServoSpec = {
  id: string
  label: string
  /** Stall torque at `nominal_v`, N·m. Scales linearly with supply voltage. */
  stall_torque_nm: number
  /** No-load speed at `nominal_v`, rad/s. Scales linearly with supply voltage. */
  no_load_speed_rad_s: number
  nominal_v: number
  min_v: number
  max_v: number
  /** Current at stall and at idle (holding, no load), A, at `nominal_v`. */
  stall_current_a: number
  idle_current_a: number
  /** Pulse range that maps to `travel_deg` of travel (Arduino Servo.h writes 544–2400 µs). */
  min_pulse_us: number
  max_pulse_us: number
  travel_deg: number
  /** Width of the controller deadband, µs of pulse. */
  deadband_us: number
  /** Reflected rotor inertia through the gear train, kg·m². */
  armature: number
  /** Viscous gear-train damping, N·m·s/rad, and dry friction, N·m. */
  damping: number
  frictionloss: number
  mass_kg: number
  /** Body size of the case, m (length, width, height), for modelling it. */
  case_m: [number, number, number]
  price_usd: number
  notes: string
}

export const SERVOS: Record<string, ServoSpec> = {
  sg90: {
    id: 'sg90', label: 'TowerPro SG90 (9 g micro, plastic gears)',
    stall_torque_nm: 1.8 * KGCM, no_load_speed_rad_s: (Math.PI / 3) / 0.10, nominal_v: 4.8, min_v: 3.5, max_v: 6.0,
    stall_current_a: 0.65, idle_current_a: 0.006, min_pulse_us: 544, max_pulse_us: 2400, travel_deg: 180,
    deadband_us: 10, armature: 0.0015, damping: 0.004, frictionloss: 0.006, mass_kg: 0.009,
    case_m: [0.0228, 0.0122, 0.0285], price_usd: 2,
    notes: 'Fine for grippers and wrists of very light arms. Plastic gears strip under shock loads.',
  },
  mg90s: {
    id: 'mg90s', label: 'TowerPro MG90S (13 g micro, metal gears)',
    stall_torque_nm: 2.0 * KGCM, no_load_speed_rad_s: (Math.PI / 3) / 0.10, nominal_v: 4.8, min_v: 3.5, max_v: 6.0,
    stall_current_a: 0.7, idle_current_a: 0.008, min_pulse_us: 544, max_pulse_us: 2400, travel_deg: 180,
    deadband_us: 5, armature: 0.0018, damping: 0.005, frictionloss: 0.008, mass_kg: 0.0134,
    case_m: [0.0228, 0.0122, 0.0285], price_usd: 4,
    notes: 'SG90 footprint with metal gears; the usual gripper servo.',
  },
  mg996r: {
    id: 'mg996r', label: 'TowerPro MG996R (55 g standard, metal gears)',
    stall_torque_nm: 9.4 * KGCM, no_load_speed_rad_s: (Math.PI / 3) / 0.17, nominal_v: 4.8, min_v: 4.0, max_v: 7.2,
    stall_current_a: 2.5, idle_current_a: 0.01, min_pulse_us: 544, max_pulse_us: 2400, travel_deg: 180,
    deadband_us: 5, armature: 0.006, damping: 0.02, frictionloss: 0.03, mass_kg: 0.055,
    case_m: [0.0407, 0.0197, 0.0429], price_usd: 6,
    notes: 'The common shoulder/elbow servo for desk arms. Draws up to 2.5 A at stall: never power it from a board 5V pin.',
  },
  ds3218: {
    id: 'ds3218', label: 'DS3218 (60 g high-torque digital)',
    stall_torque_nm: 19 * KGCM, no_load_speed_rad_s: (Math.PI / 3) / 0.16, nominal_v: 5.0, min_v: 4.8, max_v: 6.8,
    stall_current_a: 3.0, idle_current_a: 0.012, min_pulse_us: 500, max_pulse_us: 2500, travel_deg: 270,
    deadband_us: 3, armature: 0.01, damping: 0.03, frictionloss: 0.04, mass_kg: 0.06,
    case_m: [0.04, 0.02, 0.0405], price_usd: 14,
    notes: '270° travel (500–2500 µs). For shoulders of longer arms or heavier payloads.',
  },
}

export const DEFAULT_SERVO = 'sg90'

/** A brushed gearmotor, modelled as a DC machine behind a gearbox (output-shaft quantities). */
export type DcMotorSpec = {
  id: string
  label: string
  nominal_v: number
  /** Output-shaft stall torque and no-load speed at `nominal_v`. */
  stall_torque_nm: number
  no_load_speed_rad_s: number
  stall_current_a: number
  no_load_current_a: number
  gear_ratio: number
  armature: number
  mass_kg: number
  price_usd: number
  notes: string
}

export const DC_MOTORS: Record<string, DcMotorSpec> = {
  'tt-48': {
    id: 'tt-48', label: 'Yellow TT gearmotor 1:48 (3–6 V)', nominal_v: 6,
    stall_torque_nm: 0.8 * KGCM, no_load_speed_rad_s: 200 * 2 * Math.PI / 60, stall_current_a: 1.2, no_load_current_a: 0.15,
    gear_ratio: 48, armature: 0.0004, mass_kg: 0.03, price_usd: 2,
    notes: 'Cheap robot-car motor. Large backlash and low torque: weak for balancing robots.',
  },
  'n20-100': {
    id: 'n20-100', label: 'N20 micro gearmotor 1:100 (6 V)', nominal_v: 6,
    stall_torque_nm: 1.0 * KGCM, no_load_speed_rad_s: 300 * 2 * Math.PI / 60, stall_current_a: 0.6, no_load_current_a: 0.06,
    gear_ratio: 100, armature: 0.0003, mass_kg: 0.01, price_usd: 4,
    notes: 'Small and precise; usually paired with a hall encoder.',
  },
  'jga25-370': {
    id: 'jga25-370', label: 'JGA25-370 gearmotor 1:34 (12 V)', nominal_v: 12,
    stall_torque_nm: 4.0 * KGCM, no_load_speed_rad_s: 280 * 2 * Math.PI / 60, stall_current_a: 2.2, no_load_current_a: 0.1,
    gear_ratio: 34, armature: 0.0015, mass_kg: 0.095, price_usd: 9,
    notes: 'The common motor for self-balancing robots: enough torque and speed at 12 V.',
  },
}

export const DEFAULT_DC_MOTOR = 'tt-48'

/** H-bridge drivers: per-channel limits and the voltage the bridge loses. */
export type DriverSpec = {
  id: string; label: string
  /** Bridge resistance (MOSFET drivers) and fixed drop (bipolar drivers). */
  r_on_ohm: number; drop_v: number
  continuous_a: number; peak_a: number
  min_vm: number; max_vm: number
}

export const DRIVERS: Record<string, DriverSpec> = {
  'motor-driver-tb6612fng': { id: 'tb6612fng', label: 'TB6612FNG', r_on_ohm: 0.5, drop_v: 0, continuous_a: 1.2, peak_a: 3.2, min_vm: 2.5, max_vm: 13.5 },
  'motor-driver-l293d': { id: 'l293d', label: 'L293D', r_on_ohm: 0, drop_v: 1.4, continuous_a: 0.6, peak_a: 1.2, min_vm: 4.5, max_vm: 36 },
}

/** Stepper motors driven by an A4988 step/dir driver. */
export type StepperSpec = {
  id: string; label: string; step_deg: number
  /** Holding torque at rated current; pull-out torque falls linearly to zero at `max_speed_rad_s`. */
  holding_torque_nm: number; max_speed_rad_s: number
  rated_current_a: number; armature: number; mass_kg: number; price_usd: number
}

export const STEPPERS: Record<string, StepperSpec> = {
  'nema17': { id: 'nema17', label: 'NEMA 17 (1.8°, 40 N·cm)', step_deg: 1.8, holding_torque_nm: 0.4, max_speed_rad_s: 60, rated_current_a: 1.5, armature: 0.0006, mass_kg: 0.28, price_usd: 10 },
  'nema17-pancake': { id: 'nema17-pancake', label: 'NEMA 17 pancake (1.8°, 13 N·cm)', step_deg: 1.8, holding_torque_nm: 0.13, max_speed_rad_s: 60, rated_current_a: 1.0, armature: 0.0002, mass_kg: 0.13, price_usd: 9 },
}

export const DEFAULT_STEPPER = 'nema17'

/** Power sources. Internal resistance is what makes a rail sag under motor load. */
export type SourceSpec = {
  /** Open-circuit voltage, V. */
  voc: number
  /** Internal resistance, Ω (cable + fuse for USB; cell resistance for batteries). */
  r_int: number
  /** Current at which the source limits (constant-current supply), trips (fuse) or is damaged, A. */
  limit_a: number
  behaviour: 'cc' | 'fuse' | 'battery' | 'regulator'
  label: string
}

/** USB port behind the Uno/Nano/Mega 500 mA polyfuse (hold 0.5 A, trips near 1 A). */
export const USB_SOURCE: SourceSpec = { voc: 5.0, r_int: 0.35, limit_a: 1.0, behaviour: 'fuse', label: 'USB 5 V (500 mA polyfuse)' }
/** The Pico's VBUS/VSYS path; the 3V3 regulator itself is rated 300 mA. */
export const PICO_USB_SOURCE: SourceSpec = { voc: 5.0, r_int: 0.4, limit_a: 1.0, behaviour: 'fuse', label: 'USB VBUS' }

export const BATTERIES: Record<string, (props: Record<string, unknown>) => SourceSpec> = {
  'battery-aa': () => ({ voc: 1.5, r_int: 0.15, limit_a: 2, behaviour: 'battery', label: 'AA cell' }),
  'battery-9v': () => ({ voc: 9.0, r_int: 1.7, limit_a: 0.5, behaviour: 'battery', label: '9 V PP3 battery' }),
  'battery-coin-cell': () => ({ voc: 3.0, r_int: 15, limit_a: 0.02, behaviour: 'battery', label: 'CR2032 coin cell' }),
  'battery-lipo-2s': props => {
    const nominal = num(props.nominalVoltage, 7.4)
    const capacityAh = num(props.capacityMah, 2200) / 1000
    const c = num(props.cRating, 20)
    return { voc: nominal * 8.4 / 7.4 * 0.95, r_int: 0.04, limit_a: capacityAh * c, behaviour: 'battery', label: `2S LiPo ${Math.round(capacityAh * 1000)} mAh ${c}C` }
  },
}

/** Brown-out reset thresholds by board family, V on the MCU supply rail. */
export const BROWNOUT_V: Record<string, number> = {
  'arduino-uno': 2.7, 'arduino-nano': 2.7, 'arduino-mega': 2.7,
  'pi-pico': 3.0, 'pi-pico-w': 3.0, 'esp32-s3': 3.0, 'esp32-c3': 3.0,
}

export function num(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : fallback
}

export function servoSpec(id: unknown): ServoSpec {
  const key = typeof id === 'string' ? id.toLowerCase().replace(/[^a-z0-9]/g, '') : ''
  return SERVOS[key] ?? SERVOS[DEFAULT_SERVO]
}

export function dcMotorSpec(id: unknown, props: Record<string, unknown> = {}): DcMotorSpec {
  const key = typeof id === 'string' ? id.toLowerCase() : ''
  if (DC_MOTORS[key]) return DC_MOTORS[key]
  // The canvas part carries nominalVoltage/gearRatio/stallCurrentA: scale a TT motor to them.
  const base = DC_MOTORS[DEFAULT_DC_MOTOR]
  const v = num(props.nominalVoltage, base.nominal_v)
  const ratio = num(props.gearRatio, base.gear_ratio)
  const stall = num(props.stallCurrentA, base.stall_current_a)
  const k = ratio / base.gear_ratio
  return {
    ...base, id: 'custom', label: `DC gearmotor ${v} V 1:${ratio}`, nominal_v: v, gear_ratio: ratio,
    stall_current_a: stall,
    // Same motor constant: stall torque follows stall current and the gear ratio.
    stall_torque_nm: base.stall_torque_nm * k * (stall / base.stall_current_a),
    no_load_speed_rad_s: base.no_load_speed_rad_s / k * (v / base.nominal_v),
  }
}

export function stepperSpec(id: unknown): StepperSpec {
  return STEPPERS[typeof id === 'string' ? id.toLowerCase() : ''] ?? STEPPERS[DEFAULT_STEPPER]
}

/**
 * Hobby-servo torque: a saturated PD loop whose available torque follows the
 * motor's torque–speed line, scaled by the supply voltage it actually gets.
 * Returns the torque on the joint and the current the servo pulls from its rail.
 */
export function servoTorque(spec: ServoSpec, targetRad: number, q: number, qd: number, supplyV: number) {
  if (supplyV < spec.min_v * 0.8) return { torque: 0, current: 0, saturated: false, powered: false }
  const vScale = Math.min(supplyV, spec.max_v) / spec.nominal_v
  const stall = spec.stall_torque_nm * vScale
  const omega0 = spec.no_load_speed_rad_s * vScale
  const radPerUs = (spec.travel_deg * Math.PI / 180) / (spec.max_pulse_us - spec.min_pulse_us)
  const deadband = spec.deadband_us * radPerUs / 2
  let error = targetRad - q
  error = Math.abs(error) <= deadband ? 0 : error - Math.sign(error) * deadband
  // Full torque at ~4° of error, as hobby servo controllers are tuned.
  const kp = stall / (4 * Math.PI / 180)
  // Critically-damped-ish against the reflected armature.
  const kd = 2 * Math.sqrt(kp * Math.max(spec.armature, 1e-5))
  let command = kp * error - kd * qd
  // The motor cannot make more torque than its line allows at this speed in the
  // driving direction; braking (opposing motion) is limited by stall torque.
  const driving = Math.sign(command) === Math.sign(qd) && qd !== 0
  const available = driving ? Math.max(0, stall * (1 - Math.abs(qd) / omega0)) : stall
  const saturated = Math.abs(command) >= available
  command = Math.max(-available, Math.min(available, command))
  const load = Math.abs(command) / Math.max(stall, 1e-9)
  const current = spec.idle_current_a + (spec.stall_current_a * vScale - spec.idle_current_a) * load
  return { torque: command, current, saturated, powered: true }
}

/**
 * Brushed gearmotor: V = I·R + Ke·ω, τ = Kt·I − friction. `appliedV` is the
 * bridge output (signed); `coast` means the bridge is high-impedance.
 */
export function dcMotorTorque(spec: DcMotorSpec, appliedV: number, qd: number, coast: boolean) {
  const r = spec.nominal_v / spec.stall_current_a
  const ke = (spec.nominal_v - spec.no_load_current_a * r) / spec.no_load_speed_rad_s
  const kt = spec.stall_torque_nm / (spec.stall_current_a - spec.no_load_current_a)
  const friction = kt * spec.no_load_current_a
  const backEmf = ke * qd
  // A coasting bridge only conducts through its body diodes once the back-EMF exceeds the rail; ignore that.
  const current = coast ? 0 : (appliedV - backEmf) / r
  let torque = kt * current
  if (Math.abs(qd) > 1e-3) torque -= friction * Math.sign(qd)
  else if (Math.abs(torque) < friction) torque = 0
  else torque -= friction * Math.sign(torque)
  return { torque, current }
}

/** Stepper pull-out torque at speed. */
export function stepperAvailableTorque(spec: StepperSpec, qd: number) {
  return spec.holding_torque_nm * Math.max(0.05, 1 - Math.abs(qd) / spec.max_speed_rad_s)
}

/** A compact table the AI can read to pick parts. */
export function specCatalog() {
  return {
    servos: Object.values(SERVOS).map(s => ({
      model: s.id, label: s.label,
      stall_torque_nm: round(s.stall_torque_nm, 3), stall_torque_kgcm: round(s.stall_torque_nm / KGCM, 1), at_v: s.nominal_v,
      speed_s_per_60deg: round((Math.PI / 3) / s.no_load_speed_rad_s, 3), stall_current_a: s.stall_current_a,
      voltage_range: [s.min_v, s.max_v], pulse_us: [s.min_pulse_us, s.max_pulse_us], travel_deg: s.travel_deg,
      mass_kg: s.mass_kg, case_m: s.case_m, price_usd: s.price_usd, notes: s.notes,
    })),
    dc_motors: Object.values(DC_MOTORS).map(s => ({
      model: s.id, label: s.label, nominal_v: s.nominal_v, stall_torque_nm: round(s.stall_torque_nm, 3),
      no_load_rpm: Math.round(s.no_load_speed_rad_s * 60 / (2 * Math.PI)), stall_current_a: s.stall_current_a,
      gear_ratio: s.gear_ratio, mass_kg: s.mass_kg, price_usd: s.price_usd, notes: s.notes,
    })),
    steppers: Object.values(STEPPERS).map(s => ({ model: s.id, label: s.label, step_deg: s.step_deg, holding_torque_nm: s.holding_torque_nm, rated_current_a: s.rated_current_a, mass_kg: s.mass_kg, price_usd: s.price_usd })),
    drivers: Object.entries(DRIVERS).map(([type, d]) => ({ component_type: type, ...d })),
  }
}

export function round(value: number, digits = 3) {
  const f = 10 ** digits
  return Math.round(value * f) / f
}
