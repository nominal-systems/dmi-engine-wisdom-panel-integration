import { WisdomPanelService } from './wisdom-panel.service'
import { Logger } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { WisdomPanelApiService } from '../wisdom-panel-api/wisdom-panel-api.service'
import { WisdomPanelMapper } from '../providers/wisdom-panel-mapper'
import {
  BatchResultsResponse,
  CreateOrderPayload,
  IdPayload,
  NullPayloadPayload,
  OrderCreatedResponse,
  OrderStatus,
} from '@nominal-systems/dmi-engine-common'
import { WisdomPanelMessageData } from '../interfaces/wisdom-panel-message-data.interface'
import { ConfigService } from '@nestjs/config'
import { WisdomApiException } from '../exceptions/wisdom-api.exception'
import {
  FEATURE_FLAG_PROVIDER,
  WISDOM_PANEL_ACTIVATED_KIT_RECOVERY,
  type FeatureFlagProvider,
} from '../feature-flags/feature-flag.interface'

describe('WisdomPanelService', () => {
  let service: WisdomPanelService
  let featureFlagProviderMock: jest.Mocked<FeatureFlagProvider>
  let configServiceMock: { get: jest.Mock; getOrThrow: jest.Mock }
  const mapperMock = {
    mapCreateOrderPayload: jest.fn(),
    mapWisdomPanelResult: jest.fn(),
  }
  const apiServiceMock = {
    createPet: jest.fn(),
    getPet: jest.fn(),
    getKits: jest.fn(),
    getUnacknowledgedKitsForHospital: jest.fn(),
    getUnacknowledgedResultSetsForHospital: jest.fn(),
    getSimplifiedResultSets: jest.fn(),
    getReportPdfBase64: jest.fn(),
    acknowledgeKits: jest.fn(),
    acknowledgeResultSets: jest.fn(),
  }

  const createService = async (): Promise<WisdomPanelService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WisdomPanelService,
        {
          provide: ConfigService,
          useValue: configServiceMock,
        },
        {
          provide: WisdomPanelApiService,
          useValue: apiServiceMock,
        },
        {
          provide: WisdomPanelMapper,
          useValue: mapperMock,
        },
        {
          provide: FEATURE_FLAG_PROVIDER,
          useValue: featureFlagProviderMock,
        },
      ],
    }).compile()

    return module.get<WisdomPanelService>(WisdomPanelService)
  }

  beforeEach(async () => {
    featureFlagProviderMock = {
      isEnabled: jest.fn().mockReturnValue(false),
    }
    configServiceMock = {
      get: jest.fn(),
      getOrThrow: jest.fn((key: string) =>
        key === 'processors.results.stuckKitAckHours' ? 336 : 36,
      ),
    }
    service = await createService()
    jest.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  describe('createOrder()', () => {
    it('should go through the create pet workflow', async () => {
      const payload = {} as unknown as CreateOrderPayload
      const metadata = {} as unknown as WisdomPanelMessageData
      apiServiceMock.createPet.mockResolvedValue({
        data: {
          pet: {},
          kit: {
            id: 'test-id',
            code: 'AAA',
          },
          requisition_form: 'base64 pdf',
        },
      })
      const response: OrderCreatedResponse = await service.createOrder(payload, metadata)
      expect(mapperMock.mapCreateOrderPayload).toHaveBeenCalled()
      expect(apiServiceMock.createPet).toHaveBeenCalled()
      expect(response).toEqual({
        externalId: 'test-id',
        requisitionId: 'AAA',
        status: expect.any(String),
        manifest: expect.objectContaining({
          data: expect.any(String),
        }),
      })
    })

    it('should propagate the provider status code when order creation fails', async () => {
      const payload = {} as unknown as CreateOrderPayload
      const metadata = {
        integrationOptions: { hospitalNumber: '005437' },
        providerConfiguration: {},
      } as unknown as WisdomPanelMessageData
      mapperMock.mapCreateOrderPayload.mockReturnValue({ data: { code: 'AAA' } })
      apiServiceMock.createPet.mockRejectedValue(
        new WisdomApiException('Failed to create pet', 422, new Error('Unprocessable Entity')),
      )
      await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
        statusCode: 422,
      })
      expect(apiServiceMock.getKits).not.toHaveBeenCalled()
    })

    it('should wrap order payload mapping failures as provider errors', async () => {
      const payload = {} as unknown as CreateOrderPayload
      const metadata = {} as unknown as WisdomPanelMessageData
      mapperMock.mapCreateOrderPayload.mockImplementation(() => {
        throw new Error('Unexpected mapping failure')
      })
      await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
        message: 'Failed to create order',
      })
      expect(apiServiceMock.createPet).not.toHaveBeenCalled()
      expect(apiServiceMock.getKits).not.toHaveBeenCalled()
    })

    describe('422 recovery', () => {
      const payload = {} as unknown as CreateOrderPayload
      const metadata = {
        integrationOptions: { hospitalNumber: '005437' },
        providerConfiguration: {},
      } as unknown as WisdomPanelMessageData

      const createPetPayload = {
        data: {
          code: 'VRHPBBN',
          name: 'Firulais',
          species: 'dog',
          client_last_name: 'Greco',
          voyager_pet_id: '434956978',
        },
      }

      const unprocessable = new WisdomApiException(
        'Failed to create pet',
        422,
        new Error('Unprocessable Entity'),
      )

      const buildKitsResponse = (
        kitAttributes: Record<string, unknown>,
        petAttributes?: Record<string, unknown>,
      ) => ({
        data: [
          {
            id: 'kit-id-1',
            type: 'kits',
            attributes: kitAttributes,
            relationships: { pet: { data: { type: 'pets', id: 'pet-id-1' } } },
          },
        ],
        included:
          petAttributes !== undefined
            ? [{ id: 'pet-id-1', type: 'pets', attributes: petAttributes }]
            : [],
      })

      beforeEach(() => {
        mapperMock.mapCreateOrderPayload.mockReturnValue(createPetPayload)
        apiServiceMock.createPet.mockRejectedValue(unprocessable)
        apiServiceMock.getPet.mockResolvedValue({
          message: 'success',
          data: {
            pet: { id: 'pet-id-1', name: 'Firulais' },
            kit: { id: 'kit-id-1', code: 'VRHPBBN' },
            requisition_form: 'base64 pdf',
          },
        })
        featureFlagProviderMock.isEnabled.mockReturnValue(true)
      })

      it('should recover the order when the kit is activated for the same pet', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: '  firulais ', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        const response: OrderCreatedResponse = await service.createOrder(payload, metadata)
        expect(featureFlagProviderMock.isEnabled).toHaveBeenCalledWith(
          WISDOM_PANEL_ACTIVATED_KIT_RECOVERY,
          expect.objectContaining({ clinicId: '005437' }),
        )
        expect(apiServiceMock.getKits).toHaveBeenCalledWith(
          { code: 'VRHPBBN', hospital_number: '005437' },
          { include: 'pet,pet.owner' },
          expect.any(Object),
        )
        expect(apiServiceMock.getPet).toHaveBeenCalledWith(
          'VRHPBBN',
          '434956978',
          expect.any(Object),
        )
        expect(response).toEqual({
          externalId: 'kit-id-1',
          requisitionId: 'VRHPBBN',
          status: OrderStatus.SUBMITTED,
          manifest: {
            contentType: 'application/pdf',
            data: 'base64 pdf',
          },
        })
      })

      it('should not recover when Wisdom Panel does not match the kit to the submitted patient', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: 'Firulais', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        apiServiceMock.getPet.mockRejectedValue(
          new WisdomApiException(
            'Failed to get pet',
            422,
            new Error('WIS_VOY__105: Failed: Kit VRHPBBN could not be found.'),
          ),
        )
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
          message: "Kit 'VRHPBBN' is activated for a different patient than the one submitted",
        })
      })

      it('should not recover when the order carries no patient id', async () => {
        mapperMock.mapCreateOrderPayload.mockReturnValue({
          data: { ...createPetPayload.data, voyager_pet_id: '' },
        })
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: 'Firulais', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
        })
        expect(apiServiceMock.getPet).not.toHaveBeenCalled()
      })

      it('should recover without a manifest when the requisition form cannot be fetched', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: 'Firulais', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        apiServiceMock.getPet.mockRejectedValue(
          new WisdomApiException('Failed to get pet', 429, new Error('Too Many Requests')),
        )
        const response: OrderCreatedResponse = await service.createOrder(payload, metadata)
        expect(response).toEqual({
          externalId: 'kit-id-1',
          requisitionId: 'VRHPBBN',
          status: OrderStatus.SUBMITTED,
          manifest: null,
        })
      })

      it('should recover without a manifest when the response carries no requisition form', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: 'Firulais', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        apiServiceMock.getPet.mockResolvedValue({
          message: 'success',
          data: { pet: {}, kit: { id: 'kit-id-1', code: 'VRHPBBN' } },
        })
        const response: OrderCreatedResponse = await service.createOrder(payload, metadata)
        expect(response.manifest).toBeNull()
      })

      it('should not attempt recovery when the flag is disabled', async () => {
        featureFlagProviderMock.isEnabled.mockReturnValue(false)
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
        })
        expect(apiServiceMock.getKits).not.toHaveBeenCalled()
        expect(apiServiceMock.getPet).not.toHaveBeenCalled()
      })

      it('should fail with a clear 422 when the kit is activated for a different pet', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: true },
            { name: 'Rex', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        await expect(service.createOrder(payload, metadata)).rejects.toThrow(
          /already activated for pet 'Rex'/,
        )
        expect(apiServiceMock.getPet).not.toHaveBeenCalled()
      })

      it('should propagate the original 422 when no kit is found', async () => {
        apiServiceMock.getKits.mockResolvedValue({ data: [], included: [] })
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
        })
      })

      it('should propagate the original 422 when the kit is not activated', async () => {
        apiServiceMock.getKits.mockResolvedValue(
          buildKitsResponse(
            { code: 'VRHPBBN', activated: false },
            { name: 'Firulais', species: 'dog', 'owner-last-name': 'Greco' },
          ),
        )
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
        })
      })

      it('should propagate the original 422 when the kit lookup fails', async () => {
        apiServiceMock.getKits.mockRejectedValue(new Error('connection refused'))
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 422,
        })
      })

      it('should not attempt recovery for non-422 errors', async () => {
        apiServiceMock.createPet.mockRejectedValue(
          new WisdomApiException('Failed to create pet', 500, new Error('Internal Server Error')),
        )
        await expect(service.createOrder(payload, metadata)).rejects.toMatchObject({
          statusCode: 500,
        })
        expect(apiServiceMock.getKits).not.toHaveBeenCalled()
      })
    })
  })

  describe('getBatchOrders()', () => {
    it('should propagate the provider status code when fetching kits fails', async () => {
      const payload = {} as unknown as NullPayloadPayload
      const metadata = {
        integrationOptions: { hospitalNumber: '123' },
        providerConfiguration: {},
      } as unknown as WisdomPanelMessageData
      apiServiceMock.getUnacknowledgedKitsForHospital.mockRejectedValue(
        new WisdomApiException('Failed to get kits', 401, new Error('Unauthorized')),
      )
      await expect(service.getBatchOrders(payload, metadata)).rejects.toMatchObject({
        statusCode: 401,
      })
    })
  })

  describe('getBatchResults()', () => {
    beforeEach(() => {
      mapperMock.mapWisdomPanelResult
        .mockReset()
        .mockImplementation((resultSet) => ({ id: resultSet.id }))
    })

    it("should fetch the PDF report from Wisdom's API", async () => {
      const payload = {} as unknown as NullPayloadPayload
      const metadata = {
        integrationOptions: {
          hospitalNumber: '123',
        },
        providerConfiguration: {},
      } as unknown as WisdomPanelMessageData
      apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValueOnce({
        data: [
          {
            id: 'result-set-id',
            relationships: {
              kit: {
                data: {
                  id: 'kit-id',
                },
              },
            },
          },
        ],
        included: [
          {
            type: 'kits',
            id: 'kit-id',
            attributes: {
              code: 'XOXOXO',
              'current-stage': 'report-ready',
              'report-ready-at': '2026-10-01T08:00:00.000Z',
            },
          },
        ],
      })
      apiServiceMock.getSimplifiedResultSets.mockResolvedValueOnce({
        data: { notable_and_at_risk_health_test_results: [] },
      })
      const batchResultsResponse: BatchResultsResponse = await service.getBatchResults(
        payload,
        metadata,
      )
      expect(batchResultsResponse.results).toHaveLength(1)
      expect(apiServiceMock.getReportPdfBase64).toBeCalledWith('kit-id', expect.any(Object))
    })

    describe('result set isolation', () => {
      const payload = {} as unknown as NullPayloadPayload
      const metadata = {
        integrationOptions: { hospitalNumber: '123' },
        providerConfiguration: {
          baseUrl: 'https://wisdom.test',
          username: 'user',
          password: 'pass',
          organizationUnitId: 'org-1',
        },
      } as unknown as WisdomPanelMessageData

      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600 * 1000).toISOString()

      const readyKit = (
        id: string,
        code: string,
        reportTimestamps: Record<string, string> = { 'report-ready-at': hoursAgo(1) },
      ) => ({
        id,
        type: 'kits',
        attributes: {
          code,
          'current-stage': 'report-ready',
          ...reportTimestamps,
        },
      })

      const pendingKit = (
        id: string,
        code: string,
        currentFailure: string | null = null,
        stageUpdatedHoursAgo?: number,
      ) => ({
        id,
        type: 'kits',
        attributes: {
          code,
          'current-stage': 'generating-report',
          'current-failure': currentFailure,
          ...(stageUpdatedHoursAgo === undefined
            ? {}
            : { 'stage-updated-at': hoursAgo(stageUpdatedHoursAgo) }),
        },
      })

      const resultSet = (id: string, kitId: string, createdHoursAgo = 13) => ({
        id,
        type: 'result-sets',
        attributes: { 'created-at': hoursAgo(createdHoursAgo) },
        relationships: { kit: { data: { type: 'kits', id: kitId } } },
      })

      const buildResultSetsResponse = (count: number) => ({
        data: Array.from({ length: count }, (_, i) =>
          resultSet(`result-set-${i + 1}`, `kit-${i + 1}`),
        ),
        included: Array.from({ length: count }, (_, i) =>
          readyKit(`kit-${i + 1}`, `KIT000${i + 1}`),
        ),
      })

      const pdfError = (status: number) =>
        new WisdomApiException(
          `[HTTP ${status}] Failed to GET https://api.example.com/pdf-generator/vet-report/kit-2`,
          status,
          new Error('Failed to GET https://api.example.com/pdf-generator/vet-report/kit-2'),
        )

      const pdfFailsFor = (failingKitId: string, error: Error) => {
        apiServiceMock.getReportPdfBase64.mockImplementation(async (kitId: string) => {
          if (kitId === failingKitId) {
            throw error
          }
          return 'base64 pdf'
        })
      }

      let warnSpy: jest.SpyInstance
      let errorSpy: jest.SpyInstance

      beforeEach(() => {
        warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockReset()
        apiServiceMock.getSimplifiedResultSets.mockReset().mockResolvedValue({
          message: 'success',
          data: { notable_and_at_risk_health_test_results: [] },
        })
        apiServiceMock.getReportPdfBase64.mockReset().mockResolvedValue('base64 pdf')
        apiServiceMock.acknowledgeResultSets.mockReset()
      })

      afterEach(() => {
        warnSpy.mockRestore()
        errorSpy.mockRestore()
      })

      it('should return every result set when all report PDFs are available', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(3),
        )
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([
          { id: 'result-set-1' },
          { id: 'result-set-2' },
          { id: 'result-set-3' },
        ])
        expect(apiServiceMock.getReportPdfBase64).toHaveBeenCalledTimes(3)
        expect(warnSpy).not.toHaveBeenCalled()
        expect(errorSpy).not.toHaveBeenCalled()
      })

      it('should leave a result set whose report PDF is not available yet unacknowledged', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(3),
        )
        pdfFailsFor('kit-2', pdfError(404))
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([{ id: 'result-set-1' }, { id: 'result-set-3' }])
        expect(mapperMock.mapWisdomPanelResult).toHaveBeenCalledTimes(2)
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(/result-set-2.*hospital '123'.*leaving it unacknowledged/),
        )
        expect(errorSpy).not.toHaveBeenCalled()
      })

      it('should skip a result set whose report PDF fails with another status', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(3),
        )
        pdfFailsFor('kit-2', pdfError(500))
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([{ id: 'result-set-1' }, { id: 'result-set-3' }])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringMatching(/result-set-2.*leaving it unacknowledged/),
          expect.any(String),
        )
        expect(warnSpy).not.toHaveBeenCalled()
      })

      it('should not treat a 404 on the simplified results as a pending report', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(1),
        )
        apiServiceMock.getSimplifiedResultSets.mockRejectedValue(
          new WisdomApiException('[HTTP 404] Failed to GET', 404, new Error('Failed to GET')),
        )
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([])
        expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalled()
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).not.toHaveBeenCalled()
      })

      it('should skip a result set that fails to map', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(3),
        )
        mapperMock.mapWisdomPanelResult.mockImplementation((resultSet) => {
          if (resultSet.id === 'result-set-2') {
            throw new TypeError('Cannot convert undefined or null to object')
          }
          return { id: resultSet.id }
        })
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([{ id: 'result-set-1' }, { id: 'result-set-3' }])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('result-set-2'),
          expect.any(String),
        )
      })

      it('should skip a result set that carries no result data', async () => {
        const failedAnalysisMessage =
          'WIS_VOY__108: Kit analysis has resulted in a failure during the generating-report stage with status code failed_edna_results.'
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(2),
        )
        apiServiceMock.getSimplifiedResultSets.mockImplementation(async (kitId: string) => {
          if (kitId === 'kit-1') {
            return { message: failedAnalysisMessage }
          }
          return { message: 'success', data: { notable_and_at_risk_health_test_results: [] } }
        })
        const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(response.results).toEqual([{ id: 'result-set-2' }])
        expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalledWith(
          'kit-1',
          expect.anything(),
        )
        expect(apiServiceMock.getReportPdfBase64).toHaveBeenCalledWith('kit-2', expect.anything())
        const mappedResultSetIds = mapperMock.mapWisdomPanelResult.mock.calls.map(
          ([resultSet]) => resultSet.id,
        )
        expect(mappedResultSetIds).toEqual(['result-set-2'])
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(/result-set-1.*leaving it unacknowledged/),
        )
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(failedAnalysisMessage))
        expect(errorSpy).not.toHaveBeenCalled()
      })

      it('should return a result set once its report PDF becomes available', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue(
          buildResultSetsResponse(1),
        )
        apiServiceMock.getReportPdfBase64
          .mockRejectedValueOnce(pdfError(404))
          .mockResolvedValueOnce('base64 pdf')
        const firstPoll: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(firstPoll.results).toEqual([])
        const secondPoll: BatchResultsResponse = await service.getBatchResults(payload, metadata)
        expect(secondPoll.results).toEqual([{ id: 'result-set-1' }])
      })

      describe('report readiness', () => {
        let debugSpy: jest.SpyInstance

        beforeEach(() => {
          debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
        })

        afterEach(() => {
          debugSpy.mockRestore()
          jest.useRealTimers()
        })

        it('should not request the results of a kit whose report is not ready', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1'), resultSet('result-set-2', 'kit-2')],
            included: [pendingKit('kit-1', 'KIT0001'), readyKit('kit-2', 'KIT0002')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([{ id: 'result-set-2' }])
          expect(apiServiceMock.getSimplifiedResultSets).not.toHaveBeenCalledWith(
            'kit-1',
            expect.anything(),
          )
          expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalledWith(
            'kit-1',
            expect.anything(),
          )
          expect(warnSpy).not.toHaveBeenCalled()
          expect(errorSpy).not.toHaveBeenCalled()
        })

        it('should treat a report-ready kit without a report-ready timestamp as pending', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1')],
            included: [readyKit('kit-1', 'KIT0001', {})],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([])
          expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalled()
        })

        it('should deliver a report-ready kit that only carries report-ready-on', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1')],
            included: [readyKit('kit-1', 'KIT0001', { 'report-ready-on': hoursAgo(1) })],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([{ id: 'result-set-1' }])
          expect(apiServiceMock.getSimplifiedResultSets).toHaveBeenCalledWith(
            'kit-1',
            expect.anything(),
          )
          expect(apiServiceMock.getReportPdfBase64).toHaveBeenCalledWith('kit-1', expect.anything())
        })

        it('should deliver a kit on the first poll after its report becomes ready', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1')],
              included: [pendingKit('kit-1', 'KIT0001')],
            })
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1')],
              included: [readyKit('kit-1', 'KIT0001')],
            })
          const firstPoll: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(firstPoll.results).toEqual([])
          const secondPoll: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(secondPoll.results).toEqual([{ id: 'result-set-1' }])
        })

        it('should not warn about a kit pending for less than the stuck threshold', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 12)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(warnSpy).not.toHaveBeenCalled()
        })

        it('should warn once about a kit pending for longer than the stuck threshold', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 240)],
            included: [pendingKit('kit-1', 'KIT0001', 'sample-failed')],
          })
          await service.getBatchResults(payload, metadata)
          await service.getBatchResults(payload, metadata)
          expect(warnSpy).toHaveBeenCalledTimes(1)
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /KIT0001.*hospital '123'.*240h.*stage: generating-report, failure: sample-failed/,
            ),
          )
          expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalled()
        })

        it('should warn again about a stuck kit once a day has passed', async () => {
          jest.useFakeTimers()
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 240)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(warnSpy).toHaveBeenCalledTimes(1)

          jest.advanceTimersByTime(23 * 3600 * 1000)
          await service.getBatchResults(payload, metadata)
          expect(warnSpy).toHaveBeenCalledTimes(1)

          jest.advanceTimersByTime(2 * 3600 * 1000)
          await service.getBatchResults(payload, metadata)
          expect(warnSpy).toHaveBeenCalledTimes(2)
          expect(warnSpy).toHaveBeenLastCalledWith(
            expect.stringMatching(/KIT0001.*265h.*failure: none/),
          )
        })

        it('should leave a kit pending for less than the ack threshold unacknowledged', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 335)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([])
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(/result-set-1.*335h.*leaving it unacknowledged/),
          )
        })

        it('should acknowledge a result set created exactly at the ack threshold', async () => {
          jest.useFakeTimers().setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 336)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
        })

        it('should leave a result set one minute short of the ack threshold unacknowledged', async () => {
          jest.useFakeTimers().setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 336 - 1 / 60)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should not acknowledge anything when the feature is disabled', async () => {
          configServiceMock.getOrThrow.mockImplementation((key: string) =>
            key === 'processors.results.stuckKitAckHours' ? 0 : 36,
          )
          const disabledService = await createService()
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await disabledService.getBatchResults(
            payload,
            metadata,
          )
          expect(response.results).toEqual([])
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(/result-set-1.*400h.*leaving it unacknowledged/),
          )
        })

        it('should not raise a disabled ack threshold to the stuck threshold', async () => {
          configServiceMock.getOrThrow.mockImplementation((key: string) =>
            key === 'processors.results.stuckKitAckHours' ? 0 : 36,
          )
          await createService()
          expect(warnSpy).not.toHaveBeenCalled()
        })

        it('should not acknowledge a report-ready kit without readiness timestamps however old', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [readyKit('kit-1', 'KIT0001', {})],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should not acknowledge a kit whose stage is null however old', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [
              {
                id: 'kit-1',
                type: 'kits',
                attributes: { code: 'KIT0001', 'current-stage': null as unknown as string },
              },
            ],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should not acknowledge a kit still processing however old', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [
              {
                id: 'kit-1',
                type: 'kits',
                attributes: { code: 'KIT0001', 'current-stage': 'processing' },
              },
            ],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should acknowledge a stuck kit without delivering a result', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400), resultSet('result-set-2', 'kit-2')],
            included: [
              pendingKit('kit-1', 'KIT0001', 'sample-failed'),
              readyKit('kit-2', 'KIT0002'),
            ],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([{ id: 'result-set-2' }])
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledTimes(1)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
          expect(apiServiceMock.getSimplifiedResultSets).not.toHaveBeenCalledWith(
            'kit-1',
            expect.anything(),
          )
          expect(apiServiceMock.getReportPdfBase64).not.toHaveBeenCalledWith(
            'kit-1',
            expect.anything(),
          )
          expect(warnSpy).toHaveBeenCalledTimes(1)
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[STUCK-ACK\] Report of kit KIT0001 \(result set result-set-1\) of hospital '123' is still pending after 400h \(stage: generating-report, failure: sample-failed\), acknowledged it without delivering a result/,
            ),
          )
          expect(errorSpy).not.toHaveBeenCalled()
        })

        it('should acknowledge a stuck kit whose failure is none', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(/^\[STUCK-ACK\] .*is still pending after 400h .*failure: none/),
          )
        })

        it('should acknowledge each stuck result set of the same kit on its own', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [
              resultSet('result-set-1', 'kit-1', 400),
              resultSet('result-set-2', 'kit-1', 400),
            ],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledTimes(2)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenNthCalledWith(
            1,
            ['result-set-1'],
            metadata.providerConfiguration,
          )
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenNthCalledWith(
            2,
            ['result-set-2'],
            metadata.providerConfiguration,
          )
        })

        it('should only log that a stuck kit would be acknowledged in dry run', async () => {
          configServiceMock.get.mockImplementation(
            (key: string) => key === 'processors.results.dryRun',
          )
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [pendingKit('kit-1', 'KIT0001', 'sample-failed')],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).toHaveBeenCalledTimes(1)
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[STUCK-ACK\] Report of kit KIT0001 \(result set result-set-1\) of hospital '123' is still pending after 400h \(stage: generating-report, failure: sample-failed\), it would be acknowledged without delivering a result$/,
            ),
          )
        })

        it('should log and carry on when a stuck kit cannot be acknowledged', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400), resultSet('result-set-2', 'kit-2')],
            included: [pendingKit('kit-1', 'KIT0001'), readyKit('kit-2', 'KIT0002')],
          })
          apiServiceMock.acknowledgeResultSets.mockRejectedValue(new Error('Service unavailable'))
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([{ id: 'result-set-2' }])
          expect(errorSpy).toHaveBeenCalledTimes(1)
          expect(errorSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[STUCK-ACK\] Failed to acknowledge result set result-set-1.*Service unavailable/,
            ),
            expect.any(String),
          )
          expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('acknowledged it'))
        })

        it('should never acknowledge a stuck kit whose result set has no created-at', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [
              {
                id: 'result-set-1',
                type: 'result-sets',
                attributes: {},
                relationships: { kit: { data: { type: 'kits', id: 'kit-1' } } },
              },
            ],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([])
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).not.toHaveBeenCalled()
        })

        it('should never acknowledge a stuck kit whose result set has an invalid created-at', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [
              {
                id: 'result-set-1',
                type: 'result-sets',
                attributes: { 'created-at': 'not-a-date' },
                relationships: { kit: { data: { type: 'kits', id: 'kit-1' } } },
              },
            ],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([])
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should not acknowledge a result set whose kit changed stage recently', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [pendingKit('kit-1', 'KIT0001', null, 10)],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(/result-set-1.*400h.*leaving it unacknowledged/),
          )
        })

        it('should acknowledge on the kit stage clock rather than the result set age', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [pendingKit('kit-1', 'KIT0001', null, 380)],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[STUCK-ACK\] Report of kit KIT0001 \(result set result-set-1\) of hospital '123' is still pending after 380h/,
            ),
          )
        })

        it('should ignore an invalid stage-updated-at and use created-at', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1', 400)],
            included: [
              {
                id: 'kit-1',
                type: 'kits',
                attributes: {
                  code: 'KIT0001',
                  'current-stage': 'generating-report',
                  'stage-updated-at': 'not-a-date',
                },
              },
            ],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
        })

        it('should never acknowledge a result set with no created-at even when its kit is old', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [
              {
                id: 'result-set-1',
                type: 'result-sets',
                attributes: {},
                relationships: { kit: { data: { type: 'kits', id: 'kit-1' } } },
              },
            ],
            included: [pendingKit('kit-1', 'KIT0001', null, 400)],
          })
          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
          expect(warnSpy).not.toHaveBeenCalled()
        })

        it('should never acknowledge a stuck kit whose result set has no attributes', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [
              {
                id: 'result-set-1',
                type: 'result-sets',
                relationships: { kit: { data: { type: 'kits', id: 'kit-1' } } },
              },
            ],
            included: [pendingKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([])
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()
        })

        it('should warn at most once a day even after acknowledging one of the kit result sets', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital
            .mockResolvedValueOnce({
              data: [
                resultSet('result-set-1', 'kit-1', 240),
                resultSet('result-set-2', 'kit-1', 240),
              ],
              included: [pendingKit('kit-1', 'KIT0001')],
            })
            .mockResolvedValueOnce({
              data: [
                resultSet('result-set-1', 'kit-1', 400),
                resultSet('result-set-2', 'kit-1', 240),
              ],
              included: [pendingKit('kit-1', 'KIT0001')],
            })
          const leavingUnacknowledgedWarns = () =>
            warnSpy.mock.calls.filter(([message]) =>
              /still pending .*leaving it unacknowledged/.test(String(message)),
            )

          await service.getBatchResults(payload, metadata)
          expect(leavingUnacknowledgedWarns()).toHaveLength(1)

          await service.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[STUCK-ACK\] Report of kit KIT0001 \(result set result-set-1\).*400h.*acknowledged it without delivering a result/,
            ),
          )
          expect(leavingUnacknowledgedWarns()).toHaveLength(1)
        })

        it('should use the configured ack threshold', async () => {
          configServiceMock.getOrThrow.mockImplementation((key: string) =>
            key === 'processors.results.stuckKitAckHours' ? 100 : 36,
          )
          const configuredService = await createService()
          apiServiceMock.getUnacknowledgedResultSetsForHospital
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1', 110)],
              included: [pendingKit('kit-1', 'KIT0001')],
            })
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1', 90)],
              included: [pendingKit('kit-1', 'KIT0001')],
            })

          await configuredService.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledTimes(1)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )

          await configuredService.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledTimes(1)
        })

        it('should raise an ack threshold that leaves no room for a stuck warning', async () => {
          configServiceMock.getOrThrow.mockImplementation((key: string) =>
            key === 'processors.results.stuckKitAckHours' ? 30 : 36,
          )
          const clampedService = await createService()
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringMatching(
              /WISDOM_PANEL_STUCK_KIT_ACK_HOURS is 30h.*WISDOM_PANEL_STUCK_KIT_HOURS \(36h\).*using 60h/,
            ),
          )
          apiServiceMock.getUnacknowledgedResultSetsForHospital
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1', 50)],
              included: [pendingKit('kit-1', 'KIT0001')],
            })
            .mockResolvedValueOnce({
              data: [resultSet('result-set-1', 'kit-1', 61)],
              included: [pendingKit('kit-1', 'KIT0001')],
            })

          await clampedService.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).not.toHaveBeenCalled()

          await clampedService.getBatchResults(payload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1'],
            metadata.providerConfiguration,
          )
        })

        it('should deliver a kit with several result sets once and acknowledge all of them', async () => {
          apiServiceMock.getUnacknowledgedResultSetsForHospital.mockResolvedValue({
            data: [resultSet('result-set-1', 'kit-1'), resultSet('result-set-2', 'kit-1')],
            included: [readyKit('kit-1', 'KIT0001')],
          })
          const response: BatchResultsResponse = await service.getBatchResults(payload, metadata)
          expect(response.results).toEqual([{ id: 'result-set-1' }])
          expect(apiServiceMock.getSimplifiedResultSets).toHaveBeenCalledTimes(1)
          expect(apiServiceMock.getReportPdfBase64).toHaveBeenCalledTimes(1)

          await service.acknowledgeResult({ id: 'result-set-1' } as IdPayload, metadata)
          expect(apiServiceMock.acknowledgeResultSets).toHaveBeenCalledWith(
            ['result-set-1', 'result-set-2'],
            metadata.providerConfiguration,
          )
        })
      })

      it('should still fail the batch when the result sets cannot be listed', async () => {
        apiServiceMock.getUnacknowledgedResultSetsForHospital.mockRejectedValue(
          new Error('[HTTP 503] Failed to GET https://api.example.com/api/v1/result-sets'),
        )
        await expect(service.getBatchResults(payload, metadata)).rejects.toThrow(
          /^Failed to get batch results: /,
        )
      })
    })
  })
})
