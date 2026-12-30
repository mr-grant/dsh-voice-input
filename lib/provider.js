/** Managed TinyASR provider: verified model preparation, worker execution, and lifecycle. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { assetUrl, catalog, defaultModelOrigins, packInfo } from './catalog.js'
import { validateWave } from './wav.js'

const AUTO = 'auto'
const DEFAULT_CONFIG = {
  providerId: 'tinyasr-local',
  pack: 'en-ru-uk',
  beam: 4,
  threads: 2,
  useLid: true,
  usePara: true,
  maxAudioBytes: 4 * 1024 * 1024,
  prepareTimeoutMs: 3_600_000,
  inferenceTimeoutMs: 120_000,
  graceMs: 1000,
  maxPending: 4,
  maxLogBytes: 64 * 1024,
  maxResponseBytes: 128 * 1024,
  progressIntervalMs: 100,
  modelProbeTimeoutMs: 3000,
  modelOrigins: defaultModelOrigins,
}

/** A request rejected by local validation before starting native inference. */
export class SpeechInputError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'SpeechInputError'
  }
}

/** A preparation error whose public details omit raw causes, credentials and local paths. */
export class DownloadError extends Error {
  constructor(download, options) {
    super(`Unable to prepare ${download.resource} from ${download.source}: ${download.reason}${download.code ? ` (${download.code})` : ''}${download.status === undefined ? '' : ` (HTTP ${download.status})`}`, options)
    this.name = 'DownloadError'
    this.download = download
  }
}

function requireAbsolutePath(value, name) {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`TinyASR ${name} must be an absolute path`)
  }
  return value
}

function optionalAbsolutePath(value, name) {
  if (value === undefined || value === null) return undefined
  return requireAbsolutePath(value, name)
}

function positiveNumber(value, name, fallback, minimum = 1) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new Error(`TinyASR ${name} must be a number >= ${minimum}`)
  }
  return value
}

function positiveInteger(value, name, fallback, minimum = 1) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`TinyASR ${name} must be an integer >= ${minimum}`)
  }
  return value
}

function normalizeOrigin(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(`TinyASR model origin must be a plain http(s) origin: ${value}`)
  }
  return url.origin
}

function normalizeOrigins(raw) {
  if (raw.modelOrigin !== undefined) {
    const origin = normalizeOrigin(raw.modelOrigin)
    return [origin]
  }
  const values = raw.modelOrigins === undefined ? DEFAULT_CONFIG.modelOrigins : raw.modelOrigins
  if (!Array.isArray(values) || values.length === 0) throw new Error('TinyASR modelOrigins must be a non-empty array')
  return [...new Set(values.map(normalizeOrigin))]
}

/**
 * Validate and fill defaults for one provider deployment configuration.
 * @param raw - configuration supplied by the profile patch.
 * @returns normalized immutable configuration.
 */
