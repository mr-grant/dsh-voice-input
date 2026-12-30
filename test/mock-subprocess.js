/** Minimal `ctx.subprocess` test double that spawns real native workers. */
import { spawn } from 'node:child_process'

export function createMockSubprocess() {
  return {
    spawn(spec) {
      const [command, ...args] = spec.argv
      const stdinMode = spec.stdin === 'ignore' ? 'ignore' : 'pipe'
      const child = spawn(command, args, {
        cwd: spec.cwd,
        stdio: [stdinMode, 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...spec.env },
      })
      let stderrTail = ''
      let stderrLength = 0
      const stderrLimit = typeof spec.stderr === 'object' ? spec.stderr.maxBytes : 64 * 1024
      child.stderr.on('data', (chunk) => {
        stderrLength += chunk.length
        stderrTail += chunk.toString('utf8')
        if (stderrTail.length > stderrLimit) stderrTail = stderrTail.slice(-stderrLimit)
      })
      let closed = false
      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (exitCode, signal) => {
          closed = true
          resolve({ exitCode, signal })
        })
      })
      const terminate = () => {
        if (!closed) child.kill()
      }
      if (spec.signal !== undefined) {
        const abort = () => terminate()
        if (spec.signal.aborted) abort()
        else spec.signal.addEventListener('abort', abort, { once: true })
      }
      const waitForExit = async () => {
        await done.catch(() => {})
        return true
      }
      return {
        stdin: child.stdin ?? undefined,
        stdout: child.stdout ?? undefined,
        stderr: child.stderr ?? undefined,
        control: undefined,
        collected: {
          stderr: {
            readFrom: () => ({ text: stderrTail, nextOffset: stderrLength, lossy: false }),
          },
        },
        done,
        terminate,
        waitForExit,
      }
    },
  }
}
