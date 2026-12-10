import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import {
  Attachment,
  BaseProviderService,
  BatchResultsResponse,
  Breed,
  calculateHash,
  CreateOrderPayload,
  Device,
  FileUtils,
  IdPayload,
  IntegrationTestResponse,
  isNullOrUndefinedOrEmpty,
  NullPayloadPayload,
  Order,
  OrderCreatedResponse,
  OrderStatus,
  OrderTestPayload,
  ReferenceDataResponse,
  Result,
  Service,
  ServiceCodePayload,
  Sex,
  Species,
} from '@nominal-systems/dmi-engine-common'
import { WisdomPanelMessageData } from '../interfaces/wisdom-panel-message-data.interface'
import { WisdomPanelApiService } from '../wisdom-panel-api/wisdom-panel-api.service'
import { WisdomPanelMapper } from '../providers/wisdom-panel-mapper'
import { isReportReady, petMatchesCreatePetPayload } from '../common/mapper-utils'
import { WisdomPanelCreatePetPayload } from '../interfaces/wisdom-panel-api-payloads.interface'
import {
  WisdomPanelKitItem,
  WisdomPanelKitsResponse,
  WisdomPanelPetResponse,
  WisdomPanelPetItem,
  WisdomPanelResultSetItem,
  WisdomPanelResultSetsResponse,
} from '../interfaces/wisdom-panel-api-responses.interface'
import { ConfigService } from '@nestjs/config'
import { WisdomApiException } from '../exceptions/wisdom-api.exception'
import {
  FEATURE_FLAG_PROVIDER,
  WISDOM_PANEL_ACTIVATED_KIT_RECOVERY,
  type FeatureFlagProvider,
} from '../feature-flags/feature-flag.interface'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

@Injectable()
export class WisdomPanelService extends BaseProviderService<WisdomPanelMessageData> {
  private readonly logger: Logger = new Logger(WisdomPanelService.name)
  // Kit id → when it was last reported as stuck, so a stuck kit warns at most once a day.
  private readonly stuckKitWarnedAt = new Map<string, number>()
  // Delivered result set id → the other unacknowledged result sets of the same kit.
  private readonly duplicateResultSetIds = new Map<string, string[]>()
  // Read once, so a missing setting fails at startup rather than every hospital's batch.
  private readonly stuckKitHours: number
  private readonly stuckKitAckHours: number

  constructor(
    private readonly configService: ConfigService,
    private readonly wisdomPanelApiService: WisdomPanelApiService,
    private readonly wisdomPanelMapper: WisdomPanelMapper,
    @Optional()
    @Inject(FEATURE_FLAG_PROVIDER)
    private readonly featureFlags?: FeatureFlagProvider,
  ) {
    super()
    this.stuckKitHours = this.configService.getOrThrow<number>('processors.results.stuckKitHours')
    const configuredAckHours = this.configService.getOrThrow<number>(
      'processors.results.stuckKitAckHours',
    )
    // Leave room for at least one daily stuck warning before the same kit is acknowledged.
    this.stuckKitAckHours = configuredAckHours
    if (configuredAckHours > 0 && configuredAckHours < this.stuckKitHours + 24) {
      this.stuckKitAckHours = this.stuckKitHours + 24
      this.logger.warn(
        `WISDOM_PANEL_STUCK_KIT_ACK_HOURS is ${configuredAckHours}h, below WISDOM_PANEL_STUCK_KIT_HOURS (${this.stuckKitHours}h) + 24h, using ${this.stuckKitAckHours}h so a kit is reported as stuck before it is acknowledged`,
      )
    }
  }

  async testAuth(payload: NullPayloadPayload, metadata: any): Promise<IntegrationTestResponse> {
    try {
      await this.wisdomPanelApiService.testAuth(metadata.providerConfiguration)
      return {
        success: true,
        message: 'Successfully authenticated with Wisdom Panel API',
      }
    } catch (error) {
      return {
        success: false,
        message: error.message,
      }
    }
  }