export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('TinyASR configuration must be an object')
  const dataRoot = requireAbsolutePath(raw.dataRoot, 'dataRoot')
  const providerId = typeof raw.providerId === 'string' && raw.providerId.length > 0 ? raw.providerId : DEFAULT_CONFIG.providerId
  if (providerId === AUTO) throw new Error('TinyASR providerId `auto` is reserved')
  const pack = typeof raw.pack === 'string' && raw.pack.length > 0 ? raw.pack : DEFAULT_CONFIG.pack
  const info = packInfo(pack)
  if (info === undefined) throw new Error(`Unknown TinyASR model pack: ${pack}`)
  if (raw.languages !== undefined && (!Array.isArray(raw.languages) || raw.languages.some(code => typeof code !== 'string' || code.length === 0))) {
    throw new Error('TinyASR languages must be an array of non-empty language codes')
  }
  const languages = [...new Set([AUTO, ...(raw.languages ?? info.languages)])]
  const defaultLanguage = typeof raw.defaultLanguage === 'string' && raw.defaultLanguage.length > 0
    ? raw.defaultLanguage : info.languages[0]
  return {
    providerId,
    dataRoot,
    pack,
    packInfo: info,
    languages,
    defaultLanguage,
    beam: positiveInteger(raw.beam, 'beam', DEFAULT_CONFIG.beam),
    threads: positiveInteger(raw.threads, 'threads', DEFAULT_CONFIG.threads),
    useLid: raw.useLid === undefined ? DEFAULT_CONFIG.useLid : Boolean(raw.useLid),
    usePara: raw.usePara === undefined ? DEFAULT_CONFIG.usePara : Boolean(raw.usePara),
    maxAudioBytes: positiveInteger(raw.maxAudioBytes, 'maxAudioBytes', DEFAULT_CONFIG.maxAudioBytes, 46),
    prepareTimeoutMs: positiveNumber(raw.prepareTimeoutMs, 'prepareTimeoutMs', DEFAULT_CONFIG.prepareTimeoutMs),
    inferenceTimeoutMs: positiveNumber(raw.inferenceTimeoutMs, 'inferenceTimeoutMs', DEFAULT_CONFIG.inferenceTimeoutMs),
    graceMs: positiveNumber(raw.graceMs, 'graceMs', DEFAULT_CONFIG.graceMs),
    maxPending: positiveInteger(raw.maxPending, 'maxPending', DEFAULT_CONFIG.maxPending),
    maxLogBytes: positiveInteger(raw.maxLogBytes, 'maxLogBytes', DEFAULT_CONFIG.maxLogBytes),
    maxResponseBytes: positiveInteger(raw.maxResponseBytes, 'maxResponseBytes', DEFAULT_CONFIG.maxResponseBytes),
    progressIntervalMs: positiveNumber(raw.progressIntervalMs, 'progressIntervalMs', DEFAULT_CONFIG.progressIntervalMs),
    modelProbeTimeoutMs: positiveNumber(raw.modelProbeTimeoutMs, 'modelProbeTimeoutMs', DEFAULT_CONFIG.modelProbeTimeoutMs),
    modelOrigins: normalizeOrigins(raw),
    workerPath: requireAbsolutePath(raw.workerPath, 'workerPath'),
    modelDirectory: optionalAbsolutePath(raw.modelDirectory, 'modelDirectory'),
    vadModelPath: optionalAbsolutePath(raw.vadModelPath, 'vadModelPath'),
    lidModelPath: optionalAbsolutePath(raw.lidModelPath, 'lidModelPath'),
    paraModelPath: optionalAbsolutePath(raw.paraModelPath, 'paraModelPath'),
  }
}

/** Resolve managed and explicit model file locations for one configuration. */
export function resolveLayout(config) {
  const models = join(config.dataRoot, 'models')
  const entry = (asset, explicitPath) => ({
    asset,
    explicit: explicitPath !== undefined,
    finalPath: explicitPath ?? join(models, asset.name),
    dir: explicitPath === undefined ? models : dirname(explicitPath),
  })
  return {
    model: entry(config.packInfo, config.modelDirectory),
    vad: entry(catalog.assets.vad, config.vadModelPath),
    lid: config.useLid ? entry(catalog.assets.lid, config.lidModelPath) : undefined,
    para: config.usePara ? entry(catalog.assets.para, config.paraModelPath) : undefined,
  }
}

function layoutEntries(layout) {
  return [layout.model, layout.vad, layout.lid, layout.para].filter(entry => entry !== undefined)
}

