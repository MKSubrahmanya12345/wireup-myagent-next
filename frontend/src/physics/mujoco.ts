/**
 * Lazy loader for the official MuJoCo WebAssembly build (Google DeepMind,
 * Apache-2.0). The ~6 MB module loads only when a project opens its 3D world.
 */
import type { MainModule, MjData as MjDataT, MjModel as MjModelT } from '@mujoco/mujoco'

export type Mujoco = MainModule
export type MjModel = MjModelT
export type MjData = MjDataT

let loading: Promise<Mujoco> | null = null

export function loadMujoco(): Promise<Mujoco> {
  if (!loading) {
    loading = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@mujoco/mujoco'),
        import('@mujoco/mujoco/mujoco.wasm?url'),
      ])
      return factory({ locateFile: (path: string) => (path.endsWith('.wasm') ? wasmUrl : path) }) as Promise<Mujoco>
    })()
    loading.catch(() => { loading = null })
  }
  return loading
}

/** For tests and tools that already hold a module instance. */
export function provideMujoco(module: Mujoco) {
  loading = Promise.resolve(module)
}
