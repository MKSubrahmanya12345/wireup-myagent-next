/**
 * Power and signal topology of a WireUp circuit, as the physics bridge needs it.
 *
 * Nets come from the canvas wires. Sources (USB, bench supplies, batteries,
 * regulators) have internal resistance and limits, so the motors the physics
 * world loads them with pull their rail down — and the MCU on that rail browns
 * out exactly where real hardware would.
 */
import type { HardwareProject } from '../lib/hardware'
import { BATTERIES, BROWNOUT_V, PICO_USB_SOURCE, USB_SOURCE, num, type SourceSpec } from './specs'

export type PinResolver = (pinName: string) => number | null

type Endpoint = { component: string; pin: string }

/** Pins of one part that are the same node inside it (GND.1/GND.2, A4/A4.2). */
function canonicalPin(pin: string) {
  return pin.replace(/\.\d+$/, '')
}

export class Nets {
  private parent = new Map<string, string>()
  constructor(project: HardwareProject) {
    for (const wire of project.wires) this.union(this.key(wire.from), this.key(wire.to))
    // A resistor is not a node, but a pull-up is still the same net for power purposes only
    // when tiny: ignore. Boards tie their rails internally.
    for (const part of project.components) {
      if (part.id !== 'board') continue
      const grounds = ['GND', 'GND.1', 'GND.2', 'GND.3', 'GND.4']
      for (const g of grounds) this.union(this.key({ component: part.id, pin: 'GND' }), this.key({ component: part.id, pin: g }))
    }
  }
  key(endpoint: Endpoint) { return `${endpoint.component}:${canonicalPin(endpoint.pin)}` }
  private find(k: string): string {
    let root = k
    while (this.parent.has(root) && this.parent.get(root) !== root) root = this.parent.get(root)!
    let cursor = k
    while (this.parent.has(cursor) && this.parent.get(cursor) !== root) { const next = this.parent.get(cursor)!; this.parent.set(cursor, root); cursor = next }
    return root
  }
  private union(a: string, b: string) {
    if (!this.parent.has(a)) this.parent.set(a, a)
    if (!this.parent.has(b)) this.parent.set(b, b)
    const ra = this.find(a), rb = this.find(b)
    if (ra !== rb) this.parent.set(ra, rb)
  }
  net(component: string, pin: string) { return this.find(this.key({ component, pin })) }
  connected(component: string, pin: string) { return this.parent.has(this.key({ component, pin })) && this.members(this.net(component, pin)).length > 1 }
  members(net: string): Endpoint[] {
    const out: Endpoint[] = []
    for (const k of this.parent.keys()) if (this.find(k) === net) {
      const at = k.indexOf(':')
      out.push({ component: k.slice(0, at), pin: k.slice(at + 1) })
    }
    return out
  }
  /** Board pins (as MCU pin numbers) that share a net with this endpoint. */
  boardPins(component: string, pin: string, resolve: PinResolver): number[] {
    const pins = new Set<number>()
    if (!this.parent.has(this.key({ component, pin }))) return []
    for (const member of this.members(this.net(component, pin))) {
      if (member.component !== 'board') continue
      const n = resolve(member.pin)
      if (n !== null) pins.add(n)
    }
    return [...pins]
  }
  boardPinNames(component: string, pin: string): string[] {
    if (!this.parent.has(this.key({ component, pin }))) return []
    return this.members(this.net(component, pin)).filter(m => m.component === 'board').map(m => m.pin)
  }
}

export type RailEvent = { kind: 'fuse_trip' | 'fuse_reset' | 'overcurrent' | 'supply_limit' | 'regulator_dropout'; rail: string; message: string }

type Rail = {
  id: string
  net: string
  label: string
  spec: SourceSpec
  /** Ground net of the source's negative terminal. */
  ground: string | null
  /** For regulators: the rail feeding it and its efficiency. */
  input?: Rail
  efficiency?: number
  dropout_v?: number
  voltage: number
  load_a: number
  peak_a: number
  min_v: number
  fuse_heat: number
  tripped: boolean
  limited: boolean
}

const BOARD_USB_PINS = new Set(['5V', 'VBUS', 'VSYS', '5V0'])
const BOARD_3V3_PINS = new Set(['3.3V', '3V3', '3V3_OUT', '3.3'])

/** Every supply in the circuit and the nets they drive. */
export class PowerNetwork {
  readonly rails: Rail[] = []
  readonly boardGround: string
  readonly mcuRail: Rail | null
  readonly brownoutV: number
  private byNet = new Map<string, Rail>()
  private pending = new Map<Rail, number>()
  readonly warnings: string[] = []

