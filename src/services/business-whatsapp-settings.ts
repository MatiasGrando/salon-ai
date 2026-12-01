import { prisma } from '../config/prisma.js'
import { runtimeBusinessAllowed } from '../runtime/business-runtime-exclusions.js'
import { whatsappConfig } from '../config/whatsapp.js'
import { businessAccountAccessMessage, isBusinessAccountOperational, isBusinessAccountUnavailable } from './business-account-access.js'

export type WhatsAppCloudCredentials = {
  accessToken?: string
  phoneNumberId?: string
  businessAccountId?: string
  appId?: string
  apiVersion: string
  phoneNumberMode: string
}

type SendPurpose = 'CAMPAIGN' | 'REMINDER' | 'TEST' | 'BOT' | 'TEMPLATE'

export function sanitizeBusinessWhatsAppConfigForClient<T extends Record<string, unknown>>(config: T | null) {
  if (!config) return { config: null, hasAppSecret: false, hasPreviousAppSecret: false }
  const { appSecret, appSecretPrevious, appSecretPreviousValidUntil, ...safeConfig } = config
  return {
    config: safeConfig,
    hasAppSecret: typeof appSecret === 'string' && appSecret.trim().length > 0,
    hasPreviousAppSecret: typeof appSecretPrevious === 'string' && appSecretPrevious.trim().length > 0
      && appSecretPreviousValidUntil instanceof Date && appSecretPreviousValidUntil.getTime() >= Date.now()
  }
}

export async function getBusinessWhatsAppState(businessId: string) {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: {
      id: true,
      botEnabled: true,
      aiEnabled: true,
      accountStatus: true,
      whatsappConfig: true,
      featureSettings: true
    }
  })
  const config = business?.whatsappConfig ?? null
  const clientConfig = sanitizeBusinessWhatsAppConfigForClient(config)
  const settings = business?.featureSettings ?? null

  const hasBusinessCredentials = Boolean(config?.accessToken && config.phoneNumberId && config.wabaId)
  const hasEnvCredentials = Boolean(whatsappConfig.accessToken && whatsappConfig.phoneNumberId && whatsappConfig.businessAccountId)
  const usingInternalFallback = whatsappConfig.allowInternalFallback && !hasBusinessCredentials && hasEnvCredentials
  const storedConnectionStatus = config?.connectionStatus ?? 'NOT_CONNECTED'
  const connectionStatus = usingInternalFallback
    ? 'CONNECTED'
    : hasBusinessCredentials
    ? storedConnectionStatus
    : storedConnectionStatus === 'CONNECTED'
    ? 'CONNECTING'
    : storedConnectionStatus
  const mode = usingInternalFallback ? 'INTERNAL_TEST' : (config?.mode ?? 'CLIENT_OWNED')
  const billingOwner = usingInternalFallback ? 'SALON_AI' : (settings?.billingOwner ?? 'CLIENT')
  const realWhatsappEnabled = usingInternalFallback ? true : Boolean(settings?.realWhatsappEnabled)

  const baseReasons: string[] = []
  if (!business) baseReasons.push('No encontre el comercio.')
  if (business && isBusinessAccountUnavailable(business.accountStatus)) baseReasons.push(businessAccountAccessMessage(business.accountStatus))
  if (!hasBusinessCredentials && !usingInternalFallback) baseReasons.push('WhatsApp todavia no esta conectado.')
  if (connectionStatus !== 'CONNECTED') baseReasons.push(connectionStatusReason(connectionStatus))
  if (!realWhatsappEnabled) baseReasons.push('Los envios reales de WhatsApp estan desactivados para este comercio.')
  if (config?.lastError) baseReasons.push(config.lastError)

  const campaignsLocked = Boolean(settings?.campaignSendingLocked) || !settings?.campaignsEnabled
  const remindersLocked = Boolean(settings?.reminderSendingLocked) || !settings?.remindersEnabled
  const operationalReasons = [...baseReasons]
  if (business && !isBusinessAccountOperational(business.accountStatus)) operationalReasons.push(businessAccountAccessMessage(business.accountStatus))

  return {
    config: clientConfig.config,
    settings: {
      botEnabled: business?.botEnabled ?? settings?.botEnabled ?? true,
      aiEnabled: business?.aiEnabled ?? settings?.aiEnabled ?? true,
      campaignsEnabled: Boolean(settings?.campaignsEnabled),
      remindersEnabled: Boolean(settings?.remindersEnabled),
      realWhatsappEnabled,
      bookingV2Enabled: Boolean(settings?.bookingV2Enabled),
      billingOwner,
      campaignSendingLocked: campaignsLocked,
      reminderSendingLocked: remindersLocked
    },
    connection: {
      status: connectionStatus,
      mode,
      displayPhoneNumber: config?.displayPhoneNumber ?? null,
      wabaId: config?.wabaId ?? null,
      phoneNumberId: config?.phoneNumberId ?? null,
      connectedAt: config?.connectedAt ?? null,
      tokenExpiresAt: config?.tokenExpiresAt ?? null,
      lastError: config?.lastError ?? null,
      hasAppSecret: clientConfig.hasAppSecret,
      hasPreviousAppSecret: clientConfig.hasPreviousAppSecret,
      usingInternalFallback
    },
    gates: {
      canSendTests: baseReasons.length === 0,
      canCreateTemplates: baseReasons.length === 0,
      canSendCampaigns: operationalReasons.length === 0 && !campaignsLocked && billingOwner === 'CLIENT',
      canSendReminders: operationalReasons.length === 0 && !remindersLocked,
      canSendBotReplies: operationalReasons.length === 0 && (business?.botEnabled ?? settings?.botEnabled ?? true)
    },
    reasons: {
      base: baseReasons,
      bot: operationalReasons,
      campaigns: [
        ...operationalReasons,
        ...(!settings?.campaignsEnabled ? ['Las campanas estan desactivadas para este comercio.'] : []),
        ...(settings?.campaignSendingLocked ? ['Las campanas reales estan bloqueadas hasta completar la conexion de WhatsApp.'] : []),
        ...(billingOwner === 'SALON_AI' ? ['Las campanas masivas no pueden salir con la cuenta interna de Weex.'] : [])
      ],
      reminders: [
        ...operationalReasons,
        ...(!settings?.remindersEnabled ? ['Los recordatorios estan desactivados para este comercio.'] : []),
        ...(settings?.reminderSendingLocked ? ['Los recordatorios reales estan bloqueados hasta completar la conexion de WhatsApp.'] : [])
      ]
    }
  }
}