  async createOrder(
    payload: CreateOrderPayload,
    metadata: WisdomPanelMessageData,
  ): Promise<OrderCreatedResponse> {
    let createPetPayload: WisdomPanelCreatePetPayload | undefined
    try {
      createPetPayload = this.wisdomPanelMapper.mapCreateOrderPayload(payload, metadata)
      const response: WisdomPanelPetResponse = await this.wisdomPanelApiService.createPet(
        createPetPayload,
        metadata.providerConfiguration,
      )

      return {
        externalId: response.data.kit.id,
        requisitionId: response.data.kit.code,
        status: OrderStatus.SUBMITTED,
        manifest: {
          contentType: 'application/pdf',
          data: response.data.requisition_form,
        },
      }
    } catch (err) {
      if (createPetPayload !== undefined && (err.statusCode ?? err.status) === 422) {
        const recoveryEnabled =
          this.featureFlags?.isEnabled(WISDOM_PANEL_ACTIVATED_KIT_RECOVERY, {
            clinicId: metadata.integrationOptions.hospitalNumber,
            integrationId: metadata.integrationId,
          }) ?? false

        if (recoveryEnabled) {
          return await this.recoverOrderFrom422(createPetPayload, metadata, err)
        }
      }
      throw new WisdomApiException('Failed to create order', err.statusCode ?? err.status, err)
    }
  }

  private async recoverOrderFrom422(
    createPetPayload: WisdomPanelCreatePetPayload,
    metadata: WisdomPanelMessageData,
    originalError: any,
  ): Promise<OrderCreatedResponse> {
    const kitCode: string = createPetPayload.data.code
    let kitsResponse: WisdomPanelKitsResponse
    try {
      kitsResponse = await this.wisdomPanelApiService.getKits(
        { code: kitCode, hospital_number: metadata.integrationOptions.hospitalNumber },
        { include: 'pet,pet.owner' },
        metadata.providerConfiguration,
      )
    } catch (lookupErr) {
      this.logger.warn(
        `[RECOVERY] Kit lookup failed for kit code '${kitCode}' after 422: ${lookupErr.message}`,
      )
      throw new WisdomApiException('Failed to create order', 422, originalError)
    }

    const kit = kitsResponse?.data?.find((kit) => kit.attributes.activated)
    if (kit === undefined) {
      this.logger.warn(`[RECOVERY] No activated kit found for kit code '${kitCode}' after 422`)
      throw new WisdomApiException('Failed to create order', 422, originalError)
    }

    const pet = kitsResponse.included.find((include): include is WisdomPanelPetItem => {
      return include.type === 'pets' && include.id === kit.relationships?.pet?.data?.id
    })

    if (pet !== undefined && petMatchesCreatePetPayload(pet, createPetPayload)) {
      const manifest = await this.fetchRecoveredManifest(createPetPayload, metadata, originalError)
      this.logger.warn(
        `[RECOVERY] Recovered order for kit code '${kitCode}' (kit id: ${kit.id}): ` +
          `existing activation matches submitted pet '${pet.attributes.name}'` +
          `${manifest === null ? ' (requisition form unavailable)' : ''}`,
      )
      return {
        externalId: kit.id,
        requisitionId: kit.attributes.code,
        status: OrderStatus.SUBMITTED,
        manifest,
      }
    }

    this.logger.warn(
      `[RECOVERY] Kit code '${kitCode}' is activated for a different pet ` +
        `('${pet?.attributes.name ?? 'unknown'}'), not recovering`,
    )
    throw new WisdomApiException(
      `Kit '${kitCode}' is already activated for pet '${pet?.attributes.name ?? 'unknown'}'`,
      422,
      originalError,
    )
  }

  /**
   * Fetches the requisition form of an already-activated kit. Wisdom Panel only returns it when the
   * `voyager_pet_id` matches the pet on record, so a 422 means the kit belongs to another patient.
   */
  private async fetchRecoveredManifest(
    createPetPayload: WisdomPanelCreatePetPayload,
    metadata: WisdomPanelMessageData,
    originalError: any,
  ): Promise<Attachment | null> {
    const kitCode: string = createPetPayload.data.code
    const voyagerPetId: string = createPetPayload.data.voyager_pet_id

    if (isNullOrUndefinedOrEmpty(voyagerPetId)) {
      this.logger.warn(
        `[RECOVERY] Cannot verify the activation of kit '${kitCode}': the order carries no patient id`,
      )
      throw new WisdomApiException('Failed to create order', 422, originalError)
    }

    let response: WisdomPanelPetResponse
    try {
      response = await this.wisdomPanelApiService.getPet(
        kitCode,
        voyagerPetId,
        metadata.providerConfiguration,
      )
    } catch (err) {
      if ((err.statusCode ?? err.status) === 422) {
        this.logger.warn(
          `[RECOVERY] Kit '${kitCode}' is not activated for patient '${voyagerPetId}', not recovering`,
        )
        throw new WisdomApiException(
          `Kit '${kitCode}' is activated for a different patient than the one submitted`,
          422,
          originalError,
        )
      }
      this.logger.warn(
        `[RECOVERY] Could not retrieve the requisition form for kit '${kitCode}': ${err.message}`,
      )
      return null
    }

    const requisitionForm = response?.data?.requisition_form
    if (isNullOrUndefinedOrEmpty(requisitionForm)) {
      this.logger.warn(`[RECOVERY] Wisdom Panel returned no requisition form for kit '${kitCode}'`)
      return null
    }

    return {
      contentType: 'application/pdf',
      data: requisitionForm,
    }
  }

