import { randomUUID } from 'node:crypto'
import { runtimeBusinessAllowed } from '../runtime/business-runtime-exclusions.js'
import { hasStoryConnection, instagramPublicationWorkerScope } from './instagram-stories-domain.js'
import { prisma } from '../config/prisma.js'
import { InstagramApi, InstagramApiRequestError } from '../integrations/instagram-api.js'
import type { InstagramPublicationStatus } from './instagram-automation-domain.js'
import { publishInstagramPublicationChanged } from './crm-realtime-events.js'

export type InstagramPublicationJob = {
  publicationType?: 'REEL' | 'STORY'
  mediaKind?: 'IMAGE' | 'VIDEO'
  deliveryMode?: 'AUTO' | 'MANUAL'
  id: string
  businessId: string
  status: InstagramPublicationStatus
  videoObjectPath: string
  videoMimeType: string
  videoSizeBytes: number
  caption: string
  shareToFeed: boolean
  metaContainerId: string | null
  metaMediaId?: string | null
  attempts: number
  maxAttempts: number
  availableAt: Date
  claimToken: string | null
  claimedUntil: Date | null
  lastError: string | null
  instagramAccountId: string | null
  accessToken: string | null
  destinationInstagramAccountId?: string | null
  destinationApiAccountId?: string | null
  scheduledAt?: Date | null
  revision?: number
}

export interface InstagramPublicationWorkerRepository {
  recoverExpiredAmbiguousPhases(now: Date): Promise<number>
  claimNext(input: { now: Date; leaseUntil: Date; claimToken: string }): Promise<InstagramPublicationJob | null>
  prepareDispatch(input: { businessId: string; id: string; claimToken: string; leaseMs: number }): Promise<{ instagramAccountId: string; accessToken: string } | null>
  transition(input: {
    id: string
    claimToken: string
    from: InstagramPublicationStatus
    to: InstagramPublicationStatus
    patch: Partial<InstagramPublicationJob> & { publishedAt?: Date | null }
    keepLease?: boolean
  }): Promise<boolean>
}

export interface InstagramPublicationVideoUrlProvider {
  createTemporaryHttpsUrl(input: {
    businessId: string
    objectPath: string
    mimeType: string
    sizeBytes: number
  }): Promise<string>
}

export interface InstagramPublicationApi {
  getStoryAccountType?(input: { accountId: string; accessToken: string }): Promise<{ accountType: string }>
  createStoryContainer?(input: { accountId: string; accessToken: string; mediaUrl: string; mediaKind: 'IMAGE' | 'VIDEO' }): Promise<{ containerId: string }>
  createReelContainer(input: { accountId: string; accessToken: string; videoUrl: string; caption: string; shareToFeed: boolean }): Promise<{ containerId: string }>
  getContainerStatus(input: { containerId: string; accessToken: string }): Promise<{ statusCode: string }>
  publishContainer(input: { accountId: string; accessToken: string; containerId: string }): Promise<{ mediaId: string }>
}

export type InstagramPublicationWorkerResult =
  | { outcome: 'idle' }
  | { outcome: 'processed'; publicationId: string; status: InstagramPublicationStatus }
  | { outcome: 'lost-lease'; publicationId: string }

const DEFAULT_LEASE_MS = 60_000
const STATUS_POLL_DELAY_MS = 60_000
const MAX_BACKOFF_MS = 30 * 60_000

export class InstagramPublicationWorker {
  private readonly repository: InstagramPublicationWorkerRepository
  private readonly api: InstagramPublicationApi
  private readonly videoUrls: InstagramPublicationVideoUrlProvider
  private readonly clock: { now(): Date }
  private readonly randomToken: () => string
  private readonly storiesEnabled: boolean
  private readonly leaseMs: number
  private readonly onStatusChanged: (input: { businessId: string; publicationId: string; status: InstagramPublicationStatus; updatedAt: string }) => void