function failureKind(error) {
  const codes = [
    ['dns', /^(ENOTFOUND|EAI_AGAIN)$/],
    ['timeout', /^(ETIMEDOUT|ERR_SOCKET_CONNECTION_TIMEOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/],
    ['certificate', /^(CERT_[A-Z_]+|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/],
    ['storage', /^(ENOSPC|EDQUOT|EACCES|EPERM|EROFS)$/],
    ['network', /^(ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET)$/],
  ]
  const pending = [error]
  const visited = new Set()
  let reason = 'unknown'
  while (pending.length > 0) {
    const current = pending.shift()
    if (!(current instanceof Error) || visited.has(current)) continue
    visited.add(current)
    if (current.name === 'TimeoutError' || current.name === 'AbortError' && !current.message?.includes('aborted')) return { reason: 'timeout' }
    if (typeof current.code === 'string') {
      for (const [kind, pattern] of codes) if (pattern.test(current.code)) return { reason: kind, code: current.code }
    }
    if (current instanceof TypeError && current.message === 'fetch failed') reason = 'network'
    pending.push(current.cause)
    if (current instanceof AggregateError) pending.push(...current.errors)
  }
  return { reason }
}

async function sha256File(path, signal) {
  signal.throwIfAborted()
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
  return digest.digest('hex')
}

async function statFile(path) {
  try {
    const info = await stat(path)
    return info.isFile() ? info : undefined
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Probe configured origins with HEAD and put the first responding source first.
 * @param urls - one URL per origin.
 * @param timeoutMs - probe deadline.
 * @param signal - preparation cancellation.
 * @returns URLs with the responding source first; configured order when every probe fails.
 */
async function orderModelSources(urls, timeoutMs, signal) {
  signal.throwIfAborted()
  if (urls.length <= 1) return urls
  const timeout = AbortSignal.timeout(timeoutMs)
  const probing = AbortSignal.any([signal, timeout])
  const probes = await Promise.all(urls.map(async (url) => {
    try {
      const response = await fetch(url, { method: 'HEAD', signal: probing })
      await response.body?.cancel()
      return response.ok ? url : undefined
    } catch {
      return undefined
    }
  }))
  signal.throwIfAborted()
  const preferred = probes.find(value => value !== undefined)
  return preferred === undefined ? urls : [preferred, ...urls.filter(url => url !== preferred)]
}

/** Download, verify compressed input, decompress, verify output, then publish atomically. */
async function downloadFromUrl(entry, url, config, signal, report) {
  const asset = entry.asset
  const source = new URL(url).origin
  const tmpRoot = join(config.dataRoot, 'tmp')
  const gzPart = join(tmpRoot, `${asset.file}.${randomUUID()}.part`)
  const outPart = `${entry.finalPath}.${randomUUID()}.part`
  try {
    await mkdir(tmpRoot, { recursive: true })
    await mkdir(dirname(entry.finalPath), { recursive: true })
    let response
    try {
      response = await fetch(url, { signal })
    } catch (error) {
      if (signal.aborted) throw error
      const classified = failureKind(error)
      throw new DownloadError({ resource: asset.name, source, ...classified }, { cause: error })
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new DownloadError({ resource: asset.name, source, reason: 'http', status: response.status })
    }
    const actualSource = new URL(response.url || url).origin
    const digest = createHash('sha256')
    let completedBytes = 0
    const reportProgress = () => {
      report?.({ resource: asset.name, source: actualSource, completedBytes, totalBytes: asset.gzipBytes })
    }
    reportProgress()
    const hashing = new Transform({
      transform(chunk, _encoding, callback) {
        completedBytes += chunk.length
        if (completedBytes > asset.gzipBytes) {
          callback(new DownloadError({ resource: asset.name, source: actualSource, reason: 'integrity' }))
          return
        }
        digest.update(chunk)
        reportProgress()
        callback(null, chunk)
      },
    })
    try {
      await pipeline(response.body, hashing, createWriteStream(gzPart, { flags: 'wx', mode: 0o600 }), { signal })
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof DownloadError) throw error
      const classified = failureKind(error)
      throw new DownloadError({ resource: asset.name, source: actualSource, ...classified }, { cause: error })
    }
    if (completedBytes !== asset.gzipBytes || digest.digest('hex') !== asset.gzipSha256) {
      throw new DownloadError({ resource: asset.name, source: actualSource, reason: 'integrity' })
    }
    const outputDigest = createHash('sha256')
    let outputBytes = 0
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        outputBytes += chunk.length
        outputDigest.update(chunk)
        callback(null, chunk)
      },
    })
    try {
      await pipeline(createReadStream(gzPart, { signal }), createGunzip(), meter,
        createWriteStream(outPart, { flags: 'wx', mode: 0o600 }), { signal })
    } catch (error) {
      if (signal.aborted) throw error
      throw new DownloadError({ resource: asset.name, source: actualSource, reason: 'integrity' }, { cause: error })
    }
    const decodedSha256 = outputDigest.digest('hex')
    if (asset.bytes !== undefined && asset.sha256 !== undefined
      && (outputBytes !== asset.bytes || decodedSha256 !== asset.sha256)) {
      throw new DownloadError({ resource: asset.name, source: actualSource, reason: 'integrity' })
    }
    await rm(entry.finalPath, { force: true })
    await rename(outPart, entry.finalPath)
    return { bytes: outputBytes, sha256: decodedSha256 }
  } finally {
    await rm(gzPart, { force: true }).catch(() => {})
    await rm(outPart, { force: true }).catch(() => {})
  }
}

