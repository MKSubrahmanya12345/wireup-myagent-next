/**
 * The physics world of a project: MJCF written by the AI, plus the links that
 * tie circuit parts to its joints and sites.
 *
 * `compileWorld` turns that description into a MuJoCo model, injects the
 * sensors the linked parts need, applies datasheet gear-train properties to
 * actuated joints, and reports problems in words an agent can act on.
 */
import type { HardwareProject } from '../lib/hardware'
import type { Mujoco, MjModel, MjData } from './mujoco'
import { DC_MOTORS, SERVOS, dcMotorSpec, servoSpec, stepperSpec, round } from './specs'

export type PhysicsLink = {
  /** Canvas component id (servo1, m1, imu, …). Its type decides how it couples. */
  component: string
  /** For actuators and joint sensors (potentiometer, encoder). */
  joint?: string
  /** For position sensors (IMU, sonar, switch, load cell). */
  site?: string
  /** Part model from the spec tables (mg996r, jga25-370, nema17, …). Defaults from the part's properties. */
  model?: string
  /** Servo command (degrees) at which the joint is at 0. Default: the middle of travel. */
  zero_deg?: number
  /** +1 or -1: which way the joint turns for a rising command. */
  direction?: number
  /** Servo on a slide joint: horn/linkage radius converting rotation to travel, m. */
  horn_radius_m?: number
  /** Contact switch: force that closes it, N. */
  threshold_n?: number
}

export type PhysicsGoal =
  | { id?: string; type: 'body_in_site'; body: string; site: string; at_s?: number; hold_s?: number }
  | { id?: string; type: 'body_upright'; body: string; max_tilt_deg: number; from_s?: number; to_s?: number }
  | { id?: string; type: 'body_above'; body: string; min_z_m: number; from_s?: number; to_s?: number }
  | { id?: string; type: 'body_lifted'; body: string; min_z_m: number; by_s?: number }
  | { id?: string; type: 'joint_reaches'; joint: string; target_deg: number; tolerance_deg?: number; by_s?: number }
  | { id?: string; type: 'contact'; body_a: string; body_b: string; by_s?: number }
  | { id?: string; type: 'no_event'; event: 'brownout' | 'stall' | 'fuse_trip' | 'overcurrent' | 'driver_overcurrent' | 'skipped_steps' | 'joint_limit' }
  | { id?: string; type: 'body_moves'; body: string; min_distance_m: number; by_s?: number }

export type PhysicsDisturbance = { at_s: number; body: string; force_n: [number, number, number]; duration_s?: number }

export type PhysicsWorld = {
  world_xml: string
  links: PhysicsLink[]
  goals?: PhysicsGoal[]
  disturbances?: PhysicsDisturbance[]
  /** Extra mass carried by a body for the static torque check (e.g. the pen in the gripper). */
  payloads?: { body: string; mass_kg: number }[]
  revision?: number
  updated_at?: string
}

export const OBJ = { BODY: 1, JOINT: 3, GEOM: 5, SITE: 6, MESH: 10, ACTUATOR: 19, SENSOR: 20 } as const
export const JNT = { FREE: 0, BALL: 1, SLIDE: 2, HINGE: 3 } as const

export type LinkKind = 'servo' | 'dc_motor' | 'stepper' | 'imu' | 'distance' | 'switch' | 'load_cell' | 'pot'

export function linkKind(componentType: string): LinkKind | null {
  if (componentType === 'servo') return 'servo'
  if (componentType === 'dc-motor') return 'dc_motor'
  if (componentType === 'stepper-motor' || componentType === 'biaxial-stepper') return 'stepper'
  if (componentType === 'mpu6050') return 'imu'
  if (componentType === 'hc-sr04') return 'distance'
  if (componentType === 'pushbutton' || componentType === 'pushbutton-6mm' || componentType === 'tilt-switch') return 'switch'
  if (componentType === 'hx711') return 'load_cell'
  if (componentType === 'potentiometer' || componentType === 'slide-potentiometer') return 'pot'
  return null
}

export type CompiledLink = PhysicsLink & {
  kind: LinkKind
  type: string
  jointId: number
  dofAdr: number
  qposAdr: number
  jointType: number
  siteId: number
  sensorAdr: Record<string, number>
}

export type BodyInfo = { id: number; name: string; parent: number; mass: number; com: [number, number, number]; inertia: [number, number, number] }