  async getBatchOrders(
    payload: NullPayloadPayload,
    metadata: WisdomPanelMessageData,
  ): Promise<Order[]> {
    const orders: Order[] = []
    try {
      const response: WisdomPanelKitsResponse =
        await this.wisdomPanelApiService.getUnacknowledgedKitsForHospital(
          metadata.integrationOptions.hospitalNumber,
          metadata.providerConfiguration,
        )
      this.logger.debug(
        `Found ${response.data.length} kit${response.data.length === 1 ? '' : 's'} for hospital '${metadata.integrationOptions.hospitalNumber}'`,
      )
      for (const kit of response.data) {
        const pet = response.included.find((include): include is WisdomPanelPetItem => {
          return include.type === 'pets' && include.id === kit.relationships?.pet?.data?.id
        })

        if (pet === undefined) {
          this.logger.warn(`Pet not found for kit ${kit.id}`)
          continue
        }

        const order: Order = this.wisdomPanelMapper.mapWisdomPanelKit(kit, pet)
        orders.push(order)
        this.logger.debug(`Found kit ${order.externalId} (kit code: ${kit.attributes.code})`)
      }
    } catch (err) {
      throw new WisdomApiException('Failed to get batch orders', err.statusCode ?? err.status, err)
    }

    return orders
  }

  async getBatchResults(
    payload: NullPayloadPayload,
    metadata: WisdomPanelMessageData,
  ): Promise<BatchResultsResponse> {
    const batchResults: BatchResultsResponse = {
      results: [],
    }

    try {
      const response: WisdomPanelResultSetsResponse =
        await this.wisdomPanelApiService.getUnacknowledgedResultSetsForHospital(
          metadata.integrationOptions.hospitalNumber,
          metadata.providerConfiguration,
        )
      this.logger.debug(
        `Found ${response.data.length} result set${response.data.length === 1 ? '' : 's'} for hospital '${metadata.integrationOptions.hospitalNumber}'`,
      )
      for (const resultSet of response.data) {
        const kitId = resultSet.relationships.kit.data?.id
        const kit = response.included.find((include): include is WisdomPanelKitItem => {
          return include.type === 'kits' && include.id === kitId
        })
        if (kit === undefined) {
          this.logger.warn(`Kit not found for result set ${resultSet.id}`)
          continue
        }

        this.logger.debug(`Found result set ${resultSet.id} (kit code: ${kit.attributes.code})`)

        // Wisdom Panel lists a result set before its kit's report is generated (12 h since
        // 2026-09-22), and some kits never get there. Their results and PDF don't exist yet.
        if (!isReportReady(kit)) {
          // Only the stage seen in production is auto-acknowledged; any other not-ready stage waits.
          if (
            this.stuckKitAckHours > 0 &&
            kit.attributes['current-stage'] === 'generating-report'
          ) {
            const ackHours = this.ackHoursOf(resultSet, kit)
            if (ackHours >= this.stuckKitAckHours) {
              await this.acknowledgeStuckResultSet(resultSet, kit, ackHours, metadata)
              continue
            }
          }
          this.reportPending(resultSet, kit, metadata)
          continue
        }
        this.stuckKitWarnedAt.delete(kit.id)

        // A kit can have several result sets: deliver it once, acknowledge all of them.
        const firstResultSetId = this.firstResultSetIdOfKit(response.data, kit.id)
        if (firstResultSetId !== resultSet.id) {
          continue
        }

        // A result set that is not pushed here is never acknowledged, so it comes back on the next
        // poll without holding back the other results of the hospital.
        try {
          const result = await this.fetchResult(resultSet, kit, metadata)
          if (result !== undefined) {
            batchResults.results.push(result)
            this.trackDuplicateResultSets(result.id, response.data, kit.id)
          }
        } catch (error) {
          this.logger.error(
            `Failed to fetch result set ${resultSet.id} (kit code: ${kit.attributes.code}) of hospital '${metadata.integrationOptions.hospitalNumber}', leaving it unacknowledged: ${error.message}`,
            error.stack,
          )
        }
      }
    } catch (error) {
      throw new Error(`Failed to get batch results: ${error.message}`)
    }

    return batchResults
  }