  constructor(private project: HardwareProject, readonly nets: Nets) {
    const board = project.components.find(part => part.id === 'board')
    this.boardGround = nets.net('board', 'GND')
    this.brownoutV = BROWNOUT_V[project.board] ?? 2.7
    const pico = project.board.startsWith('pi-pico')
    const boardPins = new Set<string>()
    for (const wire of project.wires) for (const end of [wire.from, wire.to]) if (end.component === 'board') boardPins.add(canonicalPin(end.pin))

    for (const part of project.components) {
      if (part.type === 'power-supply') {
        const props = { ...(part.properties ?? {}) }
        const spec: SourceSpec = { voc: num(props.voltage, 5), r_int: 0.02, limit_a: num(props.currentLimit, 1), behaviour: 'cc', label: `Bench supply ${num(props.voltage, 5)} V / ${num(props.currentLimit, 1)} A` }
        this.addRail(`${part.id}:SIG`, nets.net(part.id, 'SIG'), spec.label, spec, nets.net(part.id, 'GND'))
      } else if (BATTERIES[part.type]) {
        const spec = BATTERIES[part.type](part.properties ?? {})
        this.addRail(`${part.id}:+`, nets.net(part.id, '+'), spec.label, spec, nets.net(part.id, '−'))
      }
    }
    // Board USB rail. If a source feeds VIN, an Uno-class board switches to its
    // onboard 1 A regulator instead.
    let usb: Rail | null = null
    if (board) {
      const vinFeed = this.byNet.get(nets.net('board', 'VIN')) ?? null
      const usbSpec = pico ? PICO_USB_SOURCE : USB_SOURCE
      const pinName = pico ? 'VBUS' : '5V'
      usb = this.addRail(`board:${pinName}`, nets.net('board', pinName), usbSpec.label, usbSpec, this.boardGround)
      if (!pico) for (const alias of BOARD_USB_PINS) if (boardPins.has(alias)) this.byNet.set(nets.net('board', alias), usb)
      if (pico) this.byNet.set(nets.net('board', 'VSYS'), usb)
      if (vinFeed) {
        usb.spec = { voc: 5.0, r_int: 0.1, limit_a: 0.8, behaviour: 'regulator', label: 'Board 5 V regulator (from VIN)' }
        usb.input = vinFeed
        usb.efficiency = 5 / Math.max(vinFeed.spec.voc, 5)
        usb.dropout_v = 1.2
      }
      const reg3 = this.addRail('board:3V3', nets.net('board', pico ? '3V3' : '3.3V'), 'Board 3.3 V regulator',
        { voc: 3.3, r_int: 0.2, limit_a: pico ? 0.3 : 0.15, behaviour: 'regulator', label: 'Board 3.3 V regulator' }, this.boardGround)
      reg3.input = usb
      reg3.efficiency = 3.3 / 5
      reg3.dropout_v = 0.3
      for (const alias of BOARD_3V3_PINS) if (boardPins.has(alias)) this.byNet.set(nets.net('board', alias), reg3)
    }
    this.mcuRail = usb
    // Regulators last, so their input rail already exists.
    for (const part of project.components) {
      if (part.type !== 'reg-buck-5v') continue
      const props = part.properties ?? {}
      const input = this.byNet.get(nets.net(part.id, 'VIN')) ?? null
      const out = num(props.outputV, 5)
      const rail = this.addRail(`${part.id}:VOUT`, nets.net(part.id, 'VOUT'), `Buck ${out} V`, { voc: out, r_int: 0.03, limit_a: num(props.maxCurrentA, 2.5), behaviour: 'regulator', label: `Buck converter ${out} V / ${num(props.maxCurrentA, 2.5)} A` }, nets.net(part.id, 'GND'))
      if (input) { rail.input = input; rail.efficiency = 0.9; rail.dropout_v = 0.5 }
      else { rail.voltage = 0; this.warnings.push(`${part.id} (buck converter) has nothing on VIN, so its VOUT is dead.`) }
    }
    for (const rail of this.rails) {
      if (rail.ground && rail.ground !== this.boardGround && rail.id.indexOf('board:') !== 0) {
        this.warnings.push(`${rail.label} (${rail.id.split(':')[0]}) has its negative terminal on a different net from the board GND. Signals only work with a common ground: wire its GND/− to the board GND.`)
      }
    }
  }

  private addRail(id: string, net: string, label: string, spec: SourceSpec, ground: string | null): Rail {
    const existing = this.byNet.get(net)
    const rail: Rail = { id, net, label, spec, ground, voltage: spec.voc, load_a: 0, peak_a: 0, min_v: Infinity, fuse_heat: 0, tripped: false, limited: false }
    if (existing) {
      this.warnings.push(`${existing.label} and ${label} are wired to the same net. Two supplies fighting each other damage both; the higher voltage is assumed to win.`)
      if (existing.spec.voc >= spec.voc) return existing
    }
    this.rails.push(rail)
    this.byNet.set(net, rail)
    return rail
  }

  /** The rail a power pin draws from, or null when the pin is unpowered. */
  railOf(component: string, pin: string): Rail | null {
    if (!this.nets.connected(component, pin)) return null
    return this.byNet.get(this.nets.net(component, pin)) ?? null
  }

  /** Whether a part's ground pin reaches the board ground. */
  groundedToBoard(component: string, pin = 'GND') {
    return this.nets.connected(component, pin) && this.nets.net(component, pin) === this.boardGround
  }