export type CompiledWorld = {
  model: MjModel
  data: MjData
  links: CompiledLink[]
  names: { body: string[]; joint: string[]; site: string[]; geom: string[] }
  warnings: string[]
  summary: ReturnType<typeof summarize>
}

export class WorldError extends Error {
  constructor(message: string, readonly problems: string[]) { super(message); this.name = 'WorldError' }
}

function esc(name: string) { return name.replace(/[^A-Za-z0-9_.-]/g, '_') }

/** Sensors MuJoCo computes for us, injected per link. */
function sensorXml(link: PhysicsLink, kind: LinkKind): string {
  const base = `wu_${esc(link.component)}`
  if (!link.site) return ''
  if (kind === 'imu') return `<accelerometer name="${base}_acc" site="${link.site}"/><gyro name="${base}_gyro" site="${link.site}"/>`
  if (kind === 'distance') return `<rangefinder name="${base}_range" site="${link.site}"/>`
  if (kind === 'switch') return `<touch name="${base}_touch" site="${link.site}"/>`
  if (kind === 'load_cell') return `<force name="${base}_force" site="${link.site}"/>`
  return ''
}

export function injectSensors(xml: string, sensors: string) {
  if (!sensors) return xml
  const close = xml.lastIndexOf('</mujoco>')
  if (close < 0) throw new WorldError('world_xml must be a complete MJCF document ending in </mujoco>.', ['missing </mujoco>'])
  return `${xml.slice(0, close)}<sensor>${sensors}</sensor>\n${xml.slice(close)}`
}