/** Read a bounded stream into a UTF-8 string. */
function readLimited(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let length = 0
    stream.on('data', (chunk) => {
      length += chunk.length
      if (length > limit) {
        stream.destroy()
        reject(new Error('TinyASR worker output exceeded its byte limit'))
        return
      }
      chunks.push(chunk)
    })
    stream.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    stream.on('error', reject)
  })
}

function parseWorkerResult(stdout, stderr, outcome) {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1)
  if (last !== undefined) {
    try { return JSON.parse(last) } catch { /* fall through to diagnostic */ }
  }
  const detail = stderr.trim().slice(-2000)
  const exit = outcome.exitCode === null ? `signal ${outcome.signal ?? 'unknown'}` : `exit code ${outcome.exitCode}`
  throw new Error(`TinyASR worker produced no valid response (${exit})${detail ? `: ${detail}` : ''}`)
}

/** One TinyASR provider worker owner with serialized preparation and transcription. */
export class TinyASRWorker {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.layout = resolveLayout(config)
    this.languages = config.languages
    this.downloadSources = this.computeDownloadSources()
    const steps = this.initialStepKinds()
    this.state = { phase: 'unprepared', steps: steps.map(kind => ({ kind, status: 'pending' })) }
    this.listeners = new Set()
    this.tail = Promise.resolve()
    this.pendingTranscriptions = 0
    this.lifetime = new AbortController()
    this.preparing = undefined
    this.inspecting = false
    this.lastProgressAt = 0
    this.manifest = { files: {} }
    this.manifestLoaded = false
  }

  /** Provider facts registered with the speech service. */
  get info() {
    const pack = this.config.packInfo
    return {
      id: this.config.providerId,
      name: `TinyASR (${this.config.pack})`,
      location: 'host-local',
      languages: this.languages,
      downloadSources: this.downloadSources,
      setupEstimate: {
        recommendedDiskBytes: Math.max(250_000_000, pack.gzipBytes * 4),
        expectedMemoryBytes: 300_000_000,
        minimumMinutes: 1,
        maximumMinutes: 5,
      },
    }
  }

  initialStepKinds() {
    const kinds = ['check']
    if (this.config.modelDirectory === undefined) kinds.push('model')
    if (this.config.vadModelPath === undefined) kinds.push('vad')
    kinds.push('verify', 'load')
    return kinds
  }

  computeDownloadSources() {
    const entries = layoutEntries(this.layout).filter(entry => !entry.explicit)
    if (entries.length === 0) return []
    return [...this.config.modelOrigins]
  }

  /** Current Host-owned preparation state. */
  snapshot() {
    return this.state
  }

  /** Observe preparation state changes. */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(state) {
    if (this.preparing && ['ready', 'standby', 'unprepared', 'failed', 'cancelled'].includes(state.phase)) {
      this.preparing.completed = true
    }
    const previous = this.state
    const steps = state.steps ?? previous.steps.map((item) => {
      if (state.phase === 'ready') return { ...item, status: 'complete' }
      if (state.phase === 'standby') return { ...item, status: item.kind === 'load' ? 'pending' : 'complete' }
      if (state.phase === 'unprepared') return { ...item, status: item.kind === 'check' ? 'complete' : 'pending' }
      if (state.step === 'check' && item.kind !== 'check') return { kind: item.kind, status: 'pending' }
      if (state.step === item.kind) {
        return item.status === 'running' ? item : { kind: item.kind, status: 'running', startedAt: Date.now() }
      }
      if (item.status !== 'running') return item
      if (state.phase === 'failed' || state.phase === 'cancelled') return { ...item, status: state.phase }
      if (state.phase === 'cancelling') return item
      return state.step === undefined ? item : { ...item, status: 'complete' }
    })
    this.state = { ...state, steps }
    const now = performance.now()
    if (state.phase === 'downloading' && previous.phase === 'downloading'
      && state.resource === previous.resource && state.completedBytes !== state.totalBytes
      && now - this.lastProgressAt < this.config.progressIntervalMs) return
    this.lastProgressAt = now
    for (const listener of this.listeners) listener()
  }

  /** Resolve the explicitly configured native worker binary. */
  resolveWorkerPath() {
    return existsSync(this.config.workerPath) ? this.config.workerPath : undefined
  }

  async loadManifest() {
    if (this.manifestLoaded) return
    this.manifestLoaded = true
    try {
      const parsed = JSON.parse(await readFile(join(this.config.dataRoot, 'manifest.json'), 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
        this.manifest = { files: parsed.files }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      this.manifest = { files: {} }
    }
  }

  async saveManifest() {
    const path = join(this.config.dataRoot, 'manifest.json')
    const tmp = `${path}.${randomUUID()}.tmp`
    await mkdir(this.config.dataRoot, { recursive: true })
    await writeFile(tmp, `${JSON.stringify(this.manifest, null, 2)}\n`, { mode: 0o600 })
    await rm(path, { force: true })
    await rename(tmp, path)
  }

  async rememberDecoded(asset, digest) {
    await this.loadManifest()
    this.manifest.files[asset.name] = digest
    await this.saveManifest()
  }

  async verifyEntry(entry, signal, { explicitMustExist = false } = {}) {
    if (entry.explicit) {
      const info = await statFile(entry.finalPath)
      if (info === undefined) {
        if (explicitMustExist) throw new Error(`Explicit TinyASR file is not readable: ${entry.finalPath}`)
        return false
      }
      return true
    }
    const info = await statFile(entry.finalPath)
    if (info === undefined) return false
    await this.loadManifest()
    const expected = entry.asset.bytes !== undefined && entry.asset.sha256 !== undefined
      ? { bytes: entry.asset.bytes, sha256: entry.asset.sha256 }
      : this.manifest.files[entry.asset.name]
    if (expected === undefined || info.size !== expected.bytes) return false
    return await sha256File(entry.finalPath, signal) === expected.sha256
  }

  async verifyAll(signal, options) {
    for (const entry of layoutEntries(this.layout)) {
      if (!await this.verifyEntry(entry, signal, options)) return false
    }
    return true
  }

  enqueue(run, signal) {
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    combined.throwIfAborted()
    const job = this.tail.then(async () => {
      combined.throwIfAborted()
      return await run(combined)
    })
    this.tail = job.then(() => undefined, () => undefined)
    return job
  }

  /** Inspect cached resources on activation without downloading or loading models. */
  inspect() {
    if (this.preparing || this.inspecting || this.state.phase === 'ready') return Promise.resolve()
    this.inspecting = true
    const run = this.enqueue(async (signal) => {
      const workerPath = this.resolveWorkerPath()
      if (workerPath === undefined) {
        this.publish({ phase: 'failed', message: `TinyASR native worker is unavailable at workerPath: ${this.config.workerPath}` })
        return
      }
      this.publish({ phase: 'checking', step: 'check', startedAt: Date.now() })
      const ok = await this.verifyAll(signal)
      if (ok) {
        this.publish({ phase: 'standby', steps: this.state.steps.map(({ kind }) => ({ kind, status: kind === 'load' ? 'pending' : 'complete' })) })
      } else {
        this.publish({ phase: 'unprepared', steps: this.state.steps.map(({ kind }) => ({ kind, status: kind === 'check' ? 'complete' : 'pending' })) })
      }
    }, this.lifetime.signal)
    return run
      .catch((error) => {
        if (!this.lifetime.signal.aborted) this.publish({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => { this.inspecting = false })
  }

  /**
   * Start or join provider preparation.
   * @param options - optional task-local source choice.
   */
  prepare(options = {}) {
    const source = options.downloadSource
    if (source !== undefined && !this.downloadSources.includes(source)) throw new Error('Speech download source is unavailable')
    if (this.preparing && this.preparing.downloadSource !== source) throw new Error('Cancel preparation before changing its download source')
    if (this.preparing || this.state.phase === 'ready') return
    this.lifetime.signal.throwIfAborted()
    const abort = new AbortController()
    const task = { abort, settled: Promise.resolve(), completed: false, downloadSource: source }
    this.preparing = task
    const run = this.enqueue(async (signal) => {
      const timeout = AbortSignal.timeout(this.config.prepareTimeoutMs)
      await this.prepareTask(AbortSignal.any([signal, timeout]), source)
    }, abort.signal)
    task.settled = run
      .catch((error) => {
        if (this.lifetime.signal.aborted) return
        this.publish(abort.signal.aborted ? { phase: 'cancelled' }
          : { phase: 'failed', message: error instanceof Error ? error.message : String(error),
            ...(error instanceof DownloadError ? { download: error.download } : {}) })
      })
      .finally(() => { this.preparing = undefined })
  }

  /** Cancel unfinished preparation; completed readiness is retained. */
  async cancel() {
    const task = this.preparing
    if (!task) return
    if (!task.completed) {
      this.publish({ phase: 'cancelling', startedAt: Date.now() })
      task.abort.abort(new Error('Speech preparation cancelled'))
    }
    await task.settled
  }

  async sourcesFor(asset, downloadSource, signal) {
    const origins = downloadSource === undefined ? this.config.modelOrigins : [downloadSource]
    const urls = [...new Set(origins.map(origin => assetUrl(origin, asset.file)))]
    return await orderModelSources(urls, this.config.modelProbeTimeoutMs, signal)
  }

  async downloadEntry(entry, step, downloadSource, signal) {
    const asset = entry.asset
    const urls = await this.sourcesFor(asset, downloadSource, signal)
    let firstError
    for (const [index, url] of urls.entries()) {
      try {
        const digest = await downloadFromUrl(entry, url, this.config, signal, ({ resource, completedBytes, totalBytes }) => {
          this.publish({ phase: 'downloading', step, resource, completedBytes, totalBytes })
        })
        if (asset.bytes === undefined || asset.sha256 === undefined) await this.rememberDecoded(asset, digest)
        return
      } catch (error) {
        if (signal.aborted) throw error
        if (!(error instanceof DownloadError)) throw error
        firstError ??= error
        if (error.download.reason === 'storage' || error.download.reason === 'unknown' || index === urls.length - 1) {
          throw error.download.reason === 'unknown' && firstError !== error ? firstError : error
        }
      }
    }
    throw firstError
  }

  async prepareTask(signal, downloadSource) {
    const workerPath = this.resolveWorkerPath()
    if (workerPath === undefined) {
      throw new Error(`TinyASR native worker is unavailable at workerPath: ${this.config.workerPath}`)
    }
    const wake = this.state.phase === 'standby'
    const entries = [
      [this.layout.model, 'model'],
      [this.layout.lid, 'model'],
      [this.layout.para, 'model'],
      [this.layout.vad, 'vad'],
    ].filter(([entry]) => entry !== undefined)
    let downloaded = false
    for (const [entry, step] of entries) {
      if (entry.explicit) {
        if (await this.verifyEntry(entry, signal, { explicitMustExist: true }) === false) {
          throw new Error(`Explicit TinyASR file is not readable: ${entry.finalPath}`)
        }
        continue
      }
      if (await this.verifyEntry(entry, signal)) continue
      this.publish({ phase: 'checking', step, startedAt: Date.now() })
      await this.downloadEntry(entry, step, downloadSource, signal)
      downloaded = true
    }
    this.publish({ phase: 'checking', step: 'verify', startedAt: Date.now() })
    if (!await this.verifyAll(signal, { explicitMustExist: true })) {
      throw new Error('TinyASR model verification failed: missing or corrupted model files')
    }
    this.publish({ phase: wake && !downloaded ? 'waking' : 'loading', step: 'load', startedAt: Date.now() })
    const result = await this.runWorker(this.buildCheckArgs(), undefined, signal)
    if (result.value?.ok !== true) throw new Error(result.value?.error ?? 'TinyASR worker check failed')
    this.publish({ phase: 'ready' })
  }

  buildCheckArgs() {
    const args = ['--check', '--asr', this.layout.model.finalPath, '--vad', this.layout.vad.finalPath,
      '--threads', String(this.config.threads)]
    if (this.layout.para !== undefined) args.push('--para', this.layout.para.finalPath)
    if (this.layout.lid !== undefined) args.push('--lid', this.layout.lid.finalPath)
    return args
  }

  buildTranscribeArgs(language) {
    const args = ['--asr', this.layout.model.finalPath, '--vad', this.layout.vad.finalPath,
      '--language', language, '--beam', String(this.config.beam), '--threads', String(this.config.threads),
      '--max-audio-bytes', String(this.config.maxAudioBytes)]
    if (this.layout.para !== undefined) args.push('--para', this.layout.para.finalPath)
    if (this.layout.lid !== undefined) args.push('--lid', this.layout.lid.finalPath)
    if (this.config.defaultLanguage !== undefined) args.push('--default-language', this.config.defaultLanguage)
    return args
  }

  async runWorker(args, input, signal) {
    const workerPath = this.resolveWorkerPath()
    if (workerPath === undefined) throw new Error(`TinyASR native worker is unavailable at workerPath: ${this.config.workerPath}`)
    const cwd = dirname(this.layout.model.finalPath)
    let handle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [workerPath, ...args],
        cwd: existsSync(cwd) ? cwd : this.config.dataRoot,
        graceMs: this.config.graceMs,
        signal,
        stdio: { stdin: input === undefined ? 'ignore' : 'pipe', stdout: 'pipe', stderr: { maxBytes: this.config.maxLogBytes } },
      })
    } catch (error) {
      throw error
    }
    const stdoutPromise = readLimited(handle.stdout, this.config.maxResponseBytes)
    stdoutPromise.catch(() => {})
    if (input !== undefined) {
      handle.stdin?.on('error', () => {})
      handle.stdin?.end(input)
    }
    let outcome
    try {
      outcome = await handle.done
    } catch (error) {
      await handle.waitForExit().catch(() => {})
      throw error
    }
    let stdout
    try {
      stdout = await stdoutPromise
    } catch (error) {
      handle.terminate()
      await handle.waitForExit().catch(() => {})
      throw error
    }
    try { await handle.waitForExit() } catch { /* provider cannot prove quiescence; direct outcome is still reported */ }
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    return { value: parseWorkerResult(stdout, stderr, outcome), stderr, outcome }
  }

  /**
   * Queue and execute one recording through a fresh native worker process.
   * @param input - complete WAV bytes and language hint.
   * @param signal - caller cancellation.
   * @returns recognized transcript.
   */
  async transcribe(input, signal) {
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    combined.throwIfAborted()
    const phase = this.state.phase
    if (phase !== 'ready' && phase !== 'standby') {
      throw new SpeechInputError('Prepare the local TinyASR speech provider before recording')
    }
    if (!this.languages.includes(input.language)) {
      throw new SpeechInputError(`Unsupported TinyASR language: ${input.language}`)
    }
    if (input.audio.byteLength > this.config.maxAudioBytes) {
      throw new SpeechInputError('Speech audio exceeds the configured byte limit')
    }
    try {
      validateWave(input.audio, this.config.maxAudioBytes / 32000)
    } catch (error) {
      throw new SpeechInputError('Invalid speech WAV', { cause: error })
    }
    if (this.pendingTranscriptions >= this.config.maxPending) throw new Error('Speech transcription queue is full')
    this.pendingTranscriptions++
    try {
      return await this.enqueue(async (queuedSignal) => {
        const timeout = AbortSignal.timeout(this.config.inferenceTimeoutMs)
        const callSignal = AbortSignal.any([queuedSignal, timeout])
        let result
        try {
          result = await this.runWorker(this.buildTranscribeArgs(input.language), Buffer.from(input.audio), callSignal)
        } catch (error) {
          if (timeout.aborted && !queuedSignal.aborted) throw new Error('TinyASR inference timed out')
          if (queuedSignal.aborted) queuedSignal.throwIfAborted()
          throw error
        }
        if (timeout.aborted && !queuedSignal.aborted) throw new Error('TinyASR inference timed out')
        queuedSignal.throwIfAborted()
        const value = result.value
        if (value?.ok !== true) {
          const message = typeof value?.error === 'string' && value.error.length > 0 ? value.error : 'TinyASR worker failed'
          if (value?.code === 'invalid-input') throw new SpeechInputError(message)
          throw new Error(message)
        }
        return {
          text: typeof value.text === 'string' ? value.text : '',
          audioSeconds: typeof value.audioSeconds === 'number' ? value.audioSeconds : 0,
          inferenceSeconds: typeof value.inferenceSeconds === 'number' ? value.inferenceSeconds : 0,
        }
      }, combined)
    } finally {
      this.pendingTranscriptions--
    }
  }

  /** Stop the provider and join every accepted job. */
  async dispose() {
    this.listeners.clear()
    this.lifetime.abort(new Error('TinyASR provider disposed'))
    try { await this.tail } finally { /* resources are per-process */ }
    await this.preparing?.settled
  }
}