  constructor(input: {
    storiesEnabled?: boolean
    repository?: InstagramPublicationWorkerRepository
    api?: InstagramPublicationApi
    videoUrls: InstagramPublicationVideoUrlProvider
    clock?: { now(): Date }
    randomToken?: () => string
    leaseMs?: number
    onStatusChanged?: (input: { businessId: string; publicationId: string; status: InstagramPublicationStatus; updatedAt: string }) => void
  }) {
    this.storiesEnabled = input.storiesEnabled === true
    this.repository = input.repository ?? new PrismaInstagramPublicationWorkerRepository(undefined, undefined, () => this.clock.now(), this.storiesEnabled)
    this.api = input.api ?? new InstagramApi()
    this.videoUrls = input.videoUrls
    this.clock = input.clock ?? { now: () => new Date() }
    this.randomToken = input.randomToken ?? randomUUID
    this.leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS
    this.onStatusChanged = input.onStatusChanged ?? publishInstagramPublicationChanged
  }

  async runOnce(): Promise<InstagramPublicationWorkerResult> {
    await this.repository.recoverExpiredAmbiguousPhases(this.clock.now())
    const now = this.clock.now()
    const claimToken = this.randomToken()
    const job = await this.repository.claimNext({
      now,
      leaseUntil: new Date(now.getTime() + this.leaseMs),
      claimToken
    })
    if (!job || job.deliveryMode === 'MANUAL' || (job.publicationType === 'STORY' && !this.storiesEnabled)) return { outcome: 'idle' }
    if (!job.destinationInstagramAccountId || !job.destinationApiAccountId || !await this.prepare(job, claimToken)) {
      return this.settle(job, claimToken, job.status, 'FAILED', {
        lastError: 'La cuenta destinataria o el archivo no se puede verificar. Revisión manual requerida.'
      })
    }
    if (job.status === 'READY' || job.status === 'SCHEDULED' || job.status === 'CREATING_CONTAINER') return this.createContainer(job, claimToken)
    if (job.status === 'PUBLISHING') return this.publishPrepared(job, claimToken)
    return this.pollAndPublish(job, claimToken)
  }

  private async createContainer(job: InstagramPublicationJob, claimToken: string): Promise<InstagramPublicationWorkerResult> {
    let videoUrl: string
    try {
      videoUrl = await this.videoUrls.createTemporaryHttpsUrl({
        businessId: job.businessId,
        objectPath: job.videoObjectPath,
        mimeType: job.videoMimeType,
        sizeBytes: job.videoSizeBytes
      })
      if (new URL(videoUrl).protocol !== 'https:') throw new Error('La URL temporal del video debe usar HTTPS.')
    } catch (error) {
      return this.retryOrFail(job, claimToken, 'READY', error)
    }

    if (!await this.repository.transition({
      id: job.id, claimToken, from: job.status, to: 'CREATING_CONTAINER', keepLease: true,
      patch: { attempts: job.attempts + 1, lastError: null }
    })) return { outcome: 'lost-lease', publicationId: job.id }
    this.notifyStatus(job, 'CREATING_CONTAINER')

    if (!await this.prepare(job, claimToken)) return this.settle(job, claimToken, 'CREATING_CONTAINER', 'FAILED', { lastError: 'La cuenta destinataria cambió antes del envío.' })
    try {
      const created = job.publicationType === 'STORY'
        ? await this.api.createStoryContainer!({ accountId: job.instagramAccountId!, accessToken: job.accessToken!, mediaUrl: videoUrl, mediaKind: job.mediaKind! })
        : await this.api.createReelContainer({ accountId: job.instagramAccountId!, accessToken: job.accessToken!, videoUrl, caption: job.caption, shareToFeed: job.shareToFeed })
      return this.settle(job, claimToken, 'CREATING_CONTAINER', 'PROCESSING', {
        metaContainerId: created.containerId,
        attempts: 0,
        availableAt: this.clock.now(),
        lastError: null
      })
    } catch (error) {
      if (isAmbiguousExternalPost(error)) {
        return this.settle(job, claimToken, 'CREATING_CONTAINER', 'UNKNOWN', { lastError: errorMessage(error) })
      }
      return this.retryOrFail({ ...job, attempts: job.attempts + 1 }, claimToken, 'CREATING_CONTAINER', error, true)
    }
  }

