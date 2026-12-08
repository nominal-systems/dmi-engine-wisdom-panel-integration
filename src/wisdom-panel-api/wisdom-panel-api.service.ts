import { Inject, Injectable, Logger } from '@nestjs/common'
import { BaseApiService } from '@nominal-systems/dmi-engine-common'
import {
  WisdomPanelApiConfig,
  WisdomPanelCreatePetPayload,
  WisdomPanelInclude,
  WisdomPanelKitFiler,
  WisdomPanelResultSetsFilter,
} from '../interfaces/wisdom-panel-api-payloads.interface'
import {
  OAuthTokenResponse,
  WisdomPanelKitItem,
  WisdomPanelKitsResponse,
  WisdomPanelPetResponse,
  WisdomPanelResultSetsResponse,
  WisdomPanelSimpleResultResponse,
} from '../interfaces/wisdom-panel-api-responses.interface'
import { WisdomPanelApiEndpoints } from '../interfaces/wisdom-panel-api-endpoints.interface'
import { CACHE_MANAGER } from '@nestjs/cache-manager'
import { Cache } from 'cache-manager'
import { WisdomApiException } from '../exceptions/wisdom-api.exception'
import { ResponseType } from 'axios'
import { WisdomPanelApiHttpService } from './wisdom-panel-api-http.service'
import { ConfigService } from '@nestjs/config'

const TOKEN_CACHE_MAX_TTL_MS = 6 * 60 * 60 * 1000

const tokenCacheKey = (config: WisdomPanelApiConfig): string => `access_token-${config.username}`

// A missing, zero or non-numeric expires_in would otherwise cache the token with no expiry
const tokenCacheTtlMs = (expiresIn: number): number => {
  const ttl = expiresIn * 0.25 * 1000
  return Number.isFinite(ttl) && ttl > 0
    ? Math.min(ttl, TOKEN_CACHE_MAX_TTL_MS)
    : TOKEN_CACHE_MAX_TTL_MS
}

@Injectable()
export class WisdomPanelApiService extends BaseApiService {
  private readonly logger: Logger = new Logger(WisdomPanelApiService.name)
  private readonly pendingLogins = new Map<string, Promise<string>>()
  private readonly lastInvalidations = new Map<string, number>()
  private readonly tokenInvalidationCooldownMs: number
  // A failing /oauth/token would otherwise be hit by every call until Wisdom recovers
  private readonly failedLogins = new Map<string, { error: unknown; failedAt: number }>()
  private readonly loginFailureBackoffMs: number

  constructor(
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private readonly httpService: WisdomPanelApiHttpService,
    private readonly configService: ConfigService,
  ) {
    super(httpService)
    this.tokenInvalidationCooldownMs = this.configService.getOrThrow<number>(
      'wisdomApi.tokenInvalidationCooldownMs',
    )
    this.loginFailureBackoffMs = this.configService.getOrThrow<number>(
      'wisdomApi.loginFailureBackoffMs',
    )
  }

  async authenticate(config: WisdomPanelApiConfig, useCache = true): Promise<string> {
    if (!useCache) {
      return this.login(config, false)
    }
    const key = tokenCacheKey(config)
    const token = await this.cacheManager.get<string>(key)
    if (token) {
      return token
    }
    const failure = this.failedLogins.get(key)
    const sinceFailureMs = failure ? Date.now() - failure.failedAt : Infinity
    if (failure && sinceFailureMs < this.loginFailureBackoffMs) {
      const leftMs = this.loginFailureBackoffMs - sinceFailureMs
      this.logger.debug(
        `Login for '${key}' failed ${sinceFailureMs}ms ago; reusing its error for ${leftMs}ms`,
      )
      throw failure.error
    }
    let pending = this.pendingLogins.get(key)
    if (!pending) {
      pending = this.login(config, true)
        .then((token) => {
          this.failedLogins.delete(key)
          return token
        })
        .catch((error) => {
          this.failedLogins.set(key, { error, failedAt: Date.now() })
          this.logger.warn(
            `Login for '${key}' failed: ${error.message}; no new login for ${this.loginFailureBackoffMs / 1000}s`,
          )
          throw error
        })
        .finally(() => this.pendingLogins.delete(key))
      this.pendingLogins.set(key, pending)
    }
    return pending
  }

