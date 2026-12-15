/** Writes the part tables the simulator uses to the backend, so agents read the same numbers. */
import { writeFileSync } from 'node:fs'
import { BROWNOUT_V, specCatalog } from '../src/physics/specs'

// Run from frontend/ (npm run physics:specs).
const out = new URL('../backend/wireup/physics/part_specs.json', `file://${process.cwd()}/`)
const catalog = { ...specCatalog(), brownout_v: BROWNOUT_V, generated_from: 'frontend/src/physics/specs.ts' }
writeFileSync(out, JSON.stringify(catalog, null, 2) + '\n')
console.log(`wrote ${out.pathname}`)