  private async pollAndPublish(job: InstagramPublicationJob, claimToken: string): Promise<InstagramPublicationWorkerResult> {
    if (!job.metaContainerId) {
      return this.settle(job, claimToken, 'PROCESSING', 'FAILED', { lastError: 'Falta el identificador del contenedor de Instagram.' })
    }
    let statusCode: string
    try {
      statusCode = (await this.api.getContainerStatus({ containerId: job.metaContainerId, accessToken: job.accessToken! })).statusCode
    } catch (error) {
      return this.retryOrFail(job, claimToken, 'PROCESSING', error)
    }

    if (statusCode === 'IN_PROGRESS') {
      return this.settle(job, claimToken, 'PROCESSING', 'PROCESSING', {
        availableAt: new Date(this.clock.now().getTime() + STATUS_POLL_DELAY_MS), lastError: null
      })
    }
    if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
      return this.settle(job, claimToken, 'PROCESSING', 'FAILED', { lastError: `Instagram informó estado ${statusCode}.` })
    }
    if (statusCode === 'PUBLISHED') {
      return this.settle(job, claimToken, 'PROCESSING', 'UNKNOWN', {
        lastError: 'Instagram informó PUBLISHED sin devolver un mediaId verificable.'
      })
    }
    if (statusCode !== 'FINISHED') {
      return this.settle(job, claimToken, 'PROCESSING', 'FAILED', { lastError: `Estado de contenedor desconocido: ${statusCode}.` })
    }

    if (!await this.repository.transition({
      id: job.id, claimToken, from: 'PROCESSING', to: 'PUBLISHING', keepLease: true,
      patch: { attempts: job.attempts + 1, lastError: null }
    })) return { outcome: 'lost-lease', publicationId: job.id }
    this.notifyStatus(job, 'PUBLISHING')

    return this.publishPrepared({ ...job, status: 'PUBLISHING', attempts: job.attempts + 1 }, claimToken, true)
  }

  private async publishPrepared(
    job: InstagramPublicationJob,
    claimToken: string,
    attemptAlreadyRecorded = false
  ): Promise<InstagramPublicationWorkerResult> {
    if (!job.metaContainerId) {
      return this.settle(job, claimToken, 'PUBLISHING', 'FAILED', { lastError: 'Falta el identificador del contenedor de Instagram.' })
    }
    const attempts = attemptAlreadyRecorded ? job.attempts : job.attempts + 1
    if (!attemptAlreadyRecorded && !await this.repository.transition({
      id: job.id, claimToken, from: 'PUBLISHING', to: 'PUBLISHING', keepLease: true,
      patch: { attempts, lastError: null }
    })) return { outcome: 'lost-lease', publicationId: job.id }
    if (!attemptAlreadyRecorded) this.notifyStatus(job, 'PUBLISHING')
    if (!await this.prepare(job, claimToken)) return this.settle(job, claimToken, 'PUBLISHING', 'FAILED', { lastError: 'La cuenta destinataria cambió antes del envío.' })
    try {
      const published = await this.api.publishContainer({
        accountId: job.instagramAccountId!, accessToken: job.accessToken!, containerId: job.metaContainerId
      })
      return this.settle(job, claimToken, 'PUBLISHING', 'PUBLISHED', {
        metaMediaId: published.mediaId,
        publishedAt: this.clock.now(),
        attempts,
        lastError: null
      })
    } catch (error) {
      if (isAmbiguousExternalPost(error)) {
        return this.settle(job, claimToken, 'PUBLISHING', 'UNKNOWN', { attempts, lastError: errorMessage(error) })
      }
      return this.retryOrFail({ ...job, attempts }, claimToken, 'PUBLISHING', error, true)
    }
  }

  private retryOrFail(
    job: InstagramPublicationJob,
    claimToken: string,
    from: InstagramPublicationStatus,
    error: unknown,
    attemptAlreadyRecorded = false
  ) {
    const attempts = job.attempts + (attemptAlreadyRecorded ? 0 : 1)
    const retryable = !(error instanceof InstagramApiRequestError) || error.transient
    const exhausted = attempts >= job.maxAttempts
    return this.settle(job, claimToken, from, retryable && !exhausted ? from : 'FAILED', {
      attempts,
      availableAt: new Date(this.clock.now().getTime() + backoffMs(attempts)),
      lastError: errorMessage(error)
    })
  }

  private async prepare(job: InstagramPublicationJob, claimToken: string) {
    const credentials = await this.repository.prepareDispatch({ businessId: job.businessId, id: job.id, claimToken, leaseMs: this.leaseMs })
    if (!credentials) return false
    job.instagramAccountId = credentials.instagramAccountId
    job.accessToken = credentials.accessToken
    if (job.publicationType === 'STORY') {
      try {
        if (!this.api.createStoryContainer || !this.api.getStoryAccountType || (await this.api.getStoryAccountType({ accountId: job.instagramAccountId!, accessToken: job.accessToken! })).accountType !== 'BUSINESS') return false
        // The read can take time: refresh the lease and identity again before any POST.
        const fresh = await this.repository.prepareDispatch({ businessId: job.businessId, id: job.id, claimToken, leaseMs: this.leaseMs })
        if (!fresh || fresh.accessToken !== job.accessToken || fresh.instagramAccountId !== job.instagramAccountId) return false
      } catch { return false }
    }
    return true
  }

  private async settle(
    job: InstagramPublicationJob,
    claimToken: string,
    from: InstagramPublicationStatus,
    to: InstagramPublicationStatus,
    patch: Partial<InstagramPublicationJob> & { publishedAt?: Date | null }
  ): Promise<InstagramPublicationWorkerResult> {
    const updated = await this.repository.transition({ id: job.id, claimToken, from, to, patch })
    if (updated) this.notifyStatus(job, to)
    return updated
      ? { outcome: 'processed', publicationId: job.id, status: to }
      : { outcome: 'lost-lease', publicationId: job.id }
  }

  private notifyStatus(job: InstagramPublicationJob, status: InstagramPublicationStatus) {
    this.onStatusChanged({
      businessId: job.businessId,
      publicationId: job.id,
      status,
      updatedAt: this.clock.now().toISOString()
    })
  }
}