  private reportPending(
    resultSet: WisdomPanelResultSetItem,
    kit: WisdomPanelKitItem,
    metadata: WisdomPanelMessageData,
  ): void {
    const hospitalNumber = metadata.integrationOptions.hospitalNumber
    const createdAt = Date.parse(resultSet.attributes?.['created-at'])
    const pendingHours = Number.isNaN(createdAt) ? 0 : (Date.now() - createdAt) / HOUR_MS
    const lastWarnedAt = this.stuckKitWarnedAt.get(kit.id)
    const warnedToday = lastWarnedAt !== undefined && Date.now() - lastWarnedAt < DAY_MS

    if (pendingHours < this.stuckKitHours || warnedToday) {
      this.logger.debug(
        `Report of kit ${kit.attributes.code} (result set ${resultSet.id}) of hospital '${hospitalNumber}' is pending (stage: ${kit.attributes['current-stage']}), leaving it unacknowledged`,
      )
      return
    }

    this.stuckKitWarnedAt.set(kit.id, Date.now())
    this.logger.warn(
      `Report of kit ${kit.attributes.code} (result set ${resultSet.id}) of hospital '${hospitalNumber}' is still pending after ${Math.floor(pendingHours)}h (stage: ${kit.attributes['current-stage']}, failure: ${kit.attributes['current-failure'] ?? 'none'}), leaving it unacknowledged`,
    )
  }

  // The ack clock restarts on a stage change, so a reprocessing kit is not acked on the old
  // result set's age.
  private ackHoursOf(resultSet: WisdomPanelResultSetItem, kit: WisdomPanelKitItem): number {
    const createdAt = Date.parse(resultSet.attributes?.['created-at'])
    if (Number.isNaN(createdAt)) {
      return 0
    }
    const stageUpdatedAt = Date.parse(kit.attributes['stage-updated-at'] ?? '')
    const stuckSince = Number.isNaN(stageUpdatedAt)
      ? createdAt
      : Math.max(createdAt, stageUpdatedAt)
    return (Date.now() - stuckSince) / HOUR_MS
  }

  /**
   * A kit whose report never becomes ready comes back on every poll forever, so after the ack
   * threshold its result set is acknowledged without delivering a result.
   */
  private async acknowledgeStuckResultSet(
    resultSet: WisdomPanelResultSetItem,
    kit: WisdomPanelKitItem,
    ackHours: number,
    metadata: WisdomPanelMessageData,
  ): Promise<void> {
    const hospitalNumber = metadata.integrationOptions.hospitalNumber
    const pending =
      `Report of kit ${kit.attributes.code} (result set ${resultSet.id}) of hospital '${hospitalNumber}' ` +
      `is still pending after ${Math.floor(ackHours)}h (stage: ${kit.attributes['current-stage']}, ` +
      `failure: ${kit.attributes['current-failure'] ?? 'none'})`

    if (this.configService.get('processors.results.dryRun')) {
      this.logger.warn(
        `[STUCK-ACK] ${pending}, it would be acknowledged without delivering a result`,
      )
      return
    }

    try {
      await this.wisdomPanelApiService.acknowledgeResultSets(
        [resultSet.id],
        metadata.providerConfiguration,
      )
    } catch (error) {
      this.logger.error(
        `[STUCK-ACK] Failed to acknowledge result set ${resultSet.id} (kit code: ${kit.attributes.code}) of hospital '${hospitalNumber}' without delivering a result: ${error.message}`,
        error.stack,
      )
      return
    }

    this.logger.warn(`[STUCK-ACK] ${pending}, acknowledged it without delivering a result`)
  }

  private firstResultSetIdOfKit(
    resultSets: WisdomPanelResultSetItem[],
    kitId: string,
  ): string | undefined {
    return resultSets.find((resultSet) => resultSet.relationships.kit.data?.id === kitId)?.id
  }

  private trackDuplicateResultSets(
    deliveredResultSetId: string,
    resultSets: WisdomPanelResultSetItem[],
    kitId: string,
  ): void {
    const duplicates = resultSets
      .filter((resultSet) => resultSet.relationships.kit.data?.id === kitId)
      .map((resultSet) => resultSet.id)
      .filter((id) => id !== deliveredResultSetId)
    if (duplicates.length > 0) {
      this.duplicateResultSetIds.set(deliveredResultSetId, duplicates)
    }
  }

