// The app's Content-Security-Policy allows no eval. Zod 4 otherwise probes
// for it with `Function('')` before its first object parse, and the browser
// reports the refused probe as a policy violation. Jitless parsing skips the
// probe and the compiled fast path. This module loads before anything that
// parses with Zod.
import { config } from 'zod'

config({ jitless: true })

export {}
