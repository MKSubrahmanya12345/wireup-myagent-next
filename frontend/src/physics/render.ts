/**
 * Three.js view of a MuJoCo world, kept in step with the co-simulation.
 *
 * Every geom is drawn from the compiled model (primitives and meshes), posed
 * from MjData each frame. Engineering overlays show what a builder needs to
 * see: centres of mass and their floor projection, equivalent inertia boxes,
 * contact points with their normal forces, actuated joint axes and live labels.
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js'
import type { CoSimulation } from './cosim'

export type Overlays = { com: boolean; inertia: boolean; contacts: boolean; sites: boolean; labels: boolean; joints: boolean; wireframe: boolean }
export const DEFAULT_OVERLAYS: Overlays = { com: true, inertia: false, contacts: true, sites: true, labels: true, joints: true, wireframe: false }

const GEOM = { PLANE: 0, HFIELD: 1, SPHERE: 2, CAPSULE: 3, ELLIPSOID: 4, CYLINDER: 5, BOX: 6, MESH: 7 } as const
const MAX_CONTACT_MARKERS = 64

export type CameraPreset = 'iso' | 'front' | 'side' | 'top'

export class WorldRenderer {
  private renderer: THREE.WebGLRenderer
  private labelRenderer: CSS2DRenderer
  private scene = new THREE.Scene()
  private camera: THREE.PerspectiveCamera
  private controls: OrbitControls
  private geoms: (THREE.Object3D | null)[] = []
  private geomBody: number[] = []
  private sites: THREE.Mesh[] = []
  private comMarkers: { body: number; sphere: THREE.Mesh; line: THREE.Line; shadow: THREE.Mesh }[] = []
  private inertiaBoxes: { body: number; box: THREE.LineSegments }[] = []
  private contactMarkers: THREE.ArrowHelper[] = []
  private jointArrows: { joint: number; arrow: THREE.ArrowHelper; label: CSS2DObject; component: string }[] = []
  private overlays: Overlays = { ...DEFAULT_OVERLAYS }
  private forceBuffer: { GetView?: () => Float64Array; getView?: () => Float64Array; delete: () => void } | null = null
  private resizeObserver: ResizeObserver
  private matrix = new THREE.Matrix4()
  private highlight: number | null = null
  private bounds = new THREE.Sphere(new THREE.Vector3(0, 0, 0.1), 0.5)
  disposed = false

  constructor(private container: HTMLElement, private sim: CoSimulation) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    container.appendChild(this.renderer.domElement)
    this.labelRenderer = new CSS2DRenderer()
    this.labelRenderer.domElement.className = 'phys-labels'
    container.appendChild(this.labelRenderer.domElement)

    // MuJoCo is z-up.
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.005, 200)
    this.camera.up.set(0, 0, 1)
    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.12
    this.controls.screenSpacePanning = true

    this.scene.background = new THREE.Color(isDark() ? 0x0f1011 : 0xf3f3f1)
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 1.1))
    const sun = new THREE.DirectionalLight(0xffffff, 1.6)
    sun.position.set(1.5, -1.2, 3)
    sun.castShadow = true
    sun.shadow.mapSize.set(2048, 2048)
    sun.shadow.camera.near = 0.1
    sun.shadow.camera.far = 10
    sun.shadow.bias = -0.0005
    this.scene.add(sun)
    this.scene.add(sun.target)

    try {
      const mj = sim.mujoco as unknown as { DoubleBuffer: new (values: number[]) => NonNullable<WorldRenderer['forceBuffer']> }
      this.forceBuffer = new mj.DoubleBuffer([0, 0, 0, 0, 0, 0])
    } catch { this.forceBuffer = null }

    this.build(sun)
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(container)
    this.resize()
    this.setCamera('iso')
  }

  private build(sun: THREE.DirectionalLight) {
    const { model } = this.sim.world
    const box = new THREE.Box3()
    const { data } = this.sim.world
    for (let g = 0; g < model.ngeom; g++) {
      const type = model.geom_type[g]
      const size = [model.geom_size[3 * g], model.geom_size[3 * g + 1], model.geom_size[3 * g + 2]]
      const mat = model.geom_matid[g]
      const rgba = mat >= 0 ? [model.mat_rgba[4 * mat], model.mat_rgba[4 * mat + 1], model.mat_rgba[4 * mat + 2], model.mat_rgba[4 * mat + 3]] : [model.geom_rgba[4 * g], model.geom_rgba[4 * g + 1], model.geom_rgba[4 * g + 2], model.geom_rgba[4 * g + 3]]
      const group = model.geom_group[g]
      this.geomBody.push(model.geom_bodyid[g])
      if (rgba[3] === 0 || group >= 3) { this.geoms.push(null); continue }
      let object: THREE.Object3D | null = null
      if (type === GEOM.PLANE) {
        const w = size[0] > 0 ? size[0] * 2 : 20, h = size[1] > 0 ? size[1] * 2 : 20
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ map: checker(rgba, w), roughness: 0.95, metalness: 0 }))
        floor.receiveShadow = true
        const grid = new THREE.GridHelper(Math.min(w, h), Math.round(Math.min(w, h) / 0.05), isDark() ? 0x2c2d31 : 0xd3d5d6, isDark() ? 0x1d1e21 : 0xe3e4e5)
        grid.rotation.x = Math.PI / 2
        grid.position.z = 0.0005
        ;(grid.material as THREE.Material).transparent = true
        ;(grid.material as THREE.Material).opacity = 0.55
        const group3 = new THREE.Group()
        group3.add(floor, grid)
        object = group3
      } else {
        const geometry = this.geometry(type, size, model.geom_dataid[g])
        if (!geometry) { this.geoms.push(null); continue }
        const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(rgba[0], rgba[1], rgba[2]), roughness: 0.55, metalness: 0.08, transparent: rgba[3] < 1, opacity: rgba[3] })
        const mesh = new THREE.Mesh(geometry, material)
        mesh.castShadow = true
        mesh.receiveShadow = true
        mesh.userData.body = model.geom_bodyid[g]
        object = mesh
        const p = new THREE.Vector3(data.geom_xpos[3 * g], data.geom_xpos[3 * g + 1], data.geom_xpos[3 * g + 2])
        box.expandByPoint(p.clone().addScalar(Math.max(...size)))
        box.expandByPoint(p.clone().addScalar(-Math.max(...size)))
      }
      object.matrixAutoUpdate = false
      this.scene.add(object)
      this.geoms.push(object)
    }
    if (!box.isEmpty()) box.getBoundingSphere(this.bounds)
    this.bounds.radius = Math.max(this.bounds.radius, 0.08)
    const s = this.bounds.radius * 3
    sun.shadow.camera.left = -s; sun.shadow.camera.right = s; sun.shadow.camera.top = s; sun.shadow.camera.bottom = -s
    sun.position.set(this.bounds.center.x + s, this.bounds.center.y - s, this.bounds.center.z + 2 * s)
    sun.target.position.copy(this.bounds.center)

    for (let i = 0; i < model.nsite; i++) {
      const type = model.site_type[i]
      const size = [model.site_size[3 * i], model.site_size[3 * i + 1], model.site_size[3 * i + 2]]
      const geometry = this.geometry(type === GEOM.PLANE ? GEOM.SPHERE : type, size.map(v => Math.max(v, 0.002)), -1)
      const rgba = [model.site_rgba[4 * i], model.site_rgba[4 * i + 1], model.site_rgba[4 * i + 2], model.site_rgba[4 * i + 3]]
      const mesh = new THREE.Mesh(geometry ?? new THREE.SphereGeometry(0.004), new THREE.MeshBasicMaterial({ color: new THREE.Color(rgba[0], rgba[1], rgba[2]), transparent: true, opacity: Math.min(0.35, rgba[3]), depthWrite: false, wireframe: type === GEOM.BOX }))
      mesh.matrixAutoUpdate = false
      this.scene.add(mesh)
      this.sites.push(mesh)
    }

    // COM markers for each body that can move, plus a floor projection (support check).
    const comMaterial = new THREE.MeshBasicMaterial({ color: 0xf2c94c, depthTest: false })
    for (let b = 1; b < model.nbody; b++) {
      if (model.body_mass[b] <= 0) continue
      const radius = Math.max(0.003, Math.cbrt(model.body_mass[b]) * 0.0075)
      const sphere = new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 12), comMaterial)
      sphere.renderOrder = 10
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineDashedMaterial({ color: 0xffcc00, dashSize: 0.01, gapSize: 0.006, transparent: true, opacity: 0.7 }))
      const shadow = new THREE.Mesh(new THREE.RingGeometry(radius * 0.8, radius * 1.4, 24), new THREE.MeshBasicMaterial({ color: 0xffcc00, transparent: true, opacity: 0.7, side: THREE.DoubleSide }))
      this.scene.add(sphere, line, shadow)
      this.comMarkers.push({ body: b, sphere, line, shadow })
      const box = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: 0x5ac8fa }))
      box.matrixAutoUpdate = false
      this.scene.add(box)
      this.inertiaBoxes.push({ body: b, box })
    }
    for (let i = 0; i < MAX_CONTACT_MARKERS; i++) {
      const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 0.05, 0xff453a, 0.012, 0.008)
      arrow.visible = false
      this.scene.add(arrow)
      this.contactMarkers.push(arrow)
    }
    for (const link of this.sim.world.links) {
      if (link.jointId < 0) continue
      const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), Math.max(0.04, this.bounds.radius * 0.25), link.kind === 'pot' ? 0xbf5af2 : 0x30d158, 0.014, 0.008)
      this.scene.add(arrow)
      const element = document.createElement('div')
      element.className = 'phys-label'
      const label = new CSS2DObject(element)
      this.scene.add(label)
      this.jointArrows.push({ joint: link.jointId, arrow, label, component: link.component })
    }
  }

  private geometry(type: number, size: number[], meshId: number): THREE.BufferGeometry | null {
    if (type === GEOM.SPHERE) return new THREE.SphereGeometry(size[0], 32, 20)
    if (type === GEOM.ELLIPSOID) return new THREE.SphereGeometry(1, 32, 20).scale(size[0], size[1], size[2])
    if (type === GEOM.BOX) return new THREE.BoxGeometry(size[0] * 2, size[1] * 2, size[2] * 2)
    if (type === GEOM.CYLINDER) return new THREE.CylinderGeometry(size[0], size[0], size[1] * 2, 32).rotateX(Math.PI / 2)
    if (type === GEOM.CAPSULE) return new THREE.CapsuleGeometry(size[0], size[1] * 2, 8, 24).rotateX(Math.PI / 2)
    if (type === GEOM.MESH && meshId >= 0) {
      const { model } = this.sim.world
      const vAdr = model.mesh_vertadr[meshId], vNum = model.mesh_vertnum[meshId]
      const fAdr = model.mesh_faceadr[meshId], fNum = model.mesh_facenum[meshId]
      const positions = new Float32Array(model.mesh_vert.subarray(3 * vAdr, 3 * (vAdr + vNum)))
      const index = Array.from(model.mesh_face.subarray(3 * fAdr, 3 * (fAdr + fNum)) as ArrayLike<number>)
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
      geometry.setIndex(index)
      geometry.computeVertexNormals()
      return geometry
    }
    return null
  }

  setOverlays(overlays: Overlays) {
    this.overlays = overlays
    for (const object of this.geoms) if (object instanceof THREE.Mesh) (object.material as THREE.MeshStandardMaterial).wireframe = overlays.wireframe
  }

  setHighlight(body: number | null) { this.highlight = body }

  setCamera(preset: CameraPreset) {
    const c = this.bounds.center, r = this.bounds.radius * 2.6
    const dir = preset === 'front' ? new THREE.Vector3(0, -1, 0.15) : preset === 'side' ? new THREE.Vector3(1, 0, 0.15) : preset === 'top' ? new THREE.Vector3(0.001, -0.001, 1) : new THREE.Vector3(1, -1.2, 0.8)
    this.camera.position.copy(c).add(dir.normalize().multiplyScalar(r))
    this.controls.target.copy(c)
    this.controls.update()
  }

  /** Body under the pointer (for the push tool and inspection), or null. */
  pick(clientX: number, clientY: number): { body: number; point: THREE.Vector3; direction: THREE.Vector3 } | null {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    const meshes = this.geoms.filter((o): o is THREE.Mesh => o instanceof THREE.Mesh && (o.userData.body ?? 0) > 0)
    const hit = ray.intersectObjects(meshes, false)[0]
    if (!hit) return null
    return { body: hit.object.userData.body as number, point: hit.point, direction: ray.ray.direction.clone() }
  }

  frame() {
    if (this.disposed) return
    const { model, data } = this.sim.world
    for (let g = 0; g < this.geoms.length; g++) {
      const object = this.geoms[g]
      if (!object) continue
      poseFrom(this.matrix, data.geom_xpos, data.geom_xmat, g)
      object.matrix.copy(this.matrix)
      object.matrixWorldNeedsUpdate = true
      if (object instanceof THREE.Mesh) {
        const material = object.material as THREE.MeshStandardMaterial
        material.emissive.setHex(this.highlight !== null && this.geomBody[g] === this.highlight ? 0x204a2c : 0x000000)
      }
    }
    for (let i = 0; i < this.sites.length; i++) {
      const site = this.sites[i]
      site.visible = this.overlays.sites
      if (!site.visible) continue
      poseFrom(this.matrix, data.site_xpos, data.site_xmat, i)
      site.matrix.copy(this.matrix)
      site.matrixWorldNeedsUpdate = true
    }
    for (const marker of this.comMarkers) {
      const visible = this.overlays.com
      marker.sphere.visible = marker.line.visible = marker.shadow.visible = visible
      if (!visible) continue
      const b = marker.body
      const p = new THREE.Vector3(data.xipos[3 * b], data.xipos[3 * b + 1], data.xipos[3 * b + 2])
      marker.sphere.position.copy(p)
      const floor = new THREE.Vector3(p.x, p.y, 0.0008)
      ;(marker.line.geometry as THREE.BufferGeometry).setFromPoints([p, floor])
      marker.line.computeLineDistances()
      marker.shadow.position.copy(floor)
    }
    for (const { body, box } of this.inertiaBoxes) {
      box.visible = this.overlays.inertia
      if (!box.visible) continue
      const m = model.body_mass[body]
      const [ix, iy, iz] = [model.body_inertia[3 * body], model.body_inertia[3 * body + 1], model.body_inertia[3 * body + 2]]
      const dims = [Math.sqrt(Math.max(1e-8, 6 * (iy + iz - ix) / m)), Math.sqrt(Math.max(1e-8, 6 * (ix + iz - iy) / m)), Math.sqrt(Math.max(1e-8, 6 * (ix + iy - iz) / m))]
      poseFrom(this.matrix, data.xipos, data.ximat, body)
      box.matrix.copy(this.matrix).multiply(new THREE.Matrix4().makeScale(dims[0], dims[1], dims[2]))
      box.matrixWorldNeedsUpdate = true
    }
    this.drawContacts()
    for (const j of this.jointArrows) {
      const anchor = new THREE.Vector3(data.xanchor[3 * j.joint], data.xanchor[3 * j.joint + 1], data.xanchor[3 * j.joint + 2])
      const axis = new THREE.Vector3(data.xaxis[3 * j.joint], data.xaxis[3 * j.joint + 1], data.xaxis[3 * j.joint + 2])
      j.arrow.visible = this.overlays.joints
      j.arrow.position.copy(anchor)
      if (axis.lengthSq() > 0) j.arrow.setDirection(axis.normalize())
      j.label.visible = this.overlays.labels
      j.label.position.copy(anchor)
      if (j.label.visible) j.label.element.textContent = this.labelText(j.component)
    }
    this.controls.update()
    this.renderer.render(this.scene, this.camera)
    this.labelRenderer.render(this.scene, this.camera)
  }

  private labelText(component: string) {
    const live = this.sim.liveActuators().find(a => a.component === component) as Record<string, unknown> | undefined
    if (!live) {
      const sensor = this.sim.liveSensors().find(s => s.component === component)
      const value = sensor?.values.value
      return typeof value === 'number' ? `${component} · ${value}` : component
    }
    const amps = typeof live.current_a === 'number' ? `${Math.abs(live.current_a).toFixed(2)} A` : ''
    if (live.kind === 'servo') {
      const angle = deg(live.angle_deg), target = live.target_deg === null ? '—' : deg(live.target_deg)
      return `${component} ${angle}${live.unit} → ${target}${live.unit} · ${amps}${live.stalled ? ' · STALL' : ''}`
    }
    if (live.kind === 'dc_motor') return `${component} ${Number(live.speed_rpm).toFixed(0)} rpm · ${Number(live.voltage_v).toFixed(1)} V · ${amps}${live.shutdown ? ' · SHUTDOWN' : ''}`
    return `${component} ${deg(live.angle_deg)}° · ${live.steps} steps${Number(live.skipped) ? ` · ${live.skipped} skipped` : ''}`
  }

  private drawContacts() {
    const { model, data } = this.sim.world
    const show = this.overlays.contacts
    let used = 0
    if (show && data.ncon > 0) {
      const contacts = data.contact
      try {
        for (let i = 0; i < data.ncon && used < MAX_CONTACT_MARKERS; i++) {
          const c = contacts.get(i)
          if (!c) continue
          let normal = 0
          if (this.forceBuffer) {
            this.sim.mujoco.mj_contactForce(model, data, i, this.forceBuffer)
            const view = (this.forceBuffer.GetView ?? this.forceBuffer.getView)!.call(this.forceBuffer)
            normal = view[0]
          }
          const arrow = this.contactMarkers[used++]
          const n = new THREE.Vector3(c.frame[0], c.frame[1], c.frame[2])
          arrow.position.set(c.pos[0], c.pos[1], c.pos[2])
          arrow.setDirection(n.lengthSq() ? n.normalize() : new THREE.Vector3(0, 0, 1))
          // 1 N ≈ 3 cm, clamped so a resting robot stays readable.
          arrow.setLength(Math.min(0.15, 0.008 + Math.abs(normal) * 0.03), 0.01, 0.006)
          arrow.visible = true
        }
      } finally { contacts.delete() }
    }
    for (let i = used; i < this.contactMarkers.length; i++) this.contactMarkers[i].visible = false
  }

  /** PNG snapshot of the current view. */
  snapshot() { this.frame(); return this.renderer.domElement.toDataURL('image/png') }

  private resize() {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight)
    this.renderer.setSize(w, h)
    this.labelRenderer.setSize(w, h)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.resizeObserver.disconnect()
    this.controls.dispose()
    this.forceBuffer?.delete()
    this.scene.traverse(object => {
      const mesh = object as THREE.Mesh
      mesh.geometry?.dispose?.()
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined
      if (Array.isArray(material)) material.forEach(m => m.dispose())
      else material?.dispose?.()
    })
    this.renderer.dispose()
    this.renderer.domElement.remove()
    this.labelRenderer.domElement.remove()
  }
}