  private async login(config: WisdomPanelApiConfig, saveInCache: boolean): Promise<string> {
    try {
      const payload = {
        username: config.username,
        password: config.password,
        grant_type: 'password',
        scope: 'organization',
      }
      const response = await this.post<OAuthTokenResponse>(
        `${config.baseUrl}${WisdomPanelApiEndpoints.AUTH}`,
        payload,
        {},
      )
      const token = response.access_token
      this.logger.debug(
        `Got new token: ${token.slice(-4)} (expires in ${response.expires_in} seconds)`,
      )
      if (saveInCache) {
        const key = tokenCacheKey(config)
        const ttl = tokenCacheTtlMs(response.expires_in)
        await this.cacheManager.set(key, token, ttl)
        this.logger.debug(
          `Saved new token '${key}' in cache: ${token.slice(-4)} (ttl: ${ttl / 1000}s)`,
        )
      }
      return token
    } catch (error) {
      throw new Error(`[HTTP ${error.status}] ${error.message}`)
    }
  }

  // Runs a request with the cached token and drops that token if Wisdom rejects it with 401
  private async withToken<T>(
    config: WisdomPanelApiConfig,
    request: (token: string) => Promise<T>,
  ): Promise<T> {
    const token = await this.authenticate(config)
    try {
      return await request(token)
    } catch (error) {
      if (error?.status === 401) {
        await this.invalidateToken(config, token)
      }
      throw error
    }
  }

  private async invalidateToken(
    config: WisdomPanelApiConfig,
    rejectedToken: string,
  ): Promise<void> {
    const key = tokenCacheKey(config)
    const cachedToken = await this.cacheManager.get<string>(key)
    if (cachedToken !== rejectedToken) {
      return
    }
    const now = Date.now()
    const lastInvalidation = this.lastInvalidations.get(key)
    if (
      lastInvalidation !== undefined &&
      now - lastInvalidation < this.tokenInvalidationCooldownMs
    ) {
      this.logger.debug(
        `Token ${rejectedToken.slice(-4)} for '${key}' was rejected with 401, but it was already replaced less than ${this.tokenInvalidationCooldownMs / 1000}s ago; keeping it`,
      )
      return
    }
    this.lastInvalidations.set(key, now)
    await this.cacheManager.del(key)
    this.logger.warn(
      `Token ${rejectedToken.slice(-4)} for '${key}' was rejected with 401; removed it from cache`,
    )
  }