  /**
   * Fetches and maps the result set of a report-ready kit. Returns `undefined` when its result data
   * or report PDF is missing nonetheless, so that it is left unacknowledged and retried on the next
   * poll.
   */
  private async fetchResult(
    resultSet: WisdomPanelResultSetItem,
    kit: WisdomPanelKitItem,
    metadata: WisdomPanelMessageData,
  ): Promise<Result | undefined> {
    // Get simplified results
    const simplifiedResults = await this.wisdomPanelApiService.getSimplifiedResultSets(
      kit.id,
      metadata.providerConfiguration,
    )
    if (simplifiedResults.data === undefined || simplifiedResults.data === null) {
      this.logger.warn(
        `Result set ${resultSet.id} (kit code: ${kit.attributes.code}) of hospital '${metadata.integrationOptions.hospitalNumber}' has no result data, leaving it unacknowledged: ${simplifiedResults.message}`,
      )
      return undefined
    }

    // Get PDF report (the kit is report-ready, so a 404 here is unexpected but transient)
    let base64PdfReport: string
    try {
      base64PdfReport = await this.wisdomPanelApiService.getReportPdfBase64(
        kit.id,
        metadata.providerConfiguration,
      )
    } catch (error) {
      if ((error.statusCode ?? error.status) === 404) {
        this.logger.warn(
          `Report PDF for result set ${resultSet.id} (kit code: ${kit.attributes.code}) of hospital '${metadata.integrationOptions.hospitalNumber}' is not available yet, leaving it unacknowledged`,
        )
        return undefined
      }
      throw error
    }

    if (this.configService.get('debug.wisdomApiResults')) {
      FileUtils.saveFile(
        `simplified-results-${kit.attributes.code}.json`,
        JSON.stringify(simplifiedResults.data, null, 2),
      )
    }

    return this.wisdomPanelMapper.mapWisdomPanelResult(
      resultSet,
      kit,
      simplifiedResults.data,
      base64PdfReport,
    )
  }

  async acknowledgeOrder(payload: IdPayload, metadata: WisdomPanelMessageData): Promise<void> {
    await this.wisdomPanelApiService.acknowledgeKits([payload.id], metadata.providerConfiguration)
  }

  async acknowledgeResult(payload: IdPayload, metadata: WisdomPanelMessageData): Promise<void> {
    const duplicates = this.duplicateResultSetIds.get(payload.id) ?? []
    await this.wisdomPanelApiService.acknowledgeResultSets(
      [payload.id, ...duplicates],
      metadata.providerConfiguration,
    )
    this.duplicateResultSetIds.delete(payload.id)
  }

  cancelOrder(payload: IdPayload, metadata: WisdomPanelMessageData): Promise<void> {
    throw new Error('Method not implemented')
  }

  cancelOrderTest(payload: OrderTestPayload, metadata: WisdomPanelMessageData): Promise<void> {
    throw new Error('Method not implemented')
  }

  createRequisitionId(payload: NullPayloadPayload, metadata: WisdomPanelMessageData): string {
    throw new Error('Method not implemented')
  }

  getOrder(payload: IdPayload, metadata: WisdomPanelMessageData): Promise<Order> {
    throw new Error('Method not implemented')
  }

  getOrderResult(payload: IdPayload, metadata: WisdomPanelMessageData): Promise<Result> {
    throw new Error('Method not implemented')
  }

  getServiceByCode(
    payload: ServiceCodePayload,
    metadata: WisdomPanelMessageData,
  ): Promise<Service> {
    throw new Error('Method not implemented')
  }

  async getServices(
    payload: NullPayloadPayload,
    metadata: WisdomPanelMessageData,
  ): Promise<Service[]> {
    const kits: WisdomPanelKitItem[] = await this.wisdomPanelApiService.getAvailableKits(
      metadata.providerConfiguration,
    )
    return kits.map((kit) => ({
      code: kit.attributes.code,
      name: kit.attributes['organization-identity'],
    }))
  }

  getSexes(): Promise<ReferenceDataResponse<Sex>> {
    const items: Sex[] = [
      {
        code: 'male',
        name: 'MALE',
      },
      {
        code: 'female',
        name: 'FEMALE',
      },
    ]

    return Promise.resolve({
      items,
      hash: calculateHash(items),
    })
  }

  getDevices(): Promise<Device[]> {
    return Promise.resolve([])
  }

  getSpecies(): Promise<ReferenceDataResponse<Species>> {
    const items: Species[] = [
      {
        code: 'dog',
        name: 'CANINE',
      },
      {
        code: 'cat',
        name: 'FELINE',
      },
    ]

    return Promise.resolve({
      items,
      hash: calculateHash(items),
    })
  }

  getBreeds(): Promise<ReferenceDataResponse<Breed>> {
    return Promise.resolve({
      items: [],
      hash: calculateHash([]),
    })
  }
}
