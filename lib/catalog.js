/** Pinned TinyASR model catalog and asset URL helpers. */
import { readFileSync } from 'node:fs'

/** Catalog generated from the pinned Hugging Face model revision. */
export const catalog = JSON.parse(readFileSync(new URL('../models.json', import.meta.url), 'utf8'))

/** Required non-pack assets, keyed by role. */
export const assetKeys = ['vad', 'lid', 'para']

/** Default Hugging Face-compatible origins used when deployment config omits origins. */
export const defaultModelOrigins = ['https://huggingface.co', 'https://hf-mirror.com']

/**
 * Build the revision-pinned file URL at one origin.
 * @param origin - HTTP(S) origin without path/credentials.
 * @param file - repository-relative model file (for example `models/en-ru-uk.tzf.gz`).
 * @returns absolute download URL.
 */
export function assetUrl(origin, file) {
  const pathname = `/${catalog.repository}/resolve/${catalog.revision}/${catalog.prefix}${file}`
  return new URL(pathname, origin).href
}

/**
 * Find the pack definition for a configured pack name.
 * @param name - pack name such as `en-ru-uk`.
 * @returns catalog pack entry or undefined.
 */
export function packInfo(name) {
  return Object.hasOwn(catalog.packs, name) ? catalog.packs[name] : undefined
}

/**
 * List every known pack name in catalog order.
 * @returns pack names.
 */
export function packNames() {
  return Object.keys(catalog.packs)
}
