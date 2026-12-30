/**
 * Local TinyASR speech-to-text provider for DeepSeek Harness voice input.
 *
 * Registers one `SpeechProvider` with the existing `speechToText` registry. The
 * official voice-input bundle owns the microphone UI, Remote API and selection
 * settings; this plugin only prepares verified TinyASR model files and runs a
 * private native worker process for each recording.
 *
 * @module @mr-grant/dsh-voice-input
 */
import { TinyASRWorker, normalizeConfig } from './lib/provider.js'

export const name = 'voice-input-tinyasr'
export const inject = ['speechToText', 'subprocess']

/**
 * Register the TinyASR provider and inspect cached resources without downloading.
 * @param ctx - Host context with speech and subprocess services.
 * @param rawConfig - profile patch configuration.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig ?? {})
  const worker = new TinyASRWorker(ctx, config)
  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info: worker.info,
      preparation: worker,
      transcribe: async (input, signal) => await worker.transcribe(input, signal),
    })
    void worker.inspect()
    return async () => {
      const removing = unregister()
      await worker.dispose()
      await removing
    }
  })
}