  async getKits(
    filter: WisdomPanelKitFiler = {},
    include: WisdomPanelInclude = {},
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelKitsResponse> {
    try {
      return await this.withToken(config, (token) => {
        const query = {
          ...include,
        }
        for (const key of Object.keys(filter)) {
          query[`filter[${key}]`] = filter[key]
        }
        const reqConfig = {
          params: query,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.get<WisdomPanelKitsResponse>(
          `${config.baseUrl}${WisdomPanelApiEndpoints.GET_KITS}`,
          reqConfig,
        )
      })
    } catch (error) {
      throw new WisdomApiException('Failed to get kits', error.status, error)
    }
  }

  async getResultSets(
    filter: WisdomPanelResultSetsFilter = {},
    include: WisdomPanelInclude = {},
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelResultSetsResponse> {
    try {
      return await this.withToken(config, (token) => {
        const query = {
          ...include,
        }
        for (const key of Object.keys(filter)) {
          query[`filter[${key}]`] = filter[key]
        }
        const reqConfig = {
          params: query,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.get<WisdomPanelResultSetsResponse>(
          `${config.baseUrl}${WisdomPanelApiEndpoints.GET_RESULT_SETS}`,
          reqConfig,
        )
      })
    } catch (error) {
      throw new Error(`[HTTP ${error.status}] ${error.message}`)
    }
  }

  async getSimplifiedResultSets(
    kitId: string,
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelSimpleResultResponse> {
    try {
      return await this.withToken(config, (token) => {
        const reqConfig = {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.get<WisdomPanelSimpleResultResponse>(
          `${config.baseUrl}${WisdomPanelApiEndpoints.GET_SIMPLIFIED_RESULT_SETS}/${kitId}`,
          reqConfig,
        )
      })
    } catch (error) {
      throw new Error(`[HTTP ${error.status}] ${error.message}`)
    }
  }

  async getReportPdfBase64(kitId: string, config: WisdomPanelApiConfig): Promise<string> {
    try {
      const response = await this.withToken(config, (token) => {
        const reqConfig = {
          responseType: 'arraybuffer' as ResponseType,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.get<ArrayBuffer>(
          `${config.baseUrl}${WisdomPanelApiEndpoints.GET_REPORT_PDF}/${kitId}`,
          reqConfig,
        )
      })
      return Buffer.from(response).toString('base64')
    } catch (error) {
      throw new WisdomApiException(`[HTTP ${error.status}] ${error.message}`, error.status, error)
    }
  }

  async getUnacknowledgedResultSetsForHospital(
    hospitalNumber: string,
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelResultSetsResponse> {
    const filter: WisdomPanelResultSetsFilter = {
      unacknowledged: true,
      hospital_number: hospitalNumber,
    }

    return await this.getResultSets(filter, { include: 'kit' }, config)
  }

  async getUnacknowledgedKitsForHospital(
    hospitalNumber: string,
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelKitsResponse> {
    const filter: WisdomPanelKitFiler = {
      unacknowledged: true,
      hospital_number: hospitalNumber,
    }

    const include: WisdomPanelInclude = {
      include: ['pet', 'pet.owner'].join(','),
    }

    return await this.getKits(filter, include, config)
  }

  async getAvailableKits(config: WisdomPanelApiConfig): Promise<WisdomPanelKitItem[]> {
    const filter: WisdomPanelKitFiler = {
      activated: false,
      voyager_kits: true,
    }
    const response = await this.getKits(filter, {}, config)

    response.data = response.data.filter(
      (kit) => kit.attributes['active'] && !kit.attributes['activated'],
    )
    return response.data
  }

  async createPet(
    payload: WisdomPanelCreatePetPayload,
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelPetResponse> {
    try {
      return await this.withToken(config, (token) => {
        const reqConfig = {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.post(
          `${config.baseUrl}${WisdomPanelApiEndpoints.VOYAGER_PET}`,
          payload,
          reqConfig,
        )
      })
    } catch (err) {
      throw new WisdomApiException('Failed to create pet', err.status, err)
    }
  }

  async getPet(
    kitCode: string,
    voyagerPetId: string,
    config: WisdomPanelApiConfig,
  ): Promise<WisdomPanelPetResponse> {
    try {
      return await this.withToken(config, (token) => {
        const reqConfig = {
          params: {
            kit_code: kitCode,
            voyager_pet_id: voyagerPetId,
          },
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        return this.get<WisdomPanelPetResponse>(
          `${config.baseUrl}${WisdomPanelApiEndpoints.VOYAGER_PET}`,
          reqConfig,
        )
      })
    } catch (err) {
      throw new WisdomApiException('Failed to get pet', err.status, err)
    }
  }

  async acknowledgeKits(kitIds: string[], config: WisdomPanelApiConfig): Promise<void> {
    try {
      await this.withToken(config, (token) => {
        const reqConfig = {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        const payload = {
          data: {
            kit_ids: kitIds,
          },
        }
        return this.post(
          `${config.baseUrl}${WisdomPanelApiEndpoints.ACKNOWLEDGE_KITS}`,
          payload,
          reqConfig,
        )
      })
      this.logger.debug(
        `Acknowledged ${kitIds.length} kit${kitIds.length > 1 ? 's' : ''}: ${kitIds.join(', ')}`,
      )
    } catch (err) {
      throw new WisdomApiException('Failed to acknowledge kits', err.status, err)
    }
  }

  async acknowledgeResultSets(resultSetIds: string[], config: WisdomPanelApiConfig): Promise<void> {
    try {
      await this.withToken(config, (token) => {
        const reqConfig = {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        }
        const payload = {
          data: {
            result_set_ids: resultSetIds,
          },
        }
        return this.post(
          `${config.baseUrl}${WisdomPanelApiEndpoints.ACKNOWLEDGE_RESULT_SETS}`,
          payload,
          reqConfig,
        )
      })
      this.logger.debug(
        `Acknowledged ${resultSetIds.length} result set${resultSetIds.length > 1 ? 's' : ''}: ${resultSetIds.join(', ')}`,
      )
    } catch (error) {
      throw new Error(`[HTTP ${error.status}] ${error.message}`)
    }
  }

  async testAuth(config: WisdomPanelApiConfig): Promise<void> {
    try {
      await this.authenticate(config, false)
    } catch (error) {
      throw new WisdomApiException('Failed to authenticate', error.status, error)
    }
  }
}
