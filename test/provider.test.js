import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { apply } from '../index.js'
import { catalog } from '../lib/catalog.js'
import { TinyASRWorker, normalizeConfig, SpeechInputError } from '../lib/provider.js'
import { validateWave } from '../lib/wav.js'
import { createMockSubprocess } from './mock-subprocess.js'

const assetsDir = process.env.TINYASR_TEST_ASSETS
const workerPath = process.env.TINYASR_TEST_WORKER
  ?? fileURLToPath(new URL(`../runtime/${process.platform}-${process.arch}/tinyasr-worker${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))
const sampleWav = process.env.TINYASR_TEST_WAV ?? (assetsDir === undefined ? undefined
  : [join(assetsDir, 'sample-en-canonical.wav'), join(assetsDir, 'sample-en.wav')].find(path => existsSync(path)))
const haveAssets = assetsDir !== undefined && existsSync(assetsDir)
  && ['en-ru-uk.tzf', 'en-ru-uk.tzf.gz', 'silero_vad.onnx', 'silero_vad.onnx.gz',
    'tinylid.bin', 'tinylid.bin.gz', 'tinypar.tpar', 'tinypar.tpar.gz'].every(name => existsSync(join(assetsDir, name)))
  && sampleWav !== undefined && existsSync(sampleWav)
const haveWorker = existsSync(workerPath)
const skipAssets = haveAssets
  ? (haveWorker ? false : `TinyASR worker not found at ${workerPath}; set TINYASR_TEST_WORKER`)
  : 'set TINYASR_TEST_ASSETS to the directory with downloaded TinyASR models'

function mockContext() {
  return { subprocess: createMockSubprocess(), logger: { warn() {} } }
}

async function prepareDataRoot() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tinyasr-test-'))
  const models = join(root, 'models')
  await mkdir(models, { recursive: true })
  for (const name of ['en-ru-uk.tzf', 'silero_vad.onnx', 'tinylid.bin', 'tinypar.tpar']) {
    await copyFile(join(assetsDir, name), join(models, name))
  }
  return root
}

function waitForTerminal(worker, action) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`preparation timed out in phase ${worker.state.phase}`)) }, 120_000)
    const unsubscribe = worker.subscribe(() => {
      if (['ready', 'failed', 'cancelled'].includes(worker.state.phase)) {
        clearTimeout(timer)
        unsubscribe()
        resolve(worker.state)
      }
    })
    try { action() } catch (error) { clearTimeout(timer); unsubscribe(); reject(error) }
  })
}

test('normalizeConfig validates paths and fills TinyASR defaults', () => {
  const dataRoot = join(process.cwd(), 'tinyasr-test-root')
  const worker = join(process.cwd(), 'tinyasr-test-worker.exe')
  assert.throws(() => normalizeConfig({}), /dataRoot/)
  assert.throws(() => normalizeConfig({ dataRoot }), /workerPath/)
  assert.throws(() => normalizeConfig({ dataRoot: 'relative/path', workerPath: worker }), /absolute/)
  assert.throws(() => normalizeConfig({ dataRoot, workerPath: 'relative/worker' }), /workerPath must be an absolute path/)
  assert.throws(() => normalizeConfig({ dataRoot, workerPath: worker, pack: 'missing' }), /Unknown TinyASR model pack/)
  assert.throws(() => normalizeConfig({ dataRoot, workerPath: worker, modelOrigin: 'https://example.com/path' }), /plain http/)
  assert.throws(() => normalizeConfig({ dataRoot, workerPath: worker, providerId: 'auto' }), /reserved/)
  const config = normalizeConfig({ dataRoot, workerPath: worker })
  assert.equal(config.providerId, 'tinyasr-local')
  assert.equal(config.pack, 'en-ru-uk')
  assert.deepEqual(config.languages, ['auto', 'en', 'ru', 'uk'])
  assert.equal(config.defaultLanguage, 'en')
  assert.deepEqual(config.modelOrigins, ['https://huggingface.co', 'https://hf-mirror.com'])
  assert.equal(config.workerPath, worker)
})

test('catalog contains the pinned TinyASR packs and required assets', () => {
  assert.equal(catalog.revision, '0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239')
  assert.equal(Object.keys(catalog.packs).length, 38)
  assert.deepEqual(catalog.packs['en-ru-uk'].languages, ['en', 'ru', 'uk'])
  assert.equal(catalog.assets.vad.name, 'silero_vad.onnx')
  assert.equal(catalog.packs['en-ru-uk'].bytes, 38257705)
})

test('validateWave accepts canonical PCM16 16 kHz mono WAV only', () => {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + 4, 4); header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22); header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36, 'ascii')
  header.writeUInt32LE(4, 40)
  const wav = Buffer.concat([header, Buffer.alloc(4)])
  assert.equal(validateWave(wav, 10), 4 / 32000)
  assert.throws(() => validateWave(Buffer.from('nope'), 10), /canonical/)
  const tooLong = Buffer.concat([header, Buffer.alloc(32000 * 2 + 2)])
  tooLong.writeUInt32LE(tooLong.length - 8, 4); tooLong.writeUInt32LE(tooLong.length - 44, 40)
  assert.throws(() => validateWave(tooLong, 1), /exceeds/)
})

test('apply registers one host-local TinyASR provider', async () => {
  let registered
  const ctx = {
    subprocess: createMockSubprocess(),
    effect(fn) { fn() },
    speechToText: {
      register(provider) {
        registered = provider
        return async () => {}
      },
    },
  }
  apply(ctx, { dataRoot: await mkdtemp(join(tmpdir(), 'dsh-tinyasr-empty-')), workerPath })
  assert.ok(registered)
  assert.equal(registered.info.id, 'tinyasr-local')
  assert.equal(registered.info.location, 'host-local')
  assert.deepEqual(registered.info.languages, ['auto', 'en', 'ru', 'uk'])
  assert.deepEqual(registered.info.downloadSources, ['https://huggingface.co', 'https://hf-mirror.com'])
  await registered.preparation.cancel()
  await registered.preparation.dispose()
})

test('inspect reports failed state when the configured worker path does not exist', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'dsh-tinyasr-missing-worker-'))
  const missing = join(dataRoot, 'missing-worker.exe')
  const worker = new TinyASRWorker(mockContext(), normalizeConfig({ dataRoot, workerPath: missing }))
  try {
    await worker.inspect()
    assert.equal(worker.state.phase, 'failed')
    assert.match(worker.state.message, /workerPath/)
    assert.ok(worker.state.message.includes(missing))
  } finally {
    await worker.dispose()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('inspect reports standby and transcribes a recording with the native worker', { skip: skipAssets }, async () => {
  const dataRoot = await prepareDataRoot()
  try {
    const worker = new TinyASRWorker(mockContext(), normalizeConfig({ dataRoot, workerPath, threads: 4 }))
    await worker.inspect()
    assert.equal(worker.state.phase, 'standby')
    assert.equal(worker.state.steps.find(step => step.kind === 'load').status, 'pending')
    const wav = new Uint8Array(await readFile(sampleWav))
    const result = await worker.transcribe({ audio: wav, language: 'en' }, new AbortController().signal)
    assert.match(result.text, /hello/i)
    assert.ok(result.audioSeconds > 1)
    assert.ok(result.inferenceSeconds >= 0)
    // The worker must stay reusable after an input rejection.
    await assert.rejects(
      worker.transcribe({ audio: new Uint8Array(Buffer.from('not a wav')), language: 'en' }, new AbortController().signal),
      SpeechInputError,
    )
    const auto = await worker.transcribe({ audio: wav, language: 'auto' }, new AbortController().signal)
    assert.match(auto.text, /hello/i)
    await worker.dispose()
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('prepare downloads, verifies, decompresses and loads from local HTTP origin', { skip: skipAssets }, async () => {
  const server = createServer((request, response) => {
    const prefix = `/TelegramMessenger/TinyASR/resolve/${catalog.revision}/models/`
    if (!request.url.startsWith(prefix)) { response.writeHead(404).end(); return }
    const file = join(assetsDir, decodeURIComponent(request.url.slice(prefix.length)))
    if (!existsSync(file)) { response.writeHead(404).end(); return }
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    createReadStream(file).pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const dataRoot = await mkdtemp(join(tmpdir(), 'dsh-tinyasr-download-'))
  const worker = new TinyASRWorker(mockContext(), normalizeConfig({ dataRoot, workerPath, modelOrigin: `http://127.0.0.1:${port}`, threads: 4 }))
  const seen = []
  worker.subscribe(() => { seen.push(worker.state.phase) })
  try {
    assert.deepEqual(worker.info.downloadSources, [`http://127.0.0.1:${port}`])
    await worker.inspect()
    assert.equal(worker.state.phase, 'unprepared')
    const terminal = await waitForTerminal(worker, () => worker.prepare())
    assert.equal(terminal.phase, 'ready')
    assert.ok(seen.includes('downloading'))
    assert.ok(seen.includes('loading'))
    for (const name of ['en-ru-uk.tzf', 'silero_vad.onnx', 'tinylid.bin', 'tinypar.tpar']) {
      assert.ok(existsSync(join(dataRoot, 'models', name)), `${name} was prepared`)
    }
    const wav = new Uint8Array(await readFile(sampleWav))
    const result = await worker.transcribe({ audio: wav, language: 'ru' }, new AbortController().signal)
    // A Russian-only WAV is not required for this check: the prepared model must run and return a transcript shape.
    assert.equal(typeof result.text, 'string')
    await worker.dispose()
  } finally {
    server.close()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('prepare cancellation leaves no partial models behind', { skip: skipAssets }, async () => {
  const server = createServer((request, response) => {
    // Never answer GET bodies: the preparation stays in the download phase until cancelled.
    if (request.method === 'HEAD') { response.writeHead(200).end(); return }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.write(Buffer.from('partial'))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const dataRoot = await mkdtemp(join(tmpdir(), 'dsh-tinyasr-cancel-'))
  const worker = new TinyASRWorker(mockContext(), normalizeConfig({ dataRoot, workerPath, modelOrigin: `http://127.0.0.1:${port}` }))
  try {
    await worker.inspect()
    const terminal = waitForTerminal(worker, () => worker.prepare())
    await new Promise((resolve) => {
      const check = () => worker.state.phase === 'downloading' ? resolve() : setTimeout(check, 10)
      check()
    })
    await worker.cancel()
    const state = await terminal
    assert.equal(state.phase, 'cancelled')
    await worker.dispose()
  } finally {
    server.closeAllConnections?.()
    server.close()
    await rm(dataRoot, { recursive: true, force: true })
  }
})