export function compileWorld(mj: Mujoco, world: PhysicsWorld, project: HardwareProject): CompiledWorld {
  const problems: string[] = []
  const warnings: string[] = []
  if (typeof world.world_xml !== 'string' || !world.world_xml.includes('<mujoco')) {
    throw new WorldError('world_xml must be an MJCF document (<mujoco>…</mujoco>).', ['no <mujoco> root'])
  }
  const parts = new Map(project.components.map(part => [part.id, part]))
  const kinds = new Map<PhysicsLink, LinkKind>()
  const seen = new Set<string>()
  for (const link of world.links ?? []) {
    const part = parts.get(link.component)
    if (!part) { problems.push(`Link names component "${link.component}", which is not on the canvas. Components: ${[...parts.keys()].filter(id => id !== 'board').join(', ') || 'none'}.`); continue }
    const kind = linkKind(part.type)
    if (!kind) { problems.push(`Component "${link.component}" is a ${part.type}, which has no physical coupling. Linkable types: servo, dc-motor, stepper-motor, mpu6050, hc-sr04, pushbutton, tilt-switch, hx711, potentiometer.`); continue }
    if (seen.has(link.component)) { problems.push(`Component "${link.component}" is linked twice.`); continue }
    seen.add(link.component)
    const needsJoint = kind === 'servo' || kind === 'dc_motor' || kind === 'stepper' || kind === 'pot'
    if (needsJoint && !link.joint) problems.push(`${link.component} (${part.type}) needs "joint": the MJCF joint it drives or measures.`)
    if (!needsJoint && !link.site) problems.push(`${link.component} (${part.type}) needs "site": the MJCF site it is mounted at.`)
    if (link.direction !== undefined && link.direction !== 1 && link.direction !== -1) problems.push(`${link.component}: direction must be 1 or -1.`)
    kinds.set(link, kind)
  }
  if (problems.length) throw new WorldError(`The physics links have ${problems.length} problem(s).`, problems)

  const sensors = (world.links ?? []).map(link => sensorXml(link, kinds.get(link)!)).join('')
  const xml = injectSensors(world.world_xml, sensors)
  let model: MjModel
  try {
    model = mj.MjModel.from_xml_string(xml)
  } catch (error) {
    const text = String((error as Error)?.message ?? error).replace(/^MuJoCo Error:\s*/, '').trim()
    throw new WorldError(`MuJoCo rejected world_xml: ${text}`, [text])
  }
  // mj_id2name on an unnamed object can hand back a stray string from the WASM heap; a name
  // only counts when it resolves back to the same id.
  const nameOf = (type: number, i: number, fallback: string) => {
    const name = mj.mj_id2name(model!, type, i)
    return name && mj.mj_name2id(model!, type, name) === i ? name : fallback
  }
  const names = {
    body: Array.from({ length: model.nbody }, (_, i) => nameOf(OBJ.BODY, i, i === 0 ? 'world' : `body${i}`)),
    joint: Array.from({ length: model.njnt }, (_, i) => nameOf(OBJ.JOINT, i, `joint${i}`)),
    site: Array.from({ length: model.nsite }, (_, i) => nameOf(OBJ.SITE, i, `site${i}`)),
    geom: Array.from({ length: model.ngeom }, (_, i) => nameOf(OBJ.GEOM, i, '')),
  }

  const links: CompiledLink[] = []
  for (const link of world.links ?? []) {
    const kind = kinds.get(link)!
    const part = parts.get(link.component)!
    const jointId = link.joint ? mj.mj_name2id(model, OBJ.JOINT, link.joint) : -1
    const siteId = link.site ? mj.mj_name2id(model, OBJ.SITE, link.site) : -1
    if (link.joint && jointId < 0) { problems.push(`${link.component}: joint "${link.joint}" is not in the world. Joints: ${names.joint.join(', ') || 'none'}.`); continue }
    if (link.site && siteId < 0) { problems.push(`${link.component}: site "${link.site}" is not in the world. Sites: ${names.site.join(', ') || 'none'}.`); continue }
    const jointType = jointId >= 0 ? model.jnt_type[jointId] : -1
    if (jointId >= 0 && jointType !== JNT.HINGE && jointType !== JNT.SLIDE) { problems.push(`${link.component}: joint "${link.joint}" must be a hinge or slide joint.`); continue }
    if ((kind === 'dc_motor' || kind === 'stepper') && jointType !== JNT.HINGE) { problems.push(`${link.component}: a ${part.type} turns a shaft, so "${link.joint}" must be a hinge joint.`); continue }
    const sensorAdr: Record<string, number> = {}
    for (const suffix of ['acc', 'gyro', 'range', 'touch', 'force']) {
      const id = mj.mj_name2id(model, OBJ.SENSOR, `wu_${esc(link.component)}_${suffix}`)
      if (id >= 0) sensorAdr[suffix] = model.sensor_adr[id]
    }
    links.push({ ...link, kind, type: part.type, jointId, siteId, jointType, dofAdr: jointId >= 0 ? model.jnt_dofadr[jointId] : -1, qposAdr: jointId >= 0 ? model.jnt_qposadr[jointId] : -1, sensorAdr })
  }
  if (problems.length) { model.delete(); throw new WorldError(`The physics links have ${problems.length} problem(s).`, problems) }

  // Gear trains: apply the part's reflected inertia and friction where the AI left them unset.
  const actuatedDofs = new Set<number>()
  for (const link of links) {
    if (link.dofAdr < 0 || !(link.kind === 'servo' || link.kind === 'dc_motor' || link.kind === 'stepper')) continue
    if (actuatedDofs.has(link.dofAdr)) { problems.push(`Joint "${link.joint}" is driven by two actuators.`); continue }
    actuatedDofs.add(link.dofAdr)
    const props = parts.get(link.component)?.properties ?? {}
    const spec = link.kind === 'servo' ? servoSpec(link.model ?? props.model) : link.kind === 'dc_motor' ? dcMotorSpec(link.model ?? props.model, props) : stepperSpec(link.model ?? props.model)
    const d = link.dofAdr
    // The part's numbers are at its rotating shaft. Through a horn of radius r onto a slide joint,
    // inertia and damping scale by 1/r² and friction torque by 1/r.
    const r = link.jointType === JNT.SLIDE ? (link.horn_radius_m ?? 0.012) : 1
    if (!(model.dof_armature[d] > 0)) model.dof_armature[d] = spec.armature / (r * r)
    if ('damping' in spec && !(model.dof_damping[d] > 0)) model.dof_damping[d] = spec.damping / (r * r)
    if ('frictionloss' in spec && !(model.dof_frictionloss[d] > 0)) model.dof_frictionloss[d] = spec.frictionloss / r
    if (link.kind === 'servo') {
      const servo = servoSpec(link.model ?? props.model)
      if (link.jointType === JNT.HINGE && model.jnt_limited[link.jointId]) {
        const span = (model.jnt_range[2 * link.jointId + 1] - model.jnt_range[2 * link.jointId]) * 180 / Math.PI
        if (span > servo.travel_deg + 1) warnings.push(`Joint "${link.joint}" allows ${span.toFixed(0)}° but ${servo.label} only travels ${servo.travel_deg}°.`)
      }
      if (link.model && !SERVOS[link.model.toLowerCase().replace(/[^a-z0-9]/g, '')]) warnings.push(`${link.component}: servo model "${link.model}" is unknown, using ${servo.label}. Known: ${Object.keys(SERVOS).join(', ')}.`)
    }
    if (link.kind === 'dc_motor' && link.model && !DC_MOTORS[link.model.toLowerCase()]) warnings.push(`${link.component}: motor model "${link.model}" is unknown; using the canvas part's nominalVoltage/gearRatio/stallCurrentA.`)
  }
  if (problems.length) { model.delete(); throw new WorldError(`The physics links have ${problems.length} problem(s).`, problems) }
  // The servo and motor models are explicit forces; keep the step small enough for them.
  if (model.opt.timestep > 0.002) { warnings.push(`timestep ${model.opt.timestep}s is coarse for servo control; using 0.002s.`); model.opt.timestep = 0.002 }

  const data = new mj.MjData(model)
  mj.mj_forward(model, data)
  warnings.push(...initialOverlaps(model, data, names))
  const summary = summarize(model, data, names)
  if (summary.total_mass_kg <= 0) warnings.push('The world has no mass: give bodies mass or density.')
  return { model, data, links, names, warnings, summary }
}

