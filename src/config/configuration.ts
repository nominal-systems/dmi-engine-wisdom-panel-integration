import { Configuration } from './configuration.interface'
import * as process from 'node:process'

const DEFAULT_STUCK_KIT_HOURS = 36
const DEFAULT_STUCK_KIT_ACK_HOURS = 21 * 24
const DEFAULT_TOKEN_INVALIDATION_COOLDOWN_MS = 5 * 60 * 1000
const DEFAULT_LOGIN_FAILURE_BACKOFF_MS = 30 * 1000

// An empty or mistyped value must not become 0 or NaN: either would flag every pending kit as stuck.
function positiveNumberOrDefault(value: string | undefined, defaultValue: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue
}

export default (): Configuration => ({
  debug: {
    http: process.env.DEBUG_HTTP === 'true',
    api: process.env.DEBUG_API === 'true',
    wisdomApiResults: process.env.DEBUG_WISDOM_API_RESULTS === 'true',
  },
  processors: {
    orders: {
      dryRun: process.env.ORDERS_PROCESSOR_DRY_RUN === 'true',
    },
    results: {
      dryRun: process.env.RESULTS_PROCESSOR_DRY_RUN === 'true',
      stuckKitHours: positiveNumberOrDefault(
        process.env.WISDOM_PANEL_STUCK_KIT_HOURS,
        DEFAULT_STUCK_KIT_HOURS,
      ),
      // Only an explicit 0 turns it off; any other invalid value keeps the 3-week default.
      stuckKitAckHours:
        process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS?.trim() === '0'
          ? 0
          : positiveNumberOrDefault(
              process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS,
              DEFAULT_STUCK_KIT_ACK_HOURS,
            ),
    },
  },
  wisdomApi: {
    tokenInvalidationCooldownMs: positiveNumberOrDefault(
      process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS,
      DEFAULT_TOKEN_INVALIDATION_COOLDOWN_MS,
    ),
    loginFailureBackoffMs: positiveNumberOrDefault(
      process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS,
      DEFAULT_LOGIN_FAILURE_BACKOFF_MS,
    ),
  },
})