  /** Add a load current for this step. */
  draw(rail: Rail | null, amps: number) {
    if (!rail || !(amps > 0)) return
    this.pending.set(rail, (this.pending.get(rail) ?? 0) + amps)
  }

  /** Close the step: compute every rail's voltage from its loads. */
  solve(dt: number): RailEvent[] {
    const events: RailEvent[] = []
    // Board's own consumption.
    if (this.mcuRail) this.draw(this.mcuRail, this.project.board.startsWith('arduino-mega') ? 0.08 : 0.05)
    // Regulators first, so their input current lands on the rail feeding them.
    const ordered = [...this.rails].sort((a, b) => depth(b) - depth(a))
    for (const rail of ordered) {
      const load = this.pending.get(rail) ?? 0
      rail.load_a = load
      rail.peak_a = Math.max(rail.peak_a, load)
      const spec = rail.spec
      let v = spec.voc - spec.r_int * load
      const wasLimited = rail.limited
      rail.limited = false
      if (spec.behaviour === 'regulator') {
        const inV = rail.input ? rail.input.voltage : spec.voc + (rail.dropout_v ?? 0)
        const headroom = inV - (rail.dropout_v ?? 0)
        if (headroom < spec.voc) {
          v = Math.max(0, headroom - spec.r_int * load)
          if (!wasLimited && rail.input) events.push({ kind: 'regulator_dropout', rail: rail.id, message: `${spec.label} fell out of regulation: its input sagged to ${inV.toFixed(2)} V.` })
          rail.limited = true
        }
        if (load > spec.limit_a) { v = Math.min(v, spec.voc * spec.limit_a / load); rail.limited = true }
        if (rail.input) this.draw(rail.input, v * load / Math.max(rail.efficiency ?? 0.85, 0.05) / Math.max(rail.input.voltage, 0.5))
      } else if (spec.behaviour === 'cc') {
        if (load > spec.limit_a) {
          v = Math.min(v, spec.voc * spec.limit_a / load)
          if (!wasLimited) events.push({ kind: 'supply_limit', rail: rail.id, message: `${spec.label} hit its current limit (${load.toFixed(2)} A asked for, ${spec.limit_a} A set) and dropped to ${v.toFixed(2)} V.` })
          rail.limited = true
        }
      } else if (spec.behaviour === 'fuse') {
        const hold = spec.limit_a * 0.5
        if (load > hold) rail.fuse_heat += dt * ((load / hold) ** 2 - 1)
        else rail.fuse_heat = Math.max(0, rail.fuse_heat - dt * 0.5)
        if (!rail.tripped && rail.fuse_heat > 8) {
          rail.tripped = true
          events.push({ kind: 'fuse_trip', rail: rail.id, message: `The USB polyfuse tripped after the 5 V rail carried ${load.toFixed(2)} A (it holds 0.5 A). Real boards go dark here until the load is removed.` })
        }
        if (rail.tripped) {
          v = 0
          if (rail.fuse_heat <= 0) { rail.tripped = false; events.push({ kind: 'fuse_reset', rail: rail.id, message: 'The USB polyfuse cooled down and reconnected.' }) }
        }
      } else if (spec.behaviour === 'battery' && load > spec.limit_a && !wasLimited) {
        events.push({ kind: 'overcurrent', rail: rail.id, message: `${spec.label} is asked for ${load.toFixed(2)} A, above the ${spec.limit_a} A it can deliver. It overheats and sags to ${Math.max(0, v).toFixed(2)} V.` })
        rail.limited = true
      }
      rail.voltage = Math.max(0, v)
      rail.min_v = Math.min(rail.min_v, rail.voltage)
    }
    this.pending.clear()
    return events
  }

  /** The MCU's own supply voltage, after its regulator if it has one. */
  mcuVoltage() {
    const rail = this.mcuRail
    if (!rail) return 5
    const pico = this.project.board.startsWith('pi-pico') || this.project.board.startsWith('esp32')
    return pico ? Math.min(3.3, Math.max(0, rail.voltage - 0.3)) : rail.voltage
  }

  summary() {
    return this.rails.map(rail => ({
      rail: rail.id, label: rail.label, nominal_v: rail.spec.voc,
      voltage_v: round2(rail.voltage), min_v: Number.isFinite(rail.min_v) ? round2(rail.min_v) : round2(rail.voltage),
      load_a: round2(rail.load_a), peak_a: round2(rail.peak_a), limit_a: rail.spec.limit_a, tripped: rail.tripped,
    }))
  }

  reset() {
    for (const rail of this.rails) {
      rail.voltage = rail.spec.voc; rail.load_a = 0; rail.peak_a = 0; rail.min_v = Infinity
      rail.fuse_heat = 0; rail.tripped = false; rail.limited = false
    }
  }
}

function depth(rail: Rail): number {
  let d = 0
  for (let r = rail.input; r; r = r.input) d++
  return d
}

function round2(v: number) { return Math.round(v * 100) / 100 }

export type { Rail }
