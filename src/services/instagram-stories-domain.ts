import { runtimeExcludedBusinessIds } from '../runtime/business-runtime-exclusions.js'

export function hasStoryConnection(config: any) {
  return !!(config?.enabled && config.accessToken && config.instagramAccountId &&
    (!config.tokenExpiresAt || new Date(config.tokenExpiresAt).getTime() > Date.now()))
}

export function instagramPublicationWorkerScope(businessIds: readonly string[] | undefined, storiesEnabled: boolean) {
  const reels = { publicationType: 'REEL', ...(businessIds ? { businessId: { in: businessIds } } : {}) }
  const original = storiesEnabled ? { OR: [reels, { publicationType: 'STORY' }] } : reels
  const excluded = runtimeExcludedBusinessIds()
  return excluded.length ? { AND: [original, { businessId: { notIn: excluded } }] } : original
}
