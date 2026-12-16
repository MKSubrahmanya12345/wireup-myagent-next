#!/usr/bin/env node
// Flags common "AI-generated UI" tells in the files we own (see .claude/skills/wireup-ui/SKILL.md).
// Checks only the redesigned surfaces; vendored velxio/simulator code is out of scope.
// Usage: node scripts/ui-slop-check.mjs [files...]   (exit 1 on findings)
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const scope = ['src/components/app-pages.css', 'src/components/app-shell.tsx', 'src/components/prompt-home.tsx',
  'src/components/projects-page.tsx', 'src/components/examples-page.tsx', 'src/components/login-page.tsx',
  'src/components/ui/segmented.tsx', 'src/components/ui/tab-indicator.tsx', 'src/styles/tokens.css',
  'src/components/hardware/physics-view.css']

const rules = [
  [/linear-gradient\([^)]*(#[67][0-9a-f]{2}[ef][0-9a-f]{2}|purple|violet|indigo)/i, 'purple/indigo gradient'],
  [/background-clip:\s*text/i, 'gradient text'],
  [/font-family:[^;]*\bInter\b/i, 'Inter as UI font (use var(--font-ui))'],
  [/transition:\s*all\b/i, 'transition: all (name the properties)'],
  [/ease-in\b(?!-out)/i, 'ease-in on UI motion (use --ease-out)'],
  [/animation[^;]*\b([1-9]\d{3,}ms|[2-9](\.\d+)?s)\b(?![^;]*infinite)/i, 'one-shot animation over 1s'],
  [/[\u{1F300}-\u{1FAFF}\u{2728}\u{1F680}]/u, 'emoji used as an icon'],
  [/backdrop-filter:\s*blur\((4[0-9]|[5-9]\d)px/i, 'heavy glassmorphism blur'],
  [/\bbox-shadow:[^;]*0 0 \d{2,}px[^;]*(#[0-9a-f]{3,8}|rgba?\()/i, 'neon glow shadow'],
  [/\S \u00b7 \S|[\u25cf\u25cb] /, 'dot-separated words or glyph status dots (use a sentence or commas)'],
  [/Lorem ipsum|Unlock the power|Supercharge|Revolutionize|seamless(ly)?\b/i, 'filler marketing copy'],
]

const files = process.argv.slice(2).length ? process.argv.slice(2) : scope.map(file => join(root, file))
const expand = path => statSync(path).isDirectory() ? readdirSync(path).flatMap(name => expand(join(path, name))) : [path]
let count = 0
for (const file of files.flatMap(expand)) {
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    for (const [pattern, label] of rules) {
      if (pattern.test(line)) { count++; console.log(`${relative(root, file)}:${index + 1}  ${label}\n    ${line.trim().slice(0, 140)}`) }
    }
  })
}
console.log(count ? `\n${count} finding(s).` : 'ui-slop-check: clean.')
process.exit(count ? 1 : 0)