export function summarize(model: MjModel, data: MjData, names: { body: string[]; joint: string[]; site: string[] }) {
  const bodies: BodyInfo[] = []
  for (let i = 1; i < model.nbody; i++) {
    bodies.push({
      id: i, name: names.body[i], parent: model.body_parentid[i], mass: round(model.body_mass[i], 4),
      com: [round(data.xipos[3 * i], 4), round(data.xipos[3 * i + 1], 4), round(data.xipos[3 * i + 2], 4)],
      inertia: [model.body_inertia[3 * i], model.body_inertia[3 * i + 1], model.body_inertia[3 * i + 2]].map(v => Number(v.toExponential(3))) as [number, number, number],
    })
  }
  const joints = Array.from({ length: model.njnt }, (_, j) => ({
    name: names.joint[j], type: ['free', 'ball', 'slide', 'hinge'][model.jnt_type[j]] ?? 'unknown',
    body: names.body[model.jnt_bodyid[j]],
    range: model.jnt_limited[j] ? [model.jnt_range[2 * j], model.jnt_range[2 * j + 1]].map(v => model.jnt_type[j] === JNT.HINGE ? round(v * 180 / Math.PI, 1) : round(v, 4)) : null,
    unit: model.jnt_type[j] === JNT.HINGE ? 'deg' : model.jnt_type[j] === JNT.SLIDE ? 'm' : null,
  }))
  const total = bodies.reduce((sum, b) => sum + b.mass, 0)
  return {
    total_mass_kg: round(total, 4), bodies, joints, sites: names.site,
    timestep_s: model.opt.timestep, gravity: Array.from(model.opt.gravity),
    counts: { bodies: model.nbody - 1, geoms: model.ngeom, joints: model.njnt, sites: model.nsite },
  }
}

/** Children-of relation for "is this body carried by that joint?". */
export function isDescendant(model: MjModel, body: number, ancestor: number) {
  for (let b = body; b > 0; b = model.body_parentid[b]) if (b === ancestor) return true
  return ancestor === 0
}

/**
 * Bodies that interpenetrate in the starting pose. MuJoCo only skips
 * parent–child pairs when the parent can move, so a link that overlaps a base
 * welded to the world collides with it and locks its joint: the most common
 * mistake in a hand-written arm.
 */
export function initialOverlaps(model: MjModel, data: MjData, names: { body: string[] }) {
  const found = new Map<string, number>()
  const contacts = data.contact
  try {
    for (let i = 0; i < data.ncon; i++) {
      const c = contacts.get(i)
      if (!c || c.dist > -0.0005) continue
      const a = model.geom_bodyid[c.geom1], b = model.geom_bodyid[c.geom2]
      if (a === b) continue
      const key = [names.body[a], names.body[b]].sort().join(' ↔ ')
      found.set(key, Math.min(found.get(key) ?? 0, c.dist))
    }
  } finally {
    contacts.delete()
  }
  return [...found].map(([pair, dist]) => `${pair} overlap by ${(-dist * 1000).toFixed(1)} mm in the starting pose. They will collide, jam the joint between them or fly apart. Move them apart, or add <contact><exclude body1="…" body2="…"/></contact> if they are meant to nest.`)
}