export async function resolveBusinessWhatsAppCredentials(
  businessId?: string | null,
  options: { allowInternalFallback?: boolean } = {}
): Promise<WhatsAppCloudCredentials> {
  const allowInternalFallback = options.allowInternalFallback ?? whatsappConfig.allowInternalFallback
  if (!businessId) return allowInternalFallback ? envCredentials() : emptyCredentials()
  const config = await prisma.businessWhatsAppConfig.findUnique({ where: { businessId } })
  if (config?.accessToken && config.phoneNumberId) {
    const appId = config.metaAppId ?? whatsappConfig.appId
    return {
      accessToken: config.accessToken,
      phoneNumberId: config.phoneNumberId,
      apiVersion: whatsappConfig.apiVersion,
      phoneNumberMode: whatsappConfig.phoneNumberMode,
      ...(config.wabaId ? { businessAccountId: config.wabaId } : {}),
      ...(appId ? { appId } : {})
    }
  }
  return allowInternalFallback ? envCredentials() : emptyCredentials()
}

export function resolveBusinessWhatsAppCredentialsFromState(
  state: Awaited<ReturnType<typeof getBusinessWhatsAppState>>
): WhatsAppCloudCredentials {
  if (state.connection.usingInternalFallback) return envCredentials()
  const config = state.config
  if (config?.accessToken && config.phoneNumberId && config.wabaId) {
    const appId = config.metaAppId ?? whatsappConfig.appId
    return {
      accessToken: config.accessToken,
      phoneNumberId: config.phoneNumberId,
      apiVersion: whatsappConfig.apiVersion,
      phoneNumberMode: whatsappConfig.phoneNumberMode,
      businessAccountId: config.wabaId,
      ...(appId ? { appId } : {})
    }
  }
  return whatsappConfig.allowInternalFallback ? envCredentials() : emptyCredentials()
}

export async function assertBusinessCanSendWhatsApp(businessId: string, purpose: SendPurpose) {
  const state = await getBusinessWhatsAppState(businessId)
  const reasons = purpose === 'CAMPAIGN'
    ? state.reasons.campaigns
    : purpose === 'REMINDER'
    ? state.reasons.reminders
    : purpose === 'BOT'
    ? state.reasons.bot
    : state.reasons.base
  const configuredAllowed = purpose === 'CAMPAIGN'
    ? state.gates.canSendCampaigns
    : purpose === 'REMINDER'
    ? state.gates.canSendReminders
    : purpose === 'BOT'
    ? state.gates.canSendBotReplies
    : purpose === 'TEMPLATE'
    ? state.gates.canCreateTemplates
    : state.gates.canSendTests

  const allowed = configuredAllowed && runtimeBusinessAllowed(businessId)
  return allowed
    ? { allowed: true as const, state }
    : { allowed: false as const, state, message: firstReason(reasons) }
}

function envCredentials(): WhatsAppCloudCredentials {
  return {
    apiVersion: whatsappConfig.apiVersion,
    phoneNumberMode: whatsappConfig.phoneNumberMode,
    ...(whatsappConfig.accessToken ? { accessToken: whatsappConfig.accessToken } : {}),
    ...(whatsappConfig.phoneNumberId ? { phoneNumberId: whatsappConfig.phoneNumberId } : {}),
    ...(whatsappConfig.businessAccountId ? { businessAccountId: whatsappConfig.businessAccountId } : {}),
    ...(whatsappConfig.appId ? { appId: whatsappConfig.appId } : {})
  }
}

function emptyCredentials(): WhatsAppCloudCredentials {
  return {
    apiVersion: whatsappConfig.apiVersion,
    phoneNumberMode: whatsappConfig.phoneNumberMode
  }
}

function firstReason(reasons: string[]) {
  return reasons.find(Boolean) || 'WhatsApp no esta listo para enviar mensajes reales.'
}

function connectionStatusReason(status: string) {
  if (status === 'NEEDS_PAYMENT') return 'Meta requiere medio de pago antes de enviar mensajes reales.'
  if (status === 'NEEDS_REVIEW') return 'Meta requiere completar la revision de la cuenta.'
  if (status === 'CONNECTING') return 'La conexion de WhatsApp todavia esta en proceso.'
  if (status === 'ERROR') return 'La conexion de WhatsApp esta en error.'
  return 'WhatsApp todavia no esta conectado.'
}
