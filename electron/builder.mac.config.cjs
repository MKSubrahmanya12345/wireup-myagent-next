'use strict'
/**
 * electron-builder config for macOS DMG release.
 * Produces a drag-to-Applications DMG (simple installer, no zip required).
 */

const base = require('./builder.config.cjs')

module.exports = {
  ...base,
  mac: {
    ...base.mac,
    target: [
      { target: 'dmg', arch: ['x64', 'arm64'] },
    ],
    // Unsigned local/CI builds still produce a usable DMG; signing/notarization
    // is enabled when Apple credentials are provided in the environment.
    identity: process.env.CSC_LINK ? undefined : null,
  },
  dmg: {
    ...base.dmg,
    sign: false,
  },
}