type PrismaLike = Record<string, any>

export class PrismaInstagramPublicationWorkerRepository implements InstagramPublicationWorkerRepository {
  constructor(
    private readonly client: PrismaLike = prisma as unknown as PrismaLike,
    private readonly businessIds?: readonly string[],
    private readonly clock: () => Date = () => new Date(),
    private readonly storiesEnabled = false
  ) {}

  async recoverExpiredAmbiguousPhases(now: Date) {
    const result = await this.client.instagramPublication.updateMany({
      where: {
        ...instagramPublicationWorkerScope(this.businessIds, this.storiesEnabled),
        status: { in: ['CREATING_CONTAINER', 'PUBLISHING'] }, claimedUntil: { lte: now }
      },
      data: {
        status: 'UNKNOWN', claimToken: null, claimedUntil: null,
        lastError: 'Lease vencido durante una operación externa ambigua.'
      }
    })
    return result.count
  }

  async claimNext(input: { now: Date; leaseUntil: Date; claimToken: string }) {
    return this.client.$transaction(async (tx: PrismaLike) => {
      const candidate = await tx.instagramPublication.findFirst({
        where: {
          ...instagramPublicationWorkerScope(this.businessIds, this.storiesEnabled),
          deliveryMode: 'AUTO',
          status: { in: ['SCHEDULED', 'READY', 'CREATING_CONTAINER', 'PROCESSING', 'PUBLISHING'] },
          availableAt: { lte: input.now },
          videoDeletedAt: null, videoDeleteRequestedAt: null,
          AND: [{ OR: [{ scheduledAt: null }, { scheduledAt: { lte: input.now } }] },
            { OR: [{ claimedUntil: null }, { claimedUntil: { lte: input.now } }] }]
        },
        orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, businessId: true, publicationType: true, status: true, revision: true }
      })
      if (!candidate) return null
      const now = this.clock()
      const claimed = await tx.instagramPublication.updateMany({
        where: {
          ...instagramPublicationWorkerScope(this.businessIds, this.storiesEnabled),
          id: candidate.id, businessId: candidate.businessId, status: candidate.status, revision: candidate.revision, deliveryMode: 'AUTO',
          availableAt: { lte: now }, videoDeletedAt: null, videoDeleteRequestedAt: null,
          AND: [{ OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }] },
            { OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }] }]
        },
        data: { claimToken: input.claimToken, claimedUntil: new Date(+now + (+input.leaseUntil - +input.now)) }
      })
      if (claimed.count !== 1) return null
      const row = await tx.instagramPublication.findUnique({
        where: { id: candidate.id },
        include: { business: { select: { instagramConfig: true } } }
      })
      return row ? mapJob(row) : null
    })
  }

  async transition(input: Parameters<InstagramPublicationWorkerRepository['transition']>[0]) {
    const data: Record<string, unknown> = { ...input.patch, status: input.to }
    if (!input.keepLease) Object.assign(data, { claimToken: null, claimedUntil: null })
    const result = await this.client.instagramPublication.updateMany({
      where: { id: input.id, claimToken: input.claimToken, status: input.from, claimedUntil: { gt: this.clock() } },
      data
    })
    return result.count === 1
  }

  async prepareDispatch(input: Parameters<InstagramPublicationWorkerRepository['prepareDispatch']>[0]) {
    if (!runtimeBusinessAllowed(input.businessId)) return null
    return this.client.$transaction(async (tx: PrismaLike) => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessInstagramConfig" WHERE "businessId"=$1 FOR UPDATE', input.businessId)
      await tx.$queryRawUnsafe('SELECT "id" FROM "InstagramPublication" WHERE "businessId"=$1 AND "id"=$2 FOR UPDATE', input.businessId, input.id)
      const config = await tx.businessInstagramConfig.findUnique({ where: { businessId: input.businessId } })
      const row = await tx.instagramPublication.findFirst({ where: { businessId: input.businessId, id: input.id } })
      const now = this.clock()
      if (!row || (row.publicationType === 'STORY' && !this.storiesEnabled) || row.deliveryMode === 'MANUAL' || (row.publicationType === 'STORY' && !hasStoryConnection(config)) || !config?.enabled || !config.accessToken || !row.destinationInstagramAccountId || !row.destinationApiAccountId ||
        row.destinationInstagramAccountId !== config.instagramAccountId || row.destinationApiAccountId !== (config.apiAccountId || config.instagramAccountId) ||
        row.videoDeletedAt || row.videoDeleteRequestedAt || !['SCHEDULED', 'READY', 'CREATING_CONTAINER', 'PROCESSING', 'PUBLISHING'].includes(row.status)) return null
      const renewed = await tx.instagramPublication.updateMany({
        where: { businessId: input.businessId, id: input.id, status: row.status, revision: row.revision,
          claimToken: input.claimToken, claimedUntil: { gt: now }, videoDeletedAt: null, videoDeleteRequestedAt: null,
          availableAt: { lte: now }, OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }] },
        data: { claimedUntil: new Date(+now + input.leaseMs) }
      })
      return renewed.count === 1 ? { instagramAccountId: row.destinationApiAccountId, accessToken: config.accessToken } : null
    })
  }
}

