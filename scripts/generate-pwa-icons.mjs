#!/usr/bin/env node

/**
 * Renders the home-screen PNG icons from the existing logo SVG.
 *
 * The browser manifest and the Apple touch icon need raster images, while the
 * app ships only SVG marks. Chromium does the rasterizing so the icon set stays
 * reproducible without adding an image-processing dependency.
 *
 * Usage: node scripts/generate-pwa-icons.mjs
 */

import { chromium } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(root, 'frontend/public/sencho-logo-light.svg')
const output = resolve(root, 'frontend/public/icons')

const BACKGROUND = '#0d0d0d'
const ICONS = [
  { file: 'pwa-192.png', size: 192, logoScale: 90 },
  { file: 'pwa-512.png', size: 512, logoScale: 90 },
  // Maskable icons must keep their artwork inside the safe zone, so the logo
  // is smaller and the background reaches every edge.
  { file: 'pwa-maskable-512.png', size: 512, logoScale: 72 },
  { file: 'apple-touch-icon.png', size: 180, logoScale: 90 },
]

const svg = readFileSync(source, 'utf8')
const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`

mkdirSync(output, { recursive: true })
const browser = await chromium.launch()
const page = await browser.newPage({ deviceScaleFactor: 1 })

for (const icon of ICONS) {
  await page.setViewportSize({ width: icon.size, height: icon.size })
  await page.setContent(
    `<!doctype html><html><body style="margin:0;width:${icon.size}px;height:${icon.size}px;` +
      `background:${BACKGROUND};display:flex;align-items:center;justify-content:center;overflow:hidden">` +
      `<img src="${dataUrl}" alt="" style="width:${icon.logoScale}%;height:${icon.logoScale}%;object-fit:contain;display:block">` +
      '</body></html>',
  )
  await page.screenshot({ path: resolve(output, icon.file) })
  console.log(`${icon.file}: ${icon.size}x${icon.size}, logo ${icon.logoScale}%`)
}

await browser.close()
