import configuration from './configuration'

describe('configuration', () => {
  describe('processors.results.stuckKitHours', () => {
    const original = process.env.WISDOM_PANEL_STUCK_KIT_HOURS

    afterEach(() => {
      if (original === undefined) {
        delete process.env.WISDOM_PANEL_STUCK_KIT_HOURS
      } else {
        process.env.WISDOM_PANEL_STUCK_KIT_HOURS = original
      }
    })

    it('should default to 36 hours when the variable is not set', () => {
      delete process.env.WISDOM_PANEL_STUCK_KIT_HOURS
      expect(configuration().processors.results.stuckKitHours).toBe(36)
    })

    it.each(['48', '1.5'])('should read %p as a number of hours', (value) => {
      process.env.WISDOM_PANEL_STUCK_KIT_HOURS = value
      expect(configuration().processors.results.stuckKitHours).toBe(Number(value))
    })

    it.each(['', ' ', '36h', 'abc', '0', '-12', 'Infinity'])(
      'should fall back to 36 hours for %p',
      (value) => {
        process.env.WISDOM_PANEL_STUCK_KIT_HOURS = value
        expect(configuration().processors.results.stuckKitHours).toBe(36)
      },
    )
  })

  describe('processors.results.stuckKitAckHours', () => {
    const original = process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS

    afterEach(() => {
      if (original === undefined) {
        delete process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS
      } else {
        process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS = original
      }
    })

    it('should default to 504 hours (3 weeks) when the variable is not set', () => {
      delete process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS
      expect(configuration().processors.results.stuckKitAckHours).toBe(504)
    })

    it.each(['0', ' 0 '])('should turn the feature off for %p', (value) => {
      process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS = value
      expect(configuration().processors.results.stuckKitAckHours).toBe(0)
    })

    it.each(['48', '1.5'])('should read %p as a number of hours', (value) => {
      process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS = value
      expect(configuration().processors.results.stuckKitAckHours).toBe(Number(value))
    })

    it.each(['', ' ', '336h', 'abc', '-12', 'Infinity'])(
      'should fall back to 504 hours for %p',
      (value) => {
        process.env.WISDOM_PANEL_STUCK_KIT_ACK_HOURS = value
        expect(configuration().processors.results.stuckKitAckHours).toBe(504)
      },
    )
  })

  describe('wisdomApi.tokenInvalidationCooldownMs', () => {
    const original = process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS

    afterEach(() => {
      if (original === undefined) {
        delete process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS
      } else {
        process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS = original
      }
    })

    it('should default to 5 minutes when the variable is not set', () => {
      delete process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS
      expect(configuration().wisdomApi.tokenInvalidationCooldownMs).toBe(5 * 60 * 1000)
    })

    it.each(['1000', '60000'])('should read %p as milliseconds', (value) => {
      process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS = value
      expect(configuration().wisdomApi.tokenInvalidationCooldownMs).toBe(Number(value))
    })

    it.each(['', '5m', '0', '-1000', 'Infinity'])(
      'should fall back to 5 minutes for %p',
      (value) => {
        process.env.WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS = value
        expect(configuration().wisdomApi.tokenInvalidationCooldownMs).toBe(5 * 60 * 1000)
      },
    )
  })

  describe('wisdomApi.loginFailureBackoffMs', () => {
    const original = process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS

    afterEach(() => {
      if (original === undefined) {
        delete process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS
      } else {
        process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS = original
      }
    })

    it('should default to 30 seconds when the variable is not set', () => {
      delete process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS
      expect(configuration().wisdomApi.loginFailureBackoffMs).toBe(30 * 1000)
    })

    it.each(['1000', '60000'])('should read %p as milliseconds', (value) => {
      process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS = value
      expect(configuration().wisdomApi.loginFailureBackoffMs).toBe(Number(value))
    })

    it.each(['', '30s', '0', '-1000', 'Infinity'])(
      'should fall back to 30 seconds for %p',
      (value) => {
        process.env.WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS = value
        expect(configuration().wisdomApi.loginFailureBackoffMs).toBe(30 * 1000)
      },
    )
  })
})