function mapJob(row: any): InstagramPublicationJob {
  const config = row.business?.instagramConfig
  return {
    publicationType: row.publicationType ?? 'REEL', mediaKind: row.mediaKind ?? 'VIDEO', deliveryMode: row.deliveryMode ?? 'AUTO',
    id: row.id,
    businessId: row.businessId,
    status: row.status,
    videoObjectPath: row.videoObjectPath,
    videoMimeType: row.videoMimeType,
    videoSizeBytes: row.videoSizeBytes,
    caption: row.caption,
    shareToFeed: row.shareToFeed,
    metaContainerId: row.metaContainerId,
    metaMediaId: row.metaMediaId,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    availableAt: row.availableAt,
    claimToken: row.claimToken,
    claimedUntil: row.claimedUntil,
    lastError: row.lastError,
    instagramAccountId: config?.enabled ? (config.apiAccountId ?? config.instagramAccountId) : null,
    accessToken: config?.enabled ? config.accessToken : null,
    destinationInstagramAccountId: row.destinationInstagramAccountId ?? null,
    destinationApiAccountId: row.destinationApiAccountId ?? null,
    scheduledAt: row.scheduledAt ?? null,
    revision: row.revision ?? 0
  }
}

function isAmbiguousExternalPost(error: unknown) {
  return error instanceof InstagramApiRequestError && error.ambiguous
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Error desconocido al publicar en Instagram.'
}

function backoffMs(attempts: number) {
  return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.max(0, attempts - 1))
}
