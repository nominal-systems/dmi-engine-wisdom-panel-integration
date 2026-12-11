import { Logger } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { CACHE_MANAGER, CacheStore } from '@nestjs/cache-manager'
import { WisdomPanelApiService } from './wisdom-panel-api.service'
import { WisdomPanelApiHttpService } from './wisdom-panel-api-http.service'
import { WisdomPanelApiConfig } from '../interfaces/wisdom-panel-api-payloads.interface'
import { OAuthTokenResponse } from '../interfaces/wisdom-panel-api-responses.interface'
import { of, throwError } from 'rxjs'
import { AxiosRequestHeaders } from 'axios'
import { ConfigService } from '@nestjs/config'

describe('WisdomPanelApiService', () => {
  let service: WisdomPanelApiService
  let cacheManager: CacheStore
  let httpService: WisdomPanelApiHttpService

  const configMock: WisdomPanelApiConfig = {
    baseUrl: 'https://api.example.com',
    username: 'testuser',
    password: 'testpass',
  }

  const tokenResponseMock: OAuthTokenResponse = {
    access_token: 'mockAccessToken',
    expires_in: 3600,
    token_type: 'Bearer',
    scope: 'organization',
    created_at: 1234567890,
  }

  const httpResponseMock = (status, statusText, data) => {
    return of({
      data,
      headers: {},
      config: {
        url: 'ss',
        headers: {} as AxiosRequestHeaders,
      },
      status,
      statusText,
    })
  }

  const tokenKey = `access_token-${configMock.username}`
  let store: Map<string, unknown>

  const createService = async (
    tokenInvalidationCooldownMs: number,
    loginFailureBackoffMs = 30 * 1000,
  ): Promise<void> => {
    store = new Map()
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WisdomPanelApiService,
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: jest.fn((key: string) => {
              if (key === 'wisdomApi.tokenInvalidationCooldownMs')
                return tokenInvalidationCooldownMs
              if (key === 'wisdomApi.loginFailureBackoffMs') return loginFailureBackoffMs
              throw new Error(`unexpected ${key}`)
            }),
          },
        },
        {
          provide: CACHE_MANAGER,
          useValue: {
            get: jest.fn(async (key: string) => store.get(key)),
            set: jest.fn(async (key: string, value: unknown) => {
              store.set(key, value)
            }),
            del: jest.fn(async (key: string) => {
              store.delete(key)
            }),
          },
        },
        {
          provide: WisdomPanelApiHttpService,
          useValue: {
            get: jest.fn(),
            post: jest.fn(),
          },
        },
      ],
    }).compile()

    service = module.get<WisdomPanelApiService>(WisdomPanelApiService)
    cacheManager = module.get<CacheStore>(CACHE_MANAGER)
    httpService = module.get<WisdomPanelApiHttpService>(WisdomPanelApiHttpService)
  }

  beforeEach(async () => {
    await createService(5 * 60 * 1000)
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  describe('authenticate', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('should use a token from the cache if available', async () => {
      jest.spyOn(cacheManager, 'get').mockReturnValue('mockAccessToken')
      const token: string = await service.authenticate(configMock)
      expect(cacheManager.get).toHaveBeenCalledWith(`access_token-${configMock.username}`)
      expect(httpService.post).not.toHaveBeenCalled()
      expect(cacheManager.set).not.toHaveBeenCalled()
      expect(token).toEqual('mockAccessToken')
    })

    it('should fetch a new token if not available in cache', async () => {
      jest.spyOn(cacheManager, 'get').mockReturnValue(undefined)
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(httpResponseMock(200, 'OK', tokenResponseMock))
      const token: string = await service.authenticate(configMock)
      expect(cacheManager.get).toHaveBeenCalledWith(`access_token-${configMock.username}`)
      expect(httpService.post).toHaveBeenCalled()
      expect(cacheManager.set).toHaveBeenCalledWith(
        `access_token-${configMock.username}`,
        'mockAccessToken',
        tokenResponseMock.expires_in * 0.25 * 1000,
      )
      expect(token).toEqual('mockAccessToken')
    })

    it('should fetch a new token if forced', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(httpResponseMock(200, 'OK', tokenResponseMock))
      const token: string = await service.authenticate(configMock, false)
      expect(cacheManager.get).not.toHaveBeenCalled()
      expect(httpService.post).toHaveBeenCalled()
      expect(cacheManager.set).not.toHaveBeenCalledWith(
        `access_token-${configMock.username}`,
        'mockAccessToken',
        tokenResponseMock.expires_in * 0.25 * 1000,
      )
      expect(token).toEqual('mockAccessToken')
    })

    it('should throw an error if the request fails', async () => {
      jest.spyOn(httpService, 'post').mockImplementation((status, message) => {
        return throwError(() => new Error(message))
      })
      await expect(service.authenticate(configMock)).rejects.toThrow()
    })

    it('should cap the cached token lifetime at 6 hours', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(httpResponseMock(200, 'OK', { ...tokenResponseMock, expires_in: 3456000 }))
      await service.authenticate(configMock)
      expect(cacheManager.set).toHaveBeenCalledWith(tokenKey, 'mockAccessToken', 6 * 60 * 60 * 1000)
    })

    it.each([undefined, 'soon', 0])(
      'should cache the token for 6 hours when expires_in is %p',
      async (expiresIn) => {
        jest
          .spyOn(httpService, 'post')
          .mockReturnValue(
            httpResponseMock(200, 'OK', { ...tokenResponseMock, expires_in: expiresIn }),
          )
        await service.authenticate(configMock)
        expect(cacheManager.set).toHaveBeenCalledWith(
          tokenKey,
          'mockAccessToken',
          6 * 60 * 60 * 1000,
        )
      },
    )

    it('should share a single login between concurrent requests', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(httpResponseMock(200, 'OK', tokenResponseMock))
      const tokens = await Promise.all([
        service.authenticate(configMock),
        service.authenticate(configMock),
        service.authenticate(configMock),
      ])
      expect(httpService.post).toHaveBeenCalledTimes(1)
      expect(tokens).toEqual(['mockAccessToken', 'mockAccessToken', 'mockAccessToken'])
    })

    it('should log in again once the failed login backoff has elapsed', async () => {
      let now = Date.parse('2026-11-24T11:37:00Z')
      jest.spyOn(Date, 'now').mockImplementation(() => now)
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(throwError(() => ({ response: { status: 503, data: {} } })))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))
      await expect(service.authenticate(configMock)).rejects.toThrow()
      now += 30 * 1000
      await expect(service.authenticate(configMock)).resolves.toEqual('mockAccessToken')
    })
  })

  describe('failed login backoff', () => {
    const loginFailure = (status: number) => throwError(() => ({ response: { status, data: {} } }))

    let now: number

    beforeEach(() => {
      now = Date.parse('2026-11-24T11:37:00Z')
      jest.spyOn(Date, 'now').mockImplementation(() => now)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('should stop calling /oauth/token and rethrow the same error inside the window', async () => {
      jest.spyOn(httpService, 'post').mockReturnValue(loginFailure(503))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 10 * 1000
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 10 * 1000
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')

      expect(httpService.post).toHaveBeenCalledTimes(1)
    })

    it('should fail a public method inside the window without calling the API', async () => {
      jest.spyOn(httpService, 'post').mockReturnValue(loginFailure(503))
      jest.spyOn(httpService, 'get').mockReturnValue(httpResponseMock(200, 'OK', { data: [] }))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow('[HTTP 503]')
      now += 1000
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow('[HTTP 503]')

      expect(httpService.post).toHaveBeenCalledTimes(1)
      expect(httpService.get).not.toHaveBeenCalled()
    })

    it('should share one failing login between concurrent callers', async () => {
      jest.spyOn(httpService, 'post').mockReturnValue(loginFailure(503))

      const results = await Promise.allSettled([
        service.authenticate(configMock),
        service.authenticate(configMock),
        service.authenticate(configMock),
      ])
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')

      expect(results.every((result) => result.status === 'rejected')).toBe(true)
      expect(httpService.post).toHaveBeenCalledTimes(1)
    })

    it('should serve the cached error until the window ends and log in again after it', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(loginFailure(503))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 30 * 1000 - 1
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      expect(httpService.post).toHaveBeenCalledTimes(1)

      now += 1
      await expect(service.authenticate(configMock)).resolves.toEqual('mockAccessToken')
      expect(httpService.post).toHaveBeenCalledTimes(2)
      expect(store.get(tokenKey)).toEqual('mockAccessToken')
    })

    it('should keep the window per account', async () => {
      const otherConfig = { ...configMock, username: 'otheruser' }
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(loginFailure(503))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      await expect(service.authenticate(otherConfig)).resolves.toEqual('mockAccessToken')

      expect(httpService.post).toHaveBeenCalledTimes(2)
    })

    it('should still call /oauth/token for testAuth inside the window', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(loginFailure(503))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      await expect(service.testAuth(configMock)).resolves.toBeUndefined()
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')

      expect(httpService.post).toHaveBeenCalledTimes(2)
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should not open a window for a failed testAuth', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(loginFailure(401))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))

      await expect(service.testAuth(configMock)).rejects.toThrow()
      await expect(service.authenticate(configMock)).resolves.toEqual('mockAccessToken')

      expect(httpService.post).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['bad credentials', () => loginFailure(401)],
      ['a network error', () => throwError(() => ({ response: undefined }))],
    ])('should open the window on %s', async (_, failure) => {
      jest.spyOn(httpService, 'post').mockReturnValue(failure())

      await expect(service.authenticate(configMock)).rejects.toThrow()
      await expect(service.authenticate(configMock)).rejects.toThrow()

      expect(httpService.post).toHaveBeenCalledTimes(1)
    })

    it('should honor a custom backoff from the configuration', async () => {
      await createService(5 * 60 * 1000, 1000)
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(loginFailure(503))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', tokenResponseMock))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 999
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      expect(httpService.post).toHaveBeenCalledTimes(1)

      now += 1
      await expect(service.authenticate(configMock)).resolves.toEqual('mockAccessToken')
      expect(httpService.post).toHaveBeenCalledTimes(2)
    })

    it('should restart the window from the latest failure', async () => {
      jest.spyOn(httpService, 'post').mockReturnValue(loginFailure(503))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 30 * 1000
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      expect(httpService.post).toHaveBeenCalledTimes(2)

      now += 1
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      expect(httpService.post).toHaveBeenCalledTimes(2)
    })

    it('should start the window when the login fails, not when it starts', async () => {
      // A login that times out after 60 s would otherwise record a failure already past the window
      jest.spyOn(httpService, 'post').mockImplementation(() => {
        now += 60 * 1000
        return loginFailure(503)
      })

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      now += 10 * 1000
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')

      expect(httpService.post).toHaveBeenCalledTimes(1)
    })

    it('should open the window on a malformed token response', async () => {
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(
          httpResponseMock(200, 'OK', { ...tokenResponseMock, access_token: undefined }),
        )

      await expect(service.authenticate(configMock)).rejects.toThrow()
      await expect(service.authenticate(configMock)).rejects.toThrow()

      expect(httpService.post).toHaveBeenCalledTimes(1)
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should warn once per failed login, not once per call', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      jest.spyOn(httpService, 'post').mockReturnValue(loginFailure(503))

      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')
      await expect(service.authenticate(configMock)).rejects.toThrow('[HTTP 503]')

      expect(Logger.prototype.warn).toHaveBeenCalledTimes(1)
      expect(httpService.post).toHaveBeenCalledTimes(1)
    })
  })

  describe('token invalidation', () => {
    const providerError = (status: number) =>
      throwError(() => ({ response: { status, data: { errors: [] } } }))

    let now: number

    beforeEach(() => {
      now = Date.parse('2026-11-24T11:37:00Z')
      jest.spyOn(Date, 'now').mockImplementation(() => now)
      store.set(tokenKey, 'revokedToken')
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it.each([
      ['getKits', () => service.getKits({}, {}, configMock)],
      ['getResultSets', () => service.getResultSets({}, {}, configMock)],
      ['getSimplifiedResultSets', () => service.getSimplifiedResultSets('kit-id', configMock)],
      ['getReportPdfBase64', () => service.getReportPdfBase64('kit-id', configMock)],
      ['createPet', () => service.createPet({} as any, configMock)],
      ['getPet', () => service.getPet('VKDZHKS', 'pet-id', configMock)],
      ['acknowledgeKits', () => service.acknowledgeKits(['kit-id'], configMock)],
      ['acknowledgeResultSets', () => service.acknowledgeResultSets(['rs-id'], configMock)],
    ])('should drop the cached token when %s gets a 401', async (_, call) => {
      jest.spyOn(httpService, 'get').mockReturnValue(providerError(401))
      jest.spyOn(httpService, 'post').mockReturnValue(providerError(401))
      await expect(call()).rejects.toThrow()
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should log in again after a token it obtained itself is rejected', async () => {
      store.delete(tokenKey)
      jest
        .spyOn(httpService, 'post')
        .mockReturnValueOnce(
          httpResponseMock(200, 'OK', { ...tokenResponseMock, access_token: 'tokenA' }),
        )
        .mockReturnValueOnce(
          httpResponseMock(200, 'OK', { ...tokenResponseMock, access_token: 'tokenB' }),
        )
      jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(providerError(401))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', { data: [] }))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      await service.getResultSets({}, {}, configMock)

      expect(httpService.post).toHaveBeenCalledTimes(2)
      expect(httpService.get).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer tokenB' }),
        }),
      )
    })

    it('should drop the token once and log in once when many requests get a 401 together', async () => {
      jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(providerError(401))
        .mockReturnValueOnce(providerError(401))
        .mockReturnValueOnce(providerError(401))
        .mockReturnValue(httpResponseMock(200, 'OK', { data: [] }))
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(
          httpResponseMock(200, 'OK', { ...tokenResponseMock, access_token: 'freshToken' }),
        )

      await Promise.allSettled([
        service.getResultSets({}, {}, configMock),
        service.getResultSets({}, {}, configMock),
        service.getResultSets({}, {}, configMock),
      ])
      await Promise.all([
        service.getResultSets({}, {}, configMock),
        service.getResultSets({}, {}, configMock),
        service.getResultSets({}, {}, configMock),
      ])

      expect(cacheManager.del).toHaveBeenCalledTimes(1)
      expect(httpService.post).toHaveBeenCalledTimes(1)
    })

    it('should still drop the cached token right after a 401 for one already replaced', async () => {
      jest
        .spyOn(httpService, 'get')
        .mockImplementationOnce(() => {
          store.set(tokenKey, 'currentToken')
          return providerError(401)
        })
        .mockReturnValueOnce(providerError(401))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.get(tokenKey)).toEqual('currentToken')

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should drop the cached token when an order is rejected with 401', async () => {
      jest.spyOn(httpService, 'post').mockReturnValue(providerError(401))
      await expect(service.createPet({} as any, configMock)).rejects.toMatchObject({
        statusCode: 401,
      })
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should send the next request with a new token after a 401', async () => {
      jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(providerError(401))
        .mockReturnValueOnce(httpResponseMock(200, 'OK', { data: [] }))
      jest
        .spyOn(httpService, 'post')
        .mockReturnValue(
          httpResponseMock(200, 'OK', { ...tokenResponseMock, access_token: 'freshToken' }),
        )

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      await service.getResultSets({}, {}, configMock)

      expect(httpService.get).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer freshToken' }),
        }),
      )
    })

    it.each([500, 502, 503, 429, 422])(
      'should keep the cached token on HTTP %d',
      async (status) => {
        jest.spyOn(httpService, 'get').mockReturnValue(providerError(status))
        await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
        expect(store.get(tokenKey)).toEqual('revokedToken')
      },
    )

    it('should keep the cached token on a network error', async () => {
      jest.spyOn(httpService, 'get').mockReturnValue(throwError(() => ({ response: undefined })))
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.get(tokenKey)).toEqual('revokedToken')
    })

    it('should not drop a newer token when a request sent with the old one fails', async () => {
      jest.spyOn(httpService, 'get').mockImplementation(() => {
        store.set(tokenKey, 'freshToken')
        return providerError(401)
      })
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.get(tokenKey)).toEqual('freshToken')
    })

    it('should drop the token at most once every 5 minutes', async () => {
      jest.spyOn(httpService, 'get').mockReturnValue(providerError(401))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.has(tokenKey)).toBe(false)

      store.set(tokenKey, 'secondToken')
      now += 4 * 60 * 1000
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.get(tokenKey)).toEqual('secondToken')

      now += 60 * 1000
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should use the configured cooldown', async () => {
      await createService(1000)
      store.set(tokenKey, 'revokedToken')
      jest.spyOn(httpService, 'get').mockReturnValue(providerError(401))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      store.set(tokenKey, 'secondToken')
      now += 999
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.get(tokenKey)).toEqual('secondToken')

      now += 1
      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      expect(store.has(tokenKey)).toBe(false)
    })

    it('should apply the cooldown per account', async () => {
      const otherConfig = { ...configMock, username: 'otheruser' }
      const otherKey = `access_token-${otherConfig.username}`
      store.set(otherKey, 'otherToken')
      jest.spyOn(httpService, 'get').mockReturnValue(providerError(401))

      await expect(service.getResultSets({}, {}, configMock)).rejects.toThrow()
      await expect(service.getResultSets({}, {}, otherConfig)).rejects.toThrow()

      expect(store.has(tokenKey)).toBe(false)
      expect(store.has(otherKey)).toBe(false)
    })
  })

  describe('getPet', () => {
    const petResponseMock = {
      message: 'success',
      data: {
        pet: { id: 'pet-id' },
        kit: { id: 'kit-id', code: 'VKDZHKS' },
        requisition_form: 'base64 pdf',
      },
    }

    beforeEach(() => {
      jest.spyOn(cacheManager, 'get').mockReturnValue('mockAccessToken')
    })

    it('should query the kit code and the voyager pet id', async () => {
      jest.spyOn(httpService, 'get').mockReturnValue(httpResponseMock(200, 'OK', petResponseMock))
      const response = await service.getPet('VKDZHKS', '434956978', configMock)
      expect(httpService.get).toHaveBeenCalledWith(
        `${configMock.baseUrl}/api/voyager/pet`,
        expect.objectContaining({
          params: { kit_code: 'VKDZHKS', voyager_pet_id: '434956978' },
          headers: expect.objectContaining({ Authorization: 'Bearer mockAccessToken' }),
        }),
      )
      expect(response).toEqual(petResponseMock)
    })

    it('should surface the provider status code when the request fails', async () => {
      jest.spyOn(httpService, 'get').mockImplementation(() => {
        return throwError(() => ({
          response: {
            status: 422,
            data: { message: 'WIS_VOY__105: Failed: Kit VKDZHKS could not be found.' },
          },
        }))
      })
      await expect(service.getPet('VKDZHKS', 'wrong-pet-id', configMock)).rejects.toMatchObject({
        statusCode: 422,
      })
    })
  })

  describe('getReportPdfBase64', () => {
    beforeEach(() => {
      jest.spyOn(cacheManager, 'get').mockReturnValue('mockAccessToken')
    })

    it('should surface the provider status code when the report is not available', async () => {
      jest.spyOn(httpService, 'get').mockImplementation(() => {
        return throwError(() => ({
          response: {
            status: 404,
            data: { message: 'Not Found' },
          },
        }))
      })
      await expect(service.getReportPdfBase64('kit-id', configMock)).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringMatching(/^\[HTTP 404\] /),
      })
    })
  })
})