/** Row-major 3×3 MuJoCo rotation + position → Three.js matrix. */
function poseFrom(target: THREE.Matrix4, pos: ArrayLike<number>, mat: ArrayLike<number>, i: number) {
  const m = 9 * i, p = 3 * i
  target.set(
    mat[m], mat[m + 1], mat[m + 2], pos[p],
    mat[m + 3], mat[m + 4], mat[m + 5], pos[p + 1],
    mat[m + 6], mat[m + 7], mat[m + 8], pos[p + 2],
    0, 0, 0, 1,
  )
}

function checker(rgba: number[], size: number) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const ctx = canvas.getContext('2d')!
  const dark = isDark()
  const base = rgba[0] === 0.5 && rgba[1] === 0.5 && rgba[2] === 0.5
  const a = base ? (dark ? '#161719' : '#ebecea') : `rgb(${rgba[0] * 255},${rgba[1] * 255},${rgba[2] * 255})`
  const b = base ? (dark ? '#191a1c' : '#e5e6e4') : `rgb(${rgba[0] * 238},${rgba[1] * 238},${rgba[2] * 238})`
  ctx.fillStyle = a; ctx.fillRect(0, 0, 64, 64)
  ctx.fillStyle = b; ctx.fillRect(0, 0, 32, 32); ctx.fillRect(32, 32, 32, 32)
  const texture = new THREE.CanvasTexture(canvas)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  // One checker = 10 cm.
  texture.repeat.set(size / 0.2, size / 0.2)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.magFilter = THREE.LinearFilter
  texture.anisotropy = 8
  return texture
}

function isDark() {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme !== 'light'
}

/** Whole degrees, without a "-0". */
function deg(value: unknown) {
  const text = Number(value).toFixed(0)
  return text === '-0' ? '0' : text
}
