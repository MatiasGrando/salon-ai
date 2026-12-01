import type { FastifyInstance, FastifyReply } from 'fastify'
import { isSimulatorBookingCommunication } from '../services/simulator-booking-scope.js'
import { prisma } from '../config/prisma.js'
import { whatsappPricingRates } from '../config/whatsapp-pricing.js'
import { WhatsAppCloudApi } from '../integrations/whatsapp-cloud-api.js'
import { assertBusinessCanSendWhatsApp } from '../services/business-whatsapp-settings.js'
import { CommunicationService, type StartCommunicationExecutionInput } from '../application/communications/communication-service.js'
import { ManualCampaignCommunicationService } from '../application/campaigns/manual-campaign-communication-service.js'
import { buildManualWhatsAppUrl, communicationStatuses, type CommunicationStatus } from '../domain/communications/communication.js'
import { isReminderTemplateEligible, normalizeReminderMode, reminderManualStatuses, reminderModes } from '../domain/communications/reminder.js'
import { PrismaCommunicationRepository } from '../infrastructure/communications/prisma-communication-repository.js'
import { PrismaCampaignDeliveryRecorder } from '../infrastructure/communications/prisma-campaign-delivery-recorder.js'
import { toManualCommunicationExecutionSummary } from './view-models/communication-view-model.js'
import { RecordCommunicationAttempt } from '../application/communications/record-communication-attempt.js'
import { PrismaCommunicationAttemptRepository } from '../infrastructure/communications/prisma-communication-attempt-repository.js'
import { prepareDueReminders, processDueReminders as processDueReminderDeliveries, transitionManualReminder } from '../services/reminder-service.js'
import { loadWorkshopInactiveAudience, loadWorkshopMaintenanceDueAudience } from '../services/workshop-campaign-audience.js'
import {
  authorizedCampaignWhere,
  authorizedWhatsAppTemplateWhere,
  loadAuthorizedCampaignDelivery,
  loadAuthorizedCustomer,
  loadAuthorizedReminderAutomation
} from '../services/tenant-resource-authorization.js'
import { sendAuthorizationFailure } from '../services/authorization-response.js'
import { activeRuntimeBusinessWhere } from '../runtime/business-runtime-exclusions.js'

const CAMPAIGN_TYPES = ['ONE_TIME', 'AUTOMATED'] as const
const AUTOMATED_CAMPAIGNS_TEMPORARILY_DISABLED = true
const CAMPAIGN_DELIVERY_MODES = ['MANUAL_ASSISTED', 'AUTOMATIC_API'] as const
const CAMPAIGN_CHANNELS = ['WHATSAPP'] as const
const CAMPAIGN_STATUSES = ['DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'FINISHED'] as const
const CAMPAIGN_SEGMENTS = [
  'ALL',
  'AT_RISK',
  'INACTIVE',
  'ONE_TIME_VISITOR',
  'NEW_CUSTOMER',
  'MANUAL',
  'WORKSHOP_MAINTENANCE_DUE',
  'WORKSHOP_INACTIVE',
  // Valores anteriores: se conservan para poder editar campanas ya creadas.
  'INACTIVE_90',
  'BIRTHDAY',
  'FREQUENT',
  'NO_FUTURE_APPOINTMENT'
] as const
const MARKETING_TEMPLATE_VARIABLES = ['nombre_cliente', 'usuario', 'fecha_ultima_visita', 'patente', 'servicios_vencidos', 'enlace_historial'] as const
const REMINDER_TEMPLATE_VARIABLES = ['nombre_cliente', 'usuario', 'fecha_turno', 'hora_turno', 'servicio', 'profesional'] as const
const whatsappCloudApi = new WhatsAppCloudApi()
const communicationService = new CommunicationService(new PrismaCommunicationRepository())
const manualCampaignCommunicationService = new ManualCampaignCommunicationService(communicationService, new PrismaCampaignDeliveryRecorder())
const recordCommunicationAttempt = new RecordCommunicationAttempt(new PrismaCommunicationAttemptRepository())

type CampaignInput = {
  businessId?: string
  name?: string
  type?: string
  deliveryMode?: string
  channel?: string
  status?: string
  segment?: string
  segmentLabel?: string
  segmentDays?: number | string | null
  priority?: number | string
  maxAttempts?: number | string
  retryIntervalDays?: number | string
  cooldownDays?: number | string
  respectCooldown?: boolean
  stopOnBooking?: boolean
  stopOnReply?: boolean
  restartAfterVisit?: boolean
  manualCustomerIds?: string[]
  message?: string
  imageUrl?: string | null
  templateName?: string | null
  templateLanguage?: string | null
  templateId?: string | null
  templateStatus?: string | null
  templateRejectionReason?: string | null
  templateLastSyncedAt?: string | Date | null
  whatsappTemplateId?: string | null
  scheduleMode?: string
  scheduledAt?: string | Date | null
  budgetLimit?: number | string | null
}

export async function campaignRoutes(app: FastifyInstance) {
  app.get('/whatsapp-pricing', async () => {
    return {
      rates: whatsappPricingRates,
      defaultCountry: 'AR',
      disclaimer: 'Costos estimados por mensaje de plantilla. El costo final depende de la tarifa vigente de Meta, pais, categoria y posibles cambios comerciales.'
    }
  })

  app.get('/whatsapp-templates', async (request, reply) => {
    const query = request.query as { businessId?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    return prisma.whatsAppTemplate.findMany({
      where: { businessId },
      include: { _count: { select: { campaigns: true } } },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }]
    })
  })

  app.post('/whatsapp-templates', async (request, reply) => {
    const body = request.body as { businessId?: string; internalName?: string; metaName?: string; category?: string; language?: string; body?: string; examples?: Record<string, string>; imageUrl?: string | null }
    const businessId = body.businessId?.trim()
    const internalName = body.internalName?.trim()
    const metaName = normalizeTemplateName(body.metaName)
    const category = normalizeWhatsAppTemplateCategory(body.category)
    const language = body.language?.trim() || 'es_AR'
    const messageBody = body.body?.trim()
    const variables = extractNamedTemplateVariables(messageBody || '')
    const examples = normalizeTemplateExamples(body.examples, variables)
    const imageUrl = normalizeCampaignImage(body.imageUrl)
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    if (!internalName) return reply.status(400).send({ message: 'El nombre interno es requerido' })
    if (!metaName) return reply.status(400).send({ message: 'El nombre en Meta debe usar minusculas, numeros y guiones bajos' })
    if (!category) return reply.status(400).send({ message: 'La categoria debe ser Marketing o Recordatorio' })
    if (!messageBody) return reply.status(400).send({ message: 'El mensaje es requerido' })
    if (messageBody.length > 1024) return reply.status(400).send({ message: 'El mensaje no puede superar 1024 caracteres' })
    const unsupportedVariables = unsupportedTemplateVariables(category, variables)
    if (unsupportedVariables.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage(category, unsupportedVariables) })
    if (variables.some((variable) => !examples[variable])) return reply.status(400).send({ message: 'Completa un ejemplo para cada variable de la plantilla' })
    if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) return reply.status(400).send({ message: 'Idioma invalido' })
    if (body.imageUrl !== undefined && imageUrl === undefined) return reply.status(400).send({ message: 'La imagen debe ser PNG, JPG o WEBP y no superar 2 MB' })
    const existing = await prisma.whatsAppTemplate.findFirst({
      where: { businessId, metaName, language },
      select: { id: true }
    })
    if (existing) {
      return reply.status(409).send({ message: 'Ya existe una plantilla con ese Nombre en Meta e idioma. Elegí otro nombre.' })
    }
    try {
      return await prisma.whatsAppTemplate.create({
        data: {
          businessId,
          internalName,
          metaName,
          category,
          language,
          body: messageBody,
          exampleJson: JSON.stringify(examples),
          ...(imageUrl !== undefined ? { imageUrl } : {})
        }
      })
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return reply.status(409).send({ message: 'Ya existe una plantilla con ese Nombre en Meta e idioma. Elegí otro nombre.' })
      }
      throw error
    }
  })

  app.patch('/whatsapp-templates/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!current) return sendAuthorizationFailure(reply, 'notFound')
    if (!['DRAFT', 'REJECTED'].includes(current.status)) {
      return reply.status(409).send({ message: 'Una plantilla enviada a Meta no puede editarse. Duplica la plantilla para crear otra version.' })
    }
    const body = request.body as { internalName?: string; metaName?: string; category?: string; language?: string; body?: string; examples?: Record<string, string>; imageUrl?: string | null }
    const internalName = body.internalName?.trim() || current.internalName
    const metaName = body.metaName === undefined ? current.metaName : normalizeTemplateName(body.metaName)
    const category = body.category === undefined ? current.category : normalizeWhatsAppTemplateCategory(body.category)
    const language = body.language?.trim() || current.language
    const messageBody = body.body?.trim() || current.body
    const variables = extractNamedTemplateVariables(messageBody)
    const examples = normalizeTemplateExamples(body.examples ?? parseTemplateExamples(current.exampleJson), variables)
    const imageUrl = body.imageUrl === undefined ? current.imageUrl : normalizeCampaignImage(body.imageUrl)
    if (!metaName) return reply.status(400).send({ message: 'Nombre en Meta invalido' })
    if (!category) return reply.status(400).send({ message: 'La categoria debe ser Marketing o Recordatorio' })
    if (messageBody.length > 1024) return reply.status(400).send({ message: 'El mensaje no puede superar 1024 caracteres' })
    const unsupportedVariables = unsupportedTemplateVariables(category, variables)
    if (unsupportedVariables.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage(category, unsupportedVariables) })
    if (variables.some((variable) => !examples[variable])) return reply.status(400).send({ message: 'Completa un ejemplo para cada variable de la plantilla' })
    if (body.imageUrl !== undefined && imageUrl === undefined) return reply.status(400).send({ message: 'La imagen debe ser PNG, JPG o WEBP y no superar 2 MB' })
    const existing = await prisma.whatsAppTemplate.findFirst({
      where: { businessId: current.businessId, metaName, language, id: { not: current.id } },
      select: { id: true }
    })
    if (existing) {
      return reply.status(409).send({ message: 'Ya existe una plantilla con ese Nombre en Meta e idioma. Elegí otro nombre.' })
    }
    try {
      return await prisma.whatsAppTemplate.update({
        where: { id: current.id },
        data: {
          internalName,
          metaName,
          category,
          language,
          body: messageBody,
          exampleJson: JSON.stringify(examples),
          ...(imageUrl !== undefined ? { imageUrl } : {}),
          status: 'DRAFT',
          rejectionReason: null
        }
      })
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return reply.status(409).send({ message: 'Ya existe una plantilla con ese Nombre en Meta e idioma. Elegí otro nombre.' })
      }
      throw error
    }
  })

  app.delete('/whatsapp-templates/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const template = await prisma.whatsAppTemplate.findFirst({
      where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id),
      include: { _count: { select: { campaigns: true } } }
    })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')
    if (template._count.campaigns > 0) {
      return reply.status(409).send({ message: 'No se puede eliminar porque esta plantilla esta usada por una o mas campanas' })
    }
    await prisma.whatsAppTemplate.delete({ where: { id: template.id } })
    return { deleted: true }
  })

  app.post('/whatsapp-templates/:id/submit', async (request, reply) => {
    const params = request.params as { id: string }
    const template = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')
    if (!['DRAFT', 'REJECTED'].includes(template.status)) return reply.status(409).send({ message: 'La plantilla ya fue enviada a Meta' })
    const examples = parseTemplateExamples(template.exampleJson)
    const variables = extractNamedTemplateVariables(template.body)
    const unsupportedVariables = unsupportedTemplateVariables(normalizeWhatsAppTemplateCategory(template.category) ?? 'MARKETING', variables)
    if (unsupportedVariables.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage(template.category, unsupportedVariables) })
    const missingExamples = variables.filter((variable) => !examples[variable])
    if (missingExamples.length) return reply.status(400).send({ message: 'Completa los ejemplos de Meta para: ' + missingExamples.join(', ') })
    const gate = await assertBusinessCanSendWhatsApp(template.businessId, 'TEMPLATE')
    if (!gate.allowed) return reply.status(409).send({ message: gate.message })
    const metaTemplate = buildMetaTemplateBody(template.body, examples)
    const result = await whatsappCloudApi.createMessageTemplate({
      businessId: template.businessId,
      name: template.metaName,
      languageCode: template.language,
      category: normalizeWhatsAppTemplateCategory(template.category) ?? 'MARKETING',
      bodyText: metaTemplate.bodyText,
      bodyExamples: metaTemplate.bodyExamples,
      headerImageDataUrl: template.imageUrl
    })
    if (!result.created) {
      return reply.status(502).send({ message: result.errorMessage || result.reason || 'Meta rechazo la solicitud', errorCode: result.errorCode })
    }
    return prisma.whatsAppTemplate.update({
      where: { id: template.id },
      data: {
        metaId: result.response?.id ?? null,
        status: normalizeTemplateStatus(result.response?.status || 'PENDING'),
        rejectionReason: null,
        submittedAt: new Date(),
        lastSyncedAt: new Date()
      }
    })
  })

  app.post('/whatsapp-templates/:id/sync', async (request, reply) => {
    const params = request.params as { id: string }
    const template = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')
    if (template.status === 'DRAFT') return reply.status(409).send({ message: 'Primero envia la plantilla a revision' })
    const result = await whatsappCloudApi.findMessageTemplate({ businessId: template.businessId, id: template.metaId, name: template.metaName, languageCode: template.language })
    if (!result.found || !result.template) {
      return reply.status(result.status === 404 ? 404 : 502).send({ message: result.errorMessage || result.reason || 'No pude consultar Meta' })
    }
    const listed = await whatsappCloudApi.listMessageTemplates({ businessId: template.businessId, name: template.metaName })
    const preferred = listed.listed ? preferredMetaTemplate(listed.templates, template.language) : null
    const selectedTemplate = preferred && isApprovedMetaTemplate(preferred.status) ? preferred : result.template
    return prisma.whatsAppTemplate.update({
      where: { id: template.id },
      data: {
        metaId: selectedTemplate.id ?? template.metaId,
        metaName: selectedTemplate.name ?? template.metaName,
        category: normalizeWhatsAppTemplateCategory(selectedTemplate.category) ?? template.category,
        language: selectedTemplate.language ?? template.language,
        status: normalizeTemplateStatus(selectedTemplate.status),
        rejectionReason: normalizeTemplateRejectionReason(selectedTemplate.rejected_reason),
        lastSyncedAt: new Date()
      }
    })
  })

  app.get('/whatsapp-templates/:id/meta-diagnosis', async (request, reply) => {
    const params = request.params as { id: string }
    const template = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')

    const listed = await whatsappCloudApi.listMessageTemplates({ businessId: template.businessId, name: template.metaName })
    if (!listed.listed) {
      return reply.status(listed.status === 404 ? 404 : 502).send({ message: listed.errorMessage || listed.reason || 'No pude consultar Meta' })
    }
    const recommended = preferredMetaTemplate(listed.templates, template.language)
    return {
      local: {
        id: template.id,
        internalName: template.internalName,
        metaName: template.metaName,
        metaId: template.metaId,
        language: template.language,
        category: template.category,
        status: template.status
      },
      meta: listed.templates.map((item) => ({
        id: item.id,
        name: item.name,
        language: item.language,
        category: item.category,
        status: item.status,
        rejectedReason: item.rejected_reason
      })),
      recommended: recommended ? {
        id: recommended.id,
        name: recommended.name,
        language: recommended.language,
        category: recommended.category,
        status: recommended.status,
        reason: isApprovedMetaTemplate(recommended.status) ? 'Es la version aprobada/activa que conviene usar para enviar.' : 'No encontre una version aprobada/activa; esta es la mejor coincidencia disponible.'
      } : null
    }
  })

  app.post('/whatsapp-templates/:id/test-send', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { phone?: string; confirmed?: boolean }
    if (isSimulatorBookingCommunication({ phone: body.phone })) return reply.status(409).send({ message: 'Destinatario del simulador: contacto externo bloqueado' })
    const phone = String(body.phone || '').replace(/\D/g, '')
    if (!body.confirmed) return reply.status(400).send({ message: 'Confirma que el numero de destino es tuyo' })
    if (phone.length < 8 || phone.length > 15) return reply.status(400).send({ message: 'Ingresa el numero completo con codigo de pais' })
    const template = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')
    if (template.status !== 'APPROVED') return reply.status(409).send({ message: 'Meta debe aprobar la plantilla antes de probarla' })
    const gate = await assertBusinessCanSendWhatsApp(template.businessId, 'TEST')
    if (!gate.allowed) return reply.status(409).send({ message: gate.message })
    const examples = parseTemplateExamples(template.exampleJson)
    const variables = extractNamedTemplateVariables(template.body)
    const missingExamples = variables.filter((variable) => !examples[variable])
    if (missingExamples.length) return reply.status(400).send({ message: 'Faltan ejemplos para: ' + missingExamples.join(', ') })
    let metaTemplate = template.metaId
      ? await whatsappCloudApi.findMessageTemplate({ businessId: template.businessId, id: template.metaId, name: template.metaName, languageCode: template.language })
      : null
    if (!metaTemplate?.found) {
      metaTemplate = await whatsappCloudApi.findMessageTemplate({ businessId: template.businessId, id: null, name: template.metaName })
    }
    const listed = await whatsappCloudApi.listMessageTemplates({ businessId: template.businessId, name: template.metaName })
    const preferred = listed.listed ? preferredMetaTemplate(listed.templates, template.language) : null
    const selectedMetaTemplate = preferred && isApprovedMetaTemplate(preferred.status) ? preferred : metaTemplate?.template
    const templateName = selectedMetaTemplate?.name || template.metaName
    const languageCode = selectedMetaTemplate?.language || template.language
    if (selectedMetaTemplate && (templateName !== template.metaName || languageCode !== template.language || selectedMetaTemplate.id !== template.metaId)) {
      await prisma.whatsAppTemplate.update({
        where: { id: template.id },
        data: {
          metaName: templateName,
          language: languageCode,
          metaId: selectedMetaTemplate.id ?? template.metaId,
          category: normalizeWhatsAppTemplateCategory(selectedMetaTemplate.category) ?? template.category,
          status: normalizeTemplateStatus(selectedMetaTemplate.status),
          lastSyncedAt: new Date()
        }
      })
    }
    const result = await whatsappCloudApi.sendTemplateMessage({
      businessId: template.businessId,
      to: phone,
      templateName,
      languageCode,
      bodyParameters: variables.map((variable) => examples[variable] ?? ''),
      headerImageDataUrl: template.imageUrl
    })
    if (!result.sent) {
      if (String(result.errorCode) === '132001') {
        return reply.status(502).send({
          message: 'Meta no encuentra esta plantilla para el numero configurado. Revisa que WHATSAPP_PHONE_NUMBER_ID pertenezca a la misma cuenta de WhatsApp que aprobo la plantilla.',
          errorCode: result.errorCode
        })
      }
      return reply.status(502).send({ message: result.errorMessage || result.reason || 'No pude enviar la prueba por WhatsApp', errorCode: result.errorCode })
    }
    return { sent: true, to: result.to }
  })

  app.post('/whatsapp-templates/:id/variable-preview', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { customerId?: string; appointmentId?: string }
    const template = await prisma.whatsAppTemplate.findFirst({ where: authorizedWhatsAppTemplateWhere(request.auth!.user, params.id) })
    if (!template) return sendAuthorizationFailure(reply, 'notFound')
    if (template.status !== 'APPROVED') return reply.status(409).send({ message: 'La plantilla debe estar aprobada para usar datos reales' })

    const context = await buildTemplateVariableContext({
      businessId: template.businessId,
      ...(body.customerId !== undefined ? { customerId: body.customerId } : {}),
      ...(body.appointmentId !== undefined ? { appointmentId: body.appointmentId } : {})
    })
    const resolved = resolveWhatsAppTemplateVariables({
      body: template.body,
      category: template.category,
      context
    })
    if (resolved.unsupported.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage(template.category, resolved.unsupported) })
    return resolved
  })

  app.get('/reminder-automations', async (request, reply) => {
    const query = request.query as { businessId?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    const automations = await prisma.reminderAutomation.findMany({ where: { businessId }, orderBy: [{ sendBeforeMinutes: 'desc' }, { createdAt: 'desc' }] })
    return automations.map((automation) => ({ ...automation, mode: normalizeReminderMode(automation.mode, automation.enabled) }))
  })

  app.post('/reminder-automations', async (request, reply) => {
    const body = request.body as { businessId?: string; name?: string; channel?: string; templateId?: string | null; enabled?: boolean; mode?: string; sendBeforeMinutes?: number | string }
    const businessId = body.businessId?.trim()
    const normalized = await normalizeReminderAutomationInput(body, reply, businessId)
    if (!normalized) return
    return prisma.reminderAutomation.create({ data: normalized })
  })

  app.patch('/reminder-automations/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await loadAuthorizedReminderAutomation(prisma, request.auth!.user, params.id)
    if (!current) return sendAuthorizationFailure(reply, 'notFound')
    const body = request.body as { name?: string; channel?: string; templateId?: string | null; enabled?: boolean; mode?: string; sendBeforeMinutes?: number | string }
    const normalized = await normalizeReminderAutomationInput({
      ...current,
      ...body,
      ...(body.mode === undefined && body.enabled !== undefined
        ? { mode: body.enabled ? 'AUTOMATIC_API' : 'PAUSED' }
        : {}),
      businessId: current.businessId
    }, reply, current.businessId)
    if (!normalized) return
    const { businessId: _businessId, ...data } = normalized
    return prisma.reminderAutomation.update({ where: { id: current.id }, data })
  })

  app.delete('/reminder-automations/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await loadAuthorizedReminderAutomation(prisma, request.auth!.user, params.id)
    if (!current) return sendAuthorizationFailure(reply, 'notFound')
    await prisma.reminderAutomation.delete({ where: { id: current.id } })
    return { deleted: true }
  })

  async function normalizeReminderAutomationInput(
    body: { businessId?: string; name?: string; channel?: string; templateId?: string | null; enabled?: boolean; mode?: string; sendBeforeMinutes?: number | string },
    reply: FastifyReply,
    fallbackBusinessId?: string
  ) {
    const businessId = body.businessId?.trim() || fallbackBusinessId
    const name = body.name?.trim()
    const channel = body.channel?.trim().toUpperCase() || 'WHATSAPP'
    const mode = normalizeReminderMode(body.mode, body.enabled === true)
    const templateId = body.templateId?.trim() || null
    const sendBeforeMinutes = Number(body.sendBeforeMinutes ?? 1440)
    if (!businessId) {
      reply.status(400).send({ message: 'businessId es requerido' })
      return null
    }
    if (!name) {
      reply.status(400).send({ message: 'El nombre del recordatorio es requerido' })
      return null
    }
    if (channel !== 'WHATSAPP') {
      reply.status(400).send({ message: 'Canal de recordatorio invalido' })
      return null
    }
    if (body.mode !== undefined && !reminderModes.includes(body.mode as typeof reminderModes[number])) {
      reply.status(400).send({ message: 'Selecciona un modo de recordatorio valido' })
      return null
    }
    if (![60, 120, 240, 360, 480, 720, 1440, 2880].includes(sendBeforeMinutes)) {
      reply.status(400).send({ message: 'Elegi un tiempo de recordatorio valido' })
      return null
    }
    if (templateId) {
      const template = await prisma.whatsAppTemplate.findFirst({ where: { id: templateId, businessId } })
      if (!template) {
        reply.status(400).send({ message: 'La plantilla seleccionada no existe' })
        return null
      }
      if (!isReminderTemplateEligible(mode, template)) {
        reply.status(400).send({ message: mode === 'AUTOMATIC_API'
          ? 'El modo automatico requiere una plantilla de Recordatorio aprobada por Meta'
          : 'Selecciona una plantilla de tipo Recordatorio' })
        return null
      }
    }
    if (mode !== 'PAUSED' && !templateId) {
      reply.status(400).send({ message: 'Selecciona una plantilla antes de activar recordatorios' })
      return null
    }
    return {
      businessId,
      name,
      channel,
      templateId,
      enabled: mode === 'AUTOMATIC_API',
      mode,
      sendBeforeMinutes
    }
  }

  app.get('/reminder-automations/:id/deliveries', async (request, reply) => {
    const params = request.params as { id: string }
    const query = request.query as { businessId?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    const automation = await prisma.reminderAutomation.findFirst({ where: { id: params.id, businessId } })
    if (!automation) return reply.status(404).send({ message: 'No encontre ese recordatorio' })
    const mode = normalizeReminderMode(automation.mode, automation.enabled)
    if (mode !== 'PAUSED') await prepareDueReminders({ businessId, automationId: automation.id, limit: 100 })
    const deliveries = await prisma.reminderDelivery.findMany({
      where: { reminderAutomationId: automation.id },
      include: {
        customer: { select: { name: true, phone: true } },
        appointment: {
          select: {
            startAt: true,
            status: true,
            customer: { select: { id: true, phone: true } },
            service: { select: { name: true } },
            professional: { select: { name: true } }
          }
        }
      },
      orderBy: { scheduledFor: 'desc' },
      take: 100
    })
    const now = new Date()
    const isDue = (delivery: (typeof deliveries)[number]) =>
      delivery.appointment.status === 'CONFIRMED' &&
      delivery.appointment.startAt > now &&
      delivery.appointment.startAt.getTime() - automation.sendBeforeMinutes * 60_000 <= now.getTime()
    return {
      automation: { ...automation, mode },
      metrics: {
        pending: deliveries.filter((delivery) => isDue(delivery) && ['PENDING', 'OPENED', 'FAILED', 'PROCESSING'].includes(delivery.status)).length,
        sent: deliveries.filter((delivery) => ['SENT', 'DELIVERED', 'READ'].includes(delivery.status)).length,
        failed: deliveries.filter((delivery) => delivery.status === 'FAILED').length
      },
      deliveries: deliveries.map((delivery) => ({
        ...delivery,
        isDue: isDue(delivery),
        whatsappUrl: !isSimulatorBookingCommunication({ appointmentId: delivery.appointmentId, customerId: delivery.customerId, phone: delivery.customer.phone }) && !isSimulatorBookingCommunication({ customerId: delivery.appointment.customer.id, phone: delivery.appointment.customer.phone }) && isDue(delivery) && ['PENDING', 'OPENED', 'FAILED'].includes(delivery.status) && delivery.messageSnapshot
          ? safeManualReminderUrl(delivery.customer.phone, delivery.messageSnapshot)
          : null
      }))
    }
  })

  app.patch('/reminder-automations/:automationId/deliveries/:deliveryId/manual-status', async (request, reply) => {
    const params = request.params as { automationId: string; deliveryId: string }
    const body = request.body as { businessId?: string; status?: string; note?: string | null }
    const businessId = body.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    if (!reminderManualStatuses.includes(body.status as typeof reminderManualStatuses[number])) {
      return reply.status(400).send({ message: 'Estado de recordatorio invalido' })
    }
    try {
      return await transitionManualReminder({
        businessId,
        automationId: params.automationId,
        deliveryId: params.deliveryId,
        status: body.status as typeof reminderManualStatuses[number],
        ...(body.note !== undefined ? { note: body.note } : {})
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'No se pudo actualizar el recordatorio'
      return reply.status(message === 'No encontré ese recordatorio' ? 404 : 409).send({ message })
    }
  })

  app.post('/whatsapp/message-templates', async (request, reply) => {
    const body = request.body as {
      name?: string
      languageCode?: string
      category?: string
      bodyText?: string
    }
    const name = normalizeTemplateName(body.name)
    const languageCode = body.languageCode?.trim() || 'es_AR'
    const category = body.category?.trim().toUpperCase() || 'MARKETING'
    const bodyText = body.bodyText?.trim()

    if (!name) return reply.status(400).send({ message: 'Indica un nombre valido para la plantilla' })
    if (!bodyText) return reply.status(400).send({ message: 'Escribi el texto de la plantilla' })
    if (bodyText.length > 1024) return reply.status(400).send({ message: 'La plantilla no puede superar 1024 caracteres' })
    if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(languageCode)) {
      return reply.status(400).send({ message: 'El idioma debe tener formato es_AR o en_US' })
    }
    if (!['MARKETING', 'UTILITY'].includes(category)) {
      return reply.status(400).send({ message: 'La categoria debe ser Marketing o Utilidad' })
    }

    const result = await whatsappCloudApi.createMessageTemplate({
      name,
      languageCode,
      category: category as 'MARKETING' | 'UTILITY',
      bodyText
    })

    if (!result.created) {
      return reply.status(502).send({
        message: result.errorMessage || result.reason || 'Meta rechazo la plantilla',
        errorCode: result.errorCode,
        status: result.status
      })
    }

    return {
      created: true,
      name,
      languageCode,
      category,
      status: result.response?.status ?? 'PENDING',
      id: result.response?.id ?? null
    }
  })

  app.post('/campaigns/:id/template/sync', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id) })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (!campaign.templateName) return reply.status(400).send({ message: 'La campana no tiene una plantilla asociada' })

    const result = await whatsappCloudApi.findMessageTemplate({
      businessId: campaign.businessId,
      id: campaign.templateId,
      name: campaign.templateName,
      languageCode: campaign.templateLanguage
    })
    if (!result.found || !result.template) {
      return reply.status(result.status === 404 ? 404 : 502).send({
        message: result.errorMessage || result.reason || 'No pude consultar el estado en Meta',
        errorCode: result.errorCode
      })
    }

    return prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        templateId: result.template.id ?? campaign.templateId,
        templateStatus: normalizeTemplateStatus(result.template.status),
        templateRejectionReason: normalizeTemplateRejectionReason(result.template.rejected_reason),
        templateLastSyncedAt: new Date()
      },
      include: { manualRecipients: { select: { customerId: true, customer: { select: { id: true, name: true, phone: true } } } } }
    })
  })

  app.get('/campaigns', async (request, reply) => {
    const query = request.query as { businessId?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })

    return prisma.campaign.findMany({
      where: { businessId },
      include: {
        manualRecipients: { select: { customerId: true, customer: { select: { id: true, name: true, phone: true } } } },
        runs: { where: { mode: { in: ['ESTIMATE', 'SIMULATION'] } }, orderBy: { createdAt: 'desc' }, take: 1, select: { eligibleCount: true, excludedCount: true, exclusionSummary: true, createdAt: true } }
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }]
    })
  })

  app.post('/campaigns', async (request, reply) => {
    const body = request.body as CampaignInput
    const normalized = normalizeCampaignInput(body, reply, true, true)
    if (!normalized) return
    if (normalized.type === 'AUTOMATED') return reply.status(409).send({ message: 'Las campañas automáticas están pausadas temporalmente. Usá una campaña puntual.' })

    const business = await prisma.business.findUnique({ where: { id: normalized.businessId } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese comercio' })
    if (isWorkshopCampaignSegment(normalized.segment) && business.businessType !== 'WORKSHOP') {
      return reply.status(400).send({ message: 'Este segmento est� disponible solamente para comercios de Mec�nica' })
    }
    if (normalized.whatsappTemplateId) {
      const template = await prisma.whatsAppTemplate.findFirst({ where: { id: normalized.whatsappTemplateId, businessId: normalized.businessId, status: { in: normalized.deliveryMode === 'MANUAL_ASSISTED' ? ['DRAFT', 'APPROVED'] : ['APPROVED'] } } })
      if (!template) return reply.status(400).send({ message: 'Selecciona una plantilla de Marketing válida para esta modalidad' })
      if (normalizeWhatsAppTemplateCategory(template.category) !== 'MARKETING') return reply.status(400).send({ message: 'Las campañas de marketing solo pueden usar plantillas de Marketing' })
      const unsupportedVariables = unsupportedTemplateVariables('MARKETING', extractNamedTemplateVariables(template.body))
      if (unsupportedVariables.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage('MARKETING', unsupportedVariables) })
      normalized.message = template.body
      normalized.templateName = template.metaName
      normalized.templateLanguage = template.language
      normalized.templateId = template.metaId
      normalized.templateStatus = template.status
      normalized.templateRejectionReason = template.rejectionReason
      normalized.templateLastSyncedAt = template.lastSyncedAt
      normalized.imageUrl = template.imageUrl
    }
    if (normalized.deliveryMode === 'AUTOMATIC_API' && ['ACTIVE', 'SCHEDULED'].includes(normalized.status)) {
      const readiness = await automaticCampaignReadiness(normalized.businessId, normalized.whatsappTemplateId)
      if (!readiness.allowed) return reply.status(409).send({ message: readiness.message })
    }

    const campaign = await prisma.campaign.create({ data: normalized })
    await replaceManualRecipients(campaign.id, campaign.businessId, body.manualCustomerIds)
    return prisma.campaign.findUnique({
      where: { id: campaign.id },
      include: { manualRecipients: { select: { customerId: true, customer: { select: { id: true, name: true, phone: true } } } } }
    })
  })

  app.patch('/campaigns/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: { business: { select: { businessType: true } } }
    })
    if (!current) return sendAuthorizationFailure(reply, 'notFound')

    const body = request.body as CampaignInput
    const normalized = normalizeCampaignInput({ ...current, ...body }, reply, true, body.segment !== undefined && body.segment !== current.segment)
    if (!normalized) return
    if (isWorkshopCampaignSegment(normalized.segment) && current.business.businessType !== 'WORKSHOP') {
      return reply.status(400).send({ message: 'Este segmento est� disponible solamente para comercios de Mec�nica' })
    }
    if (normalized.type === 'AUTOMATED' && ['ACTIVE', 'SCHEDULED'].includes(normalized.status)) return reply.status(409).send({ message: 'Las campañas automáticas están pausadas temporalmente. Convertí la campaña a puntual.' })
    if (normalized.whatsappTemplateId) {
      const template = await prisma.whatsAppTemplate.findFirst({ where: { id: normalized.whatsappTemplateId, businessId: normalized.businessId, status: { in: normalized.deliveryMode === 'MANUAL_ASSISTED' ? ['DRAFT', 'APPROVED'] : ['APPROVED'] } } })
      if (!template) return reply.status(400).send({ message: 'Selecciona una plantilla de Marketing válida para esta modalidad' })
      if (normalizeWhatsAppTemplateCategory(template.category) !== 'MARKETING') return reply.status(400).send({ message: 'Las campañas de marketing solo pueden usar plantillas de Marketing' })
      const unsupportedVariables = unsupportedTemplateVariables('MARKETING', extractNamedTemplateVariables(template.body))
      if (unsupportedVariables.length) return reply.status(400).send({ message: unsupportedTemplateVariablesMessage('MARKETING', unsupportedVariables) })
      normalized.message = template.body
      normalized.templateName = template.metaName
      normalized.templateLanguage = template.language
      normalized.templateId = template.metaId
      normalized.templateStatus = template.status
      normalized.templateRejectionReason = template.rejectionReason
      normalized.templateLastSyncedAt = template.lastSyncedAt
      normalized.imageUrl = template.imageUrl
    }
    if (normalized.deliveryMode === 'AUTOMATIC_API' && ['ACTIVE', 'SCHEDULED'].includes(normalized.status)) {
      const readiness = await automaticCampaignReadiness(current.businessId, normalized.whatsappTemplateId)
      if (!readiness.allowed) return reply.status(409).send({ message: readiness.message })
    }

    if (current.deliveryMode !== normalized.deliveryMode && current.status !== 'DRAFT') {
      return reply.status(409).send({ message: 'Duplicá la campaña para cambiar la modalidad después de activarla' })
    }

    const { businessId: _businessId, ...data } = normalized
    await prisma.campaign.update({ where: { id: params.id }, data })
    if (body.manualCustomerIds !== undefined) await replaceManualRecipients(params.id, current.businessId, body.manualCustomerIds)
    return prisma.campaign.findUnique({
      where: { id: params.id },
      include: { manualRecipients: { select: { customerId: true, customer: { select: { id: true, name: true, phone: true } } } } }
    })
  })

  app.post('/campaigns/:id/duplicate', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id) })
    if (!current) return sendAuthorizationFailure(reply, 'notFound')

    const duplicate = await prisma.campaign.create({
      data: {
        businessId: current.businessId,
        name: uniqueCopyName(current.name),
        type: AUTOMATED_CAMPAIGNS_TEMPORARILY_DISABLED ? 'ONE_TIME' : current.type,
        deliveryMode: current.deliveryMode,
        channel: current.channel,
        status: 'DRAFT',
        segment: current.segment,
        segmentLabel: current.segmentLabel,
        segmentDays: current.segmentDays,
        priority: current.priority,
        maxAttempts: current.maxAttempts,
        retryIntervalDays: current.retryIntervalDays,
        cooldownDays: current.cooldownDays,
        respectCooldown: current.respectCooldown,
        stopOnBooking: true,
        stopOnReply: true,
        restartAfterVisit: true,
        message: current.message,
        imageUrl: current.imageUrl,
        templateName: current.templateName,
        templateLanguage: current.templateLanguage,
        templateId: current.templateId,
        templateStatus: current.templateStatus,
        templateRejectionReason: current.templateRejectionReason,
        templateLastSyncedAt: current.templateLastSyncedAt,
        whatsappTemplateId: current.whatsappTemplateId,
        scheduleMode: AUTOMATED_CAMPAIGNS_TEMPORARILY_DISABLED && current.deliveryMode === 'MANUAL_ASSISTED' ? 'IMMEDIATE' : current.scheduleMode,
        scheduledAt: null,
        budgetLimit: current.budgetLimit
      }
    })
    const recipients = await prisma.campaignManualRecipient.findMany({ where: { campaignId: current.id } })
    if (recipients.length) {
      await prisma.campaignManualRecipient.createMany({
        data: recipients.map((recipient) => ({ campaignId: duplicate.id, customerId: recipient.customerId })),
        skipDuplicates: true
      })
    }
    return prisma.campaign.findUnique({
      where: { id: duplicate.id },
      include: { manualRecipients: { select: { customerId: true, customer: { select: { id: true, name: true, phone: true } } } } }
    })
  })

  app.get('/campaign-customer-options', async (request, reply) => {
    const query = request.query as { businessId?: string; q?: string; page?: string; take?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    const page = Math.max(1, Number(query.page) || 1)
    const take = Math.min(50, Math.max(10, Number(query.take) || 24))
    const search = query.q?.trim() || ''
    const where = {
      appointments: { some: { professional: { businessId } } },
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              { phone: { contains: search } }
            ]
          }
        : {})
    }
    const [total, customers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({
        where,
        select: { id: true, name: true, phone: true },
        orderBy: [{ name: 'asc' }, { createdAt: 'desc' }],
        skip: (page - 1) * take,
        take
      })
    ])
    return {
      items: customers,
      pagination: { page, take, total, totalPages: Math.max(1, Math.ceil(total / take)) }
    }
  })

  app.post('/campaigns/:id/estimate', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: { manualRecipients: { include: { customer: { select: { id: true, name: true, phone: true } } } } }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.type !== 'ONE_TIME') return reply.status(409).send({ message: 'Las campañas automáticas están pausadas temporalmente.' })

    const audience = await calculateCampaignAudience(campaign)
    const excludedCount = Object.values(audience.excluded).reduce((total, count) => total + Number(count || 0), 0)
    const run = await prisma.campaignRun.create({
      data: {
        businessId: campaign.businessId,
        campaignId: campaign.id,
        mode: 'ESTIMATE',
        status: 'COMPLETED',
        candidateCount: audience.total + excludedCount,
        eligibleCount: audience.total,
        excludedCount,
        exclusionSummary: audience.excluded,
        configurationSnapshot: { type: campaign.type, segment: campaign.segment, segmentDays: campaign.segmentDays, respectCooldown: campaign.respectCooldown, cooldownDays: campaign.cooldownDays },
        completedAt: new Date()
      },
      select: { eligibleCount: true, excludedCount: true, exclusionSummary: true, createdAt: true }
    })
    return { total: run.eligibleCount, excluded: run.exclusionSummary, estimatedAt: run.createdAt }
  })

  app.get('/campaigns/:id/audience-preview', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: {
        manualRecipients: {
          include: { customer: { select: { id: true, name: true, phone: true } } }
        }
      }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')

    return calculateCampaignAudience(campaign)
  })

  app.get('/campaigns/:id/manual-executions/latest', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id), select: { id: true, businessId: true, deliveryMode: true } })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.deliveryMode !== 'MANUAL_ASSISTED') return reply.status(409).send({ message: 'Esta campaña usa envío automático por Meta' })
    const execution = await prisma.communicationExecution.findFirst({
      where: { businessId: campaign.businessId, sourceType: 'CAMPAIGN', sourceId: campaign.id, mode: 'WHATSAPP_MANUAL' },
      select: { id: true },
      orderBy: { createdAt: 'desc' }
    })
    return { execution: execution ? await loadManualCampaignExecutionViewModel(execution.id, campaign.businessId) : null }
  })

  app.post('/campaigns/:id/manual-executions', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: { manualRecipients: { include: { customer: { select: { id: true, name: true, phone: true } } } } }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.deliveryMode !== 'MANUAL_ASSISTED') return reply.status(409).send({ message: 'Esta campaña usa envío automático por Meta' })
    if (campaign.type !== 'ONE_TIME' || campaign.scheduleMode !== 'IMMEDIATE') return reply.status(409).send({ message: 'El envío manual asistido sólo admite campañas puntuales al activar' })
    if (campaign.channel !== 'WHATSAPP') return reply.status(409).send({ message: 'Sólo está disponible el canal WhatsApp para campañas' })

    const running = await prisma.communicationExecution.findFirst({
      where: { businessId: campaign.businessId, sourceType: 'CAMPAIGN', sourceId: campaign.id, mode: 'WHATSAPP_MANUAL', status: 'RUNNING' },
      select: { id: true },
      orderBy: { createdAt: 'desc' }
    })
    if (running) return loadManualCampaignExecutionViewModel(running.id, campaign.businessId)

    const audience = await calculateCampaignAudience(campaign)
    const recipients: StartCommunicationExecutionInput['recipients'] = []
    const invalidRecipients: Array<{ customerId: string; reason: string }> = []
    for (const customer of audience.included) {
      const workshop = workshopContextForAudienceRecipient(customer)
      const context: TemplateVariableContext = {
        customer: { id: customer.id, name: customer.name, phone: customer.phone },
        lastVisitAt: customer.lastVisitAt ? new Date(customer.lastVisitAt) : null,
        appointment: null,
        workshop
      }
      const resolved = resolveWhatsAppTemplateVariables({ body: campaign.message, category: 'MARKETING', context })
      const invalid = [...resolved.unsupported, ...resolved.missing]
      if (invalid.length) {
        invalidRecipients.push({ customerId: customer.id, reason: 'Faltan variables: ' + invalid.join(', ') })
        continue
      }
      recipients.push({
        customerId: customer.id,
        ...(customer.recipientKey ? { recipientKey: customer.recipientKey } : {}),
        customerName: customer.name,
        phone: customer.phone,
        message: resolved.previewText,
        metadata: workshop
          ? { ...workshop, overdueServices: customer.overdueServices || [] }
          : { lastVisitAt: customer.lastVisitAt }
      })
    }
    if (!recipients.length) return reply.status(400).send({ message: 'No hay destinatarios habilitados para el envío manual' })
    const excludedByRules = Object.values(audience.excluded).reduce((total, value) => total + Number(value || 0), 0)
    const execution = await manualCampaignCommunicationService.start({
      businessId: campaign.businessId,
      sourceId: campaign.id,
      initiatedByUserId: request.auth?.user.id ?? null,
      candidateCount: audience.total + excludedByRules + invalidRecipients.length,
      excludedCount: excludedByRules + invalidRecipients.length,
      metadata: { campaignName: campaign.name, exclusionSummary: audience.excluded, invalidRecipients },
      recipients
    })
    return reply.status(201).send(await loadManualCampaignExecutionViewModel(execution.id, campaign.businessId))
  })

  app.patch('/campaigns/:campaignId/manual-executions/:executionId/recipients/:recipientId', async (request, reply) => {
    const params = request.params as { campaignId: string; executionId: string; recipientId: string }
    const body = request.body as { status?: string; note?: string; skipReason?: string }
    const status = body.status?.trim().toUpperCase()
    const allowed = ['OPENED', 'SENT', 'SKIPPED', 'RESPONDED', 'BOOKED']
    if (!status || !communicationStatuses.includes(status as CommunicationStatus) || !allowed.includes(status)) {
      return reply.status(400).send({ message: 'Estado de comunicación inválido' })
    }
    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.campaignId), select: { id: true, businessId: true, deliveryMode: true } })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.deliveryMode !== 'MANUAL_ASSISTED') return reply.status(409).send({ message: 'Esta campaña usa envío automático por Meta' })
    try {
      await manualCampaignCommunicationService.transition({
        executionId: params.executionId,
        recipientId: params.recipientId,
        businessId: campaign.businessId,
        sourceId: campaign.id,
        status: status as CommunicationStatus,
        actorId: request.auth?.user.id ?? null,
        note: body.note?.trim().slice(0, 500) || null,
        skipReason: body.skipReason?.trim().slice(0, 200) || null
      })
      const execution = await loadManualCampaignExecutionViewModel(params.executionId, campaign.businessId)
      if (!execution || execution.sourceId !== campaign.id) return reply.status(404).send({ message: 'No encontré esa ejecución manual' })
      return execution
    } catch (error) {
      return reply.status(409).send({ message: error instanceof Error ? error.message : 'No pude actualizar el destinatario' })
    }
  })

  app.post('/campaigns/:id/execute-one-time', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: {
        whatsappTemplate: true,
        manualRecipients: {
          include: { customer: { select: { id: true, name: true, phone: true } } }
        }
      }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.deliveryMode !== 'AUTOMATIC_API') return reply.status(409).send({ message: 'Esta campaña está configurada como manual asistida' })
    if (campaign.channel !== 'WHATSAPP') return reply.status(409).send({ message: 'Sólo está disponible el canal WhatsApp para campañas' })
    if (campaign.type !== 'ONE_TIME') return reply.status(400).send({ message: 'Solo las campanas puntuales pueden ejecutarse una sola vez' })
    if (campaign.scheduleMode === 'SCHEDULED' && campaign.scheduledAt && campaign.scheduledAt > new Date()) {
      return reply.status(409).send({ message: 'La campana todavia no alcanzo su fecha programada' })
    }
    if (!campaign.whatsappTemplateId || !campaign.whatsappTemplate) return reply.status(400).send({ message: 'Selecciona una plantilla aprobada antes de enviar' })
    if (campaign.whatsappTemplate.status !== 'APPROVED') return reply.status(400).send({ message: 'La plantilla debe estar aprobada por Meta' })
    if (normalizeWhatsAppTemplateCategory(campaign.whatsappTemplate.category) !== 'MARKETING') return reply.status(400).send({ message: 'El envío automático exige una plantilla MARKETING aprobada' })
    const gate = await assertBusinessCanSendWhatsApp(campaign.businessId, 'CAMPAIGN')
    if (!gate.allowed) return reply.status(409).send({ message: gate.message })

    const previousRealDeliveries = await prisma.campaignDelivery.count({
      where: { campaignId: campaign.id, status: { notIn: ['FAILED', 'CANCELLED'] } }
    })
    if (previousRealDeliveries > 0 || campaign.status === 'FINISHED') {
      return reply.status(409).send({ message: 'Esta campana puntual ya fue ejecutada' })
    }

    const audience = await calculateCampaignAudience(campaign)
    if (!audience.included.length) return reply.status(400).send({ message: 'No hay destinatarios habilitados para enviar' })
    const budgetLimit = budgetLimitedQuantity(campaign.budgetLimit, campaign.whatsappTemplate.category, audience.included.length)
    if (budgetLimit === 0) return reply.status(400).send({ message: 'El presupuesto no alcanza para enviar ni un mensaje' })
    const recipients = audience.included.slice(0, budgetLimit ?? audience.included.length)
    if (audience.included.length > recipients.length) {
      return reply.status(400).send({ message: 'El presupuesto solo alcanza para ' + recipients.length + ' de ' + audience.included.length + ' destinatarios. Ajusta el presupuesto antes de enviar.' })
    }

    const summary = await sendCampaignRecipients({ campaign, template: campaign.whatsappTemplate, recipients })

    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'FINISHED' }
    })

    return { status: 'FINISHED', ...summary }
  })

  app.post('/campaigns/:id/process-automated', async (request, reply) => {
    if (AUTOMATED_CAMPAIGNS_TEMPORARILY_DISABLED) return reply.status(409).send({ message: 'Las campañas automáticas están pausadas temporalmente.' })
    const params = request.params as { id: string }
    const body = (request.body ?? {}) as { limit?: number | string }
    const requestedLimit = Math.max(1, Math.min(100, Number(body.limit ?? 25) || 25))
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: {
        whatsappTemplate: true,
        manualRecipients: {
          include: { customer: { select: { id: true, name: true, phone: true } } }
        }
      }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    if (campaign.deliveryMode !== 'AUTOMATIC_API') return reply.status(409).send({ message: 'Esta campaña está configurada como manual asistida' })
    if (campaign.channel !== 'WHATSAPP') return reply.status(409).send({ message: 'Sólo está disponible el canal WhatsApp para campañas' })
    if (campaign.type !== 'AUTOMATED') return reply.status(400).send({ message: 'Solo las campanas automaticas usan este procesador' })
    if (campaign.status !== 'ACTIVE') return reply.status(400).send({ message: 'La campana automatica debe estar activa' })
    if (campaign.scheduleMode === 'SCHEDULED' && campaign.scheduledAt && campaign.scheduledAt > new Date()) {
      return reply.status(409).send({ message: 'La campana todavia no alcanzo su fecha programada' })
    }
    if (!campaign.whatsappTemplateId || !campaign.whatsappTemplate) return reply.status(400).send({ message: 'Selecciona una plantilla aprobada antes de enviar' })
    if (campaign.whatsappTemplate.status !== 'APPROVED') return reply.status(400).send({ message: 'La plantilla debe estar aprobada por Meta' })
    if (normalizeWhatsAppTemplateCategory(campaign.whatsappTemplate.category) !== 'MARKETING') return reply.status(400).send({ message: 'El envío automático exige una plantilla MARKETING aprobada' })
    const gate = await assertBusinessCanSendWhatsApp(campaign.businessId, 'CAMPAIGN')
    if (!gate.allowed) return reply.status(409).send({ message: gate.message })

    const audience = await calculateCampaignAudience(campaign)
    if (!audience.included.length) return { status: 'COMPLETED', sent: 0, failed: 0, total: 0, message: 'No hay destinatarios listos' }
    const budgetLimit = budgetLimitedQuantity(campaign.budgetLimit, campaign.whatsappTemplate.category, audience.included.length)
    if (budgetLimit === 0) return reply.status(400).send({ message: 'El presupuesto no alcanza para enviar ni un mensaje' })
    const recipients = audience.included.slice(0, Math.min(requestedLimit, budgetLimit ?? audience.included.length))
    const excludedCount = Object.values(audience.excluded).reduce((total, count) => total + Number(count || 0), 0)
    const now = new Date()

    const run = await prisma.campaignRun.create({
      data: {
        businessId: campaign.businessId,
        campaignId: campaign.id,
        mode: 'REAL',
        status: 'RUNNING',
        candidateCount: audience.total + excludedCount,
        eligibleCount: recipients.length,
        excludedCount,
        exclusionSummary: audience.excluded,
        configurationSnapshot: {
          type: campaign.type,
          channel: campaign.channel,
          segment: campaign.segment,
          segmentDays: campaign.segmentDays,
          priority: campaign.priority,
          maxAttempts: campaign.maxAttempts,
          retryIntervalDays: campaign.retryIntervalDays,
          cooldownDays: campaign.cooldownDays,
          respectCooldown: campaign.respectCooldown,
          budgetLimit: campaign.budgetLimit,
          templateName: campaign.whatsappTemplate.metaName,
          templateLanguage: campaign.whatsappTemplate.language,
          templateId: campaign.whatsappTemplate.metaId
        }
      }
    })

    const summary = await sendCampaignRecipients({ campaign, template: campaign.whatsappTemplate, recipients, runId: run.id, now })
    await prisma.campaignRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', completedAt: new Date() } })
    return { status: 'COMPLETED', runId: run.id, ...summary }
  })

  app.post('/campaign-jobs/process-retries', async (request, reply) => {
    if (AUTOMATED_CAMPAIGNS_TEMPORARILY_DISABLED) return reply.status(409).send({ message: 'Los reintentos de campañas automáticas están pausados temporalmente.' })
    const body = (request.body ?? {}) as { limit?: number | string }
    const limit = Math.max(1, Math.min(100, Number(body.limit ?? 100) || 100))
    const now = new Date()
    const jobs = await prisma.campaignJob.findMany({
      where: {
        status: 'FAILED',
        retryCount: { lt: 3 },
        nextAttemptAt: { lte: now },
        campaign: {
          deliveryMode: 'AUTOMATIC_API',
          channel: 'WHATSAPP',
          type: 'AUTOMATED',
          status: 'ACTIVE',
          business: activeRuntimeBusinessWhere(),
          whatsappTemplate: { status: 'APPROVED' }
        }
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        campaign: { include: { whatsappTemplate: true } }
      },
      orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
      take: limit
    })
    let sent = 0
    let failed = 0
    for (const job of jobs) {
      if (isSimulatorBookingCommunication({ customerId: job.customerId, phone: job.customer.phone })) continue
      if (job.retryCount >= job.maxRetries || !job.campaign.whatsappTemplate) continue
      const gate = await assertBusinessCanSendWhatsApp(job.businessId, 'CAMPAIGN')
      if (!gate.allowed) {
        failed += 1
        continue
      }
      const template = job.campaign.whatsappTemplate
      const context = await buildTemplateVariableContext({ businessId: job.businessId, customerId: job.customerId })
      const resolved = resolveWhatsAppTemplateVariables({ body: template.body, category: template.category, context })
      const invalid = [...resolved.unsupported, ...resolved.missing]
      const result = invalid.length
        ? { sent: false as const, reason: 'Faltan variables: ' + invalid.join(', '), to: job.customer.phone }
        : await whatsappCloudApi.sendTemplateMessage({
            businessId: job.businessId,
            to: job.customer.phone,
            templateName: template.metaName,
            languageCode: template.language,
            bodyParameters: resolved.bodyParameters,
            headerImageDataUrl: template.imageUrl
          })
      const nextRetryCount = job.retryCount + 1
      const status = result.sent ? 'SENT' : 'FAILED'
      const providerMessageId = result.sent ? extractProviderMessageId(result.response) : null
      const failureMessage = !result.sent
        ? ('errorMessage' in result ? result.errorMessage : undefined) || ('reason' in result ? result.reason : undefined) || 'No se pudo enviar'
        : null
      const [, delivery] = await prisma.$transaction([
        prisma.campaignJob.update({
          where: { id: job.id },
          data: {
            status,
            retryCount: nextRetryCount,
            nextAttemptAt: result.sent ? now : new Date(now.getTime() + retryDelayMinutes(nextRetryCount) * 60_000)
          }
        }),
        prisma.campaignDelivery.create({
          data: {
            businessId: job.businessId,
            campaignId: job.campaignId,
            customerId: job.customerId,
            status,
            attemptNumber: job.attemptNumber,
            providerMessageId,
            sentAt: now
          }
        })
      ])
      await recordCommunicationAttempt.execute({
        businessId: job.businessId,
        customerId: job.customerId,
        customerName: job.customer.name,
        phone: job.customer.phone,
        message: resolved.previewText,
        sourceType: 'CAMPAIGN',
        sourceId: job.campaignId,
        sourceDeliveryId: delivery.id,
        purpose: 'PROMOTIONAL',
        mode: 'WHATSAPP_API',
        status,
        providerMessageId,
        failureReason: failureMessage,
        occurredAt: now,
        metadata: { campaignRunId: job.runId, retryCount: nextRetryCount }
      })
      if (result.sent) sent += 1
      else failed += 1
    }
    return { sent, failed, total: sent + failed }
  })

  app.post('/reminder-automations/process-due', async (request, reply) => {
    const body = request.body as { businessId?: string; limit?: number | string }
    const businessId = body.businessId?.trim()
    const limit = Math.max(1, Math.min(100, Number(body.limit ?? 25) || 25))
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    return processDueReminderDeliveries({ businessId, limit })
  })

  app.get('/campaigns/:id/simulations/latest', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id), select: { id: true } })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')

    const run = await prisma.campaignRun.findFirst({
      where: { campaignId: campaign.id, mode: 'SIMULATION' },
      include: {
        jobs: {
          include: { customer: { select: { id: true, name: true, phone: true } } },
          orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
          take: 100
        }
      },
      orderBy: { createdAt: 'desc' }
    })
    return { run }
  })

  app.post('/campaigns/:id/simulate', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({
      where: authorizedCampaignWhere(request.auth!.user, params.id),
      include: {
        manualRecipients: {
          include: { customer: { select: { id: true, name: true, phone: true } } }
        }
      }
    })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')

    const audience = await calculateCampaignAudience(campaign)
    const excludedCount = Object.values(audience.excluded).reduce((total, count) => total + Number(count || 0), 0)
    const candidateCount = audience.total + excludedCount
    const now = new Date()
    const latestDeliveries = audience.included.length
      ? await prisma.campaignDelivery.findMany({
          where: { campaignId: campaign.id, customerId: { in: audience.included.map((customer) => customer.id) } },
          orderBy: { sentAt: 'desc' }
        })
      : []
    const attemptsByCustomer = new Map<string, number>()
    for (const delivery of latestDeliveries) {
      if (!attemptsByCustomer.has(delivery.customerId)) attemptsByCustomer.set(delivery.customerId, delivery.attemptNumber)
    }

    const run = await prisma.$transaction(async (tx) => {
      const createdRun = await tx.campaignRun.create({
        data: {
          businessId: campaign.businessId,
          campaignId: campaign.id,
          mode: 'SIMULATION',
          status: 'COMPLETED',
          candidateCount,
          eligibleCount: audience.total,
          excludedCount,
          exclusionSummary: audience.excluded,
          configurationSnapshot: {
            type: campaign.type,
            channel: campaign.channel,
            segment: campaign.segment,
            segmentDays: campaign.segmentDays,
            priority: campaign.priority,
            maxAttempts: campaign.maxAttempts,
            retryIntervalDays: campaign.retryIntervalDays,
            cooldownDays: campaign.cooldownDays,
            respectCooldown: campaign.respectCooldown,
            budgetLimit: campaign.budgetLimit,
            scheduleMode: campaign.scheduleMode,
            scheduledAt: campaign.scheduledAt?.toISOString() ?? null,
            templateName: campaign.templateName,
            templateLanguage: campaign.templateLanguage,
            templateId: campaign.templateId,
            templateStatus: campaign.templateStatus
          },
          completedAt: now
        }
      })
      if (audience.included.length) {
        await tx.campaignJob.createMany({
          data: audience.included.map((customer, index) => ({
            businessId: campaign.businessId,
            campaignId: campaign.id,
            runId: createdRun.id,
            customerId: customer.id,
            status: 'READY',
            attemptNumber: (attemptsByCustomer.get(customer.id) ?? 0) + 1,
            retryCount: 0,
            maxRetries: 3,
            nextAttemptAt: campaign.scheduleMode === 'SCHEDULED' && campaign.scheduledAt && campaign.scheduledAt > now
              ? campaign.scheduledAt
              : new Date(now.getTime() + index * 1000),
            idempotencyKey: 'simulation:' + createdRun.id + ':' + (customer.recipientKey || customer.id)
          }))
        })
      }
      return createdRun
    })

    return prisma.campaignRun.findUnique({
      where: { id: run.id },
      include: {
        jobs: {
          include: { customer: { select: { id: true, name: true, phone: true } } },
          orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
          take: 100
        }
      }
    })
  })

  app.get('/campaigns/:id/deliveries', async (request, reply) => {
    const params = request.params as { id: string }
    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id) })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')

    return prisma.campaignDelivery.findMany({
      where: { campaignId: campaign.id },
      include: { customer: { select: { id: true, name: true, phone: true } } },
      orderBy: { sentAt: 'desc' },
      take: 500
    })
  })

  app.post('/campaigns/:id/deliveries', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { customerId?: string; providerMessageId?: string; sentAt?: string }
    const customerId = body.customerId?.trim()
    if (!customerId) return reply.status(400).send({ message: 'customerId es requerido' })

    const campaign = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id) })
    if (!campaign) return sendAuthorizationFailure(reply, 'notFound')
    const customer = await prisma.customer.findFirst({ where: { id: customerId, businessId: campaign.businessId } })
    if (!customer) return reply.status(404).send({ message: 'No encontre ese cliente' })

    const sentAt = body.sentAt ? new Date(body.sentAt) : new Date()
    if (Number.isNaN(sentAt.getTime())) return reply.status(400).send({ message: 'Fecha de envio invalida' })

    const lastVisit = campaign.restartAfterVisit
      ? await prisma.appointment.findFirst({
          where: {
            customerId,
            professional: { businessId: campaign.businessId },
            status: { notIn: ['CANCELLED', 'NO_SHOW'] },
            startAt: { lte: sentAt }
          },
          orderBy: { startAt: 'desc' },
          select: { startAt: true }
        })
      : null
    const previousAttempts = await prisma.campaignDelivery.count({
      where: {
        campaignId: campaign.id,
        customerId,
        status: { notIn: ['FAILED', 'CANCELLED'] },
        ...(lastVisit ? { sentAt: { gt: lastVisit.startAt } } : {})
      }
    })

    const delivery = await prisma.campaignDelivery.create({
      data: {
        businessId: campaign.businessId,
        campaignId: campaign.id,
        customerId,
        status: 'SENT',
        attemptNumber: previousAttempts + 1,
        providerMessageId: body.providerMessageId?.trim() || null,
        sentAt
      }
    })
    const context = await buildTemplateVariableContext({ businessId: campaign.businessId, customerId })
    const resolved = resolveWhatsAppTemplateVariables({ body: campaign.message, category: 'MARKETING', context })
    await recordCommunicationAttempt.execute({
      businessId: campaign.businessId,
      customerId,
      customerName: customer.name,
      phone: customer.phone,
      message: resolved.previewText,
      sourceType: 'CAMPAIGN',
      sourceId: campaign.id,
      sourceDeliveryId: delivery.id,
      purpose: 'PROMOTIONAL',
      mode: 'WHATSAPP_MANUAL',
      status: 'SENT',
      providerMessageId: delivery.providerMessageId,
      failureReason: null,
      occurredAt: sentAt
    })
    return delivery
  })

  app.patch('/campaign-deliveries/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { status?: string }
    const status = body.status?.trim().toUpperCase()
    const allowed = ['SENT', 'DELIVERED', 'READ', 'RESPONDED', 'BOOKED', 'FAILED', 'CANCELLED']
    if (!status || !allowed.includes(status)) {
      return reply.status(400).send({ message: 'Estado de entrega invalido' })
    }
    const current = await loadAuthorizedCampaignDelivery(prisma, request.auth!.user, params.id)
    if (!current) return sendAuthorizationFailure(reply, 'notFound')

    const changedAt = new Date()
    const updated = await prisma.campaignDelivery.update({
      where: { id: current.id },
      data: {
        status,
        ...(status === 'DELIVERED' ? { deliveredAt: changedAt } : {}),
        ...(status === 'READ' ? { deliveredAt: current.deliveredAt ?? changedAt, readAt: changedAt } : {}),
        ...(status === 'RESPONDED' ? { respondedAt: changedAt } : {}),
        ...(status === 'BOOKED' ? { bookedAt: changedAt } : {})
      }
    })
    const commonRecipient = await prisma.communicationRecipient.findUnique({ where: { sourceDeliveryId: current.id }, select: { id: true } })
    if (commonRecipient && communicationStatuses.includes(status as CommunicationStatus)) {
      await communicationService.transitionRecipient({
        recipientId: commonRecipient.id,
        businessId: current.businessId,
        status: status as CommunicationStatus,
        actorId: request.auth?.user.id ?? null
      })
    }
    return updated
  })

  app.patch('/customers/:customerId/marketing-preference', async (request, reply) => {
    const params = request.params as { customerId: string }
    const body = request.body as { businessId?: string; status?: string; source?: string }
    const businessId = body.businessId?.trim()
    const status = body.status?.trim().toUpperCase()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    if (!status || !['ACTIVE', 'NOT_AUTHORIZED', 'DECLINED', 'OPTED_OUT'].includes(status)) {
      return reply.status(400).send({ message: 'Estado de marketing invalido' })
    }

    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const customer = await loadAuthorizedCustomer(prisma, authUser, params.customerId)
    if (!customer || customer.businessId !== businessId) return sendAuthorizationFailure(reply, 'notFound')

    const preference = await prisma.$transaction(async (transaction) => {
      const scopedCustomer = await loadAuthorizedCustomer(transaction, authUser, params.customerId)
      if (!scopedCustomer || scopedCustomer.businessId !== businessId) return null
      return transaction.customerMarketingPreference.upsert({
        where: { businessId_customerId: { businessId, customerId: scopedCustomer.id } },
        create: {
          businessId,
          customerId: scopedCustomer.id,
          status,
          source: body.source?.trim().toUpperCase() || 'MANUAL',
          optedInAt: status === 'ACTIVE' ? new Date() : null,
          declinedAt: status === 'DECLINED' ? new Date() : null,
          optedOutAt: status === 'OPTED_OUT' ? new Date() : null
        },
        update: {
          status,
          source: body.source?.trim().toUpperCase() || 'MANUAL',
          ...(status === 'ACTIVE' ? { optedInAt: new Date() } : {}),
          declinedAt: status === 'DECLINED' ? new Date() : null,
          optedOutAt: status === 'OPTED_OUT' ? new Date() : null
        }
      })
    })
    if (!preference) return sendAuthorizationFailure(reply, 'conflict')
    return preference
  })

  app.get('/customers/:customerId/marketing-preference', async (request, reply) => {
    const params = request.params as { customerId: string }
    const query = request.query as { businessId?: string }
    const businessId = query.businessId?.trim()
    if (!businessId) return reply.status(400).send({ message: 'businessId es requerido' })
    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const customer = await loadAuthorizedCustomer(prisma, authUser, params.customerId)
    if (!customer || customer.businessId !== businessId) return sendAuthorizationFailure(reply, 'notFound')
    const preference = await prisma.customerMarketingPreference.findUnique({
      where: { businessId_customerId: { businessId, customerId: customer.id } }
    })
    return {
      customerId: params.customerId,
      status: preference?.status ?? 'NOT_AUTHORIZED',
      source: preference?.source ?? 'DEFAULT',
      optedInAt: preference?.optedInAt ?? null,
      declinedAt: preference?.declinedAt ?? null,
      optedOutAt: preference?.optedOutAt ?? null,
      updatedAt: preference?.updatedAt ?? null
    }
  })

  app.delete('/campaigns/:id', async (request, reply) => {
    const params = request.params as { id: string }
    const current = await prisma.campaign.findFirst({ where: authorizedCampaignWhere(request.auth!.user, params.id) })
    if (!current) return sendAuthorizationFailure(reply, 'notFound')
    if (current.status === 'ACTIVE') {
      return reply.status(409).send({ message: 'Pausa la campana antes de eliminarla' })
    }

    await prisma.campaign.delete({ where: { id: params.id } })
    return { deleted: true }
  })
}

async function automaticCampaignReadiness(businessId: string, whatsappTemplateId: string | null) {
  if (!whatsappTemplateId) return { allowed: false, message: 'Selecciona una plantilla MARKETING aprobada antes de activar el envío automático' }
  const template = await prisma.whatsAppTemplate.findFirst({
    where: { id: whatsappTemplateId, businessId, status: 'APPROVED', category: 'MARKETING' },
    select: { id: true }
  })
  if (!template) return { allowed: false, message: 'El envío automático exige una plantilla MARKETING aprobada de este comercio' }
  return assertBusinessCanSendWhatsApp(businessId, 'CAMPAIGN')
}

function normalizeCampaignInput(body: CampaignInput, reply: FastifyReply, requireBusiness: true, requireSegmentDays = false) {
  const businessId = body.businessId?.trim()
  const name = body.name?.trim()
  const message = body.message?.trim()
  const imageUrl = normalizeCampaignImage(body.imageUrl)
  const templateName = normalizeTemplateName(body.templateName)
  const templateLanguage = body.templateLanguage?.trim() || 'es_AR'
  const templateId = body.templateId?.trim() || null
  const templateStatus = normalizeTemplateStatus(body.templateStatus)
  const templateRejectionReason = body.templateRejectionReason?.trim() || null
  const templateLastSyncedAt = body.templateLastSyncedAt ? new Date(body.templateLastSyncedAt) : null
  const whatsappTemplateId = body.whatsappTemplateId?.trim() || null
  const type = body.type?.trim().toUpperCase() || 'ONE_TIME'
  const deliveryMode = body.deliveryMode?.trim().toUpperCase() || 'MANUAL_ASSISTED'
  const channel = body.channel?.trim().toUpperCase() || 'WHATSAPP'
  const status = body.status?.trim().toUpperCase() || 'DRAFT'
  const segment = body.segment?.trim().toUpperCase() || 'ALL'
  const segmentLabel = body.segmentLabel?.trim() || 'Todos los clientes'
  const segmentDays = optionalInteger(body.segmentDays)
  const priority = integerOrDefault(body.priority, 2)
  const maxAttempts = integerOrDefault(body.maxAttempts, 2)
  const retryIntervalDays = integerOrDefault(body.retryIntervalDays, 30)
  const cooldownDays = integerOrDefault(body.cooldownDays, 30)
  const scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : null
  const scheduleMode = body.scheduleMode?.trim().toUpperCase() || (scheduledAt ? 'SCHEDULED' : 'IMMEDIATE')
  const budgetLimit = deliveryMode === 'MANUAL_ASSISTED' || body.budgetLimit === null || body.budgetLimit === undefined || body.budgetLimit === ''
    ? null
    : Number(body.budgetLimit)

  if (requireBusiness && !businessId) {
    reply.status(400).send({ message: 'businessId es requerido' })
    return null
  }
  if (!name) {
    reply.status(400).send({ message: 'El nombre de la campana es requerido' })
    return null
  }
  if (!message) {
    reply.status(400).send({ message: 'El mensaje es requerido' })
    return null
  }
  if (templateName === undefined) {
    reply.status(400).send({ message: 'El nombre de la plantilla debe usar minusculas, numeros y guiones bajos' })
    return null
  }
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(templateLanguage)) {
    reply.status(400).send({ message: 'El idioma de la plantilla debe tener formato es_AR o en_US' })
    return null
  }
  if (body.templateLastSyncedAt && Number.isNaN(templateLastSyncedAt?.getTime())) {
    reply.status(400).send({ message: 'Fecha de sincronizacion de plantilla invalida' })
    return null
  }
  if (body.imageUrl !== undefined && imageUrl === undefined) {
    reply.status(400).send({ message: 'La imagen debe ser PNG, JPG o WEBP y pesar hasta 2 MB' })
    return null
  }
  if (!CAMPAIGN_TYPES.includes(type as (typeof CAMPAIGN_TYPES)[number])) {
    reply.status(400).send({ message: 'Tipo de campana invalido' })
    return null
  }
  if (!CAMPAIGN_DELIVERY_MODES.includes(deliveryMode as (typeof CAMPAIGN_DELIVERY_MODES)[number])) {
    reply.status(400).send({ message: 'Modo de envío inválido' })
    return null
  }
  if (!CAMPAIGN_CHANNELS.includes(channel as (typeof CAMPAIGN_CHANNELS)[number])) {
    reply.status(400).send({ message: 'Canal invalido' })
    return null
  }
  if (!CAMPAIGN_STATUSES.includes(status as (typeof CAMPAIGN_STATUSES)[number])) {
    reply.status(400).send({ message: 'Estado invalido' })
    return null
  }
  if (!CAMPAIGN_SEGMENTS.includes(segment as (typeof CAMPAIGN_SEGMENTS)[number])) {
    reply.status(400).send({ message: 'Segmento invalido' })
    return null
  }
  if (requireSegmentDays && ['INACTIVE', 'ONE_TIME_VISITOR', 'NEW_CUSTOMER', 'WORKSHOP_INACTIVE'].includes(segment) && segmentDays === null) {
    reply.status(400).send({ message: 'Indica la cantidad de dias para este segmento' })
    return null
  }
  if (segmentDays !== null && (!Number.isInteger(segmentDays) || segmentDays < 1 || segmentDays > 730)) {
    reply.status(400).send({ message: 'Los dias del segmento deben estar entre 1 y 730' })
    return null
  }
  if (!Number.isInteger(priority) || priority < 1 || priority > 3) {
    reply.status(400).send({ message: 'La prioridad debe ser baja, media o alta' })
    return null
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    reply.status(400).send({ message: 'La cantidad de intentos debe estar entre 1 y 10' })
    return null
  }
  if (!Number.isInteger(retryIntervalDays) || retryIntervalDays < 1 || retryIntervalDays > 365) {
    reply.status(400).send({ message: 'El tiempo entre intentos debe estar entre 1 y 365 dias' })
    return null
  }
  if (!Number.isInteger(cooldownDays) || cooldownDays < 0 || cooldownDays > 365) {
    reply.status(400).send({ message: 'El descanso entre promociones debe estar entre 0 y 365 dias' })
    return null
  }
  if (body.scheduledAt && Number.isNaN(scheduledAt?.getTime())) {
    reply.status(400).send({ message: 'Fecha de programacion invalida' })
    return null
  }
  if (!['IMMEDIATE', 'SCHEDULED'].includes(scheduleMode)) {
    reply.status(400).send({ message: 'Modo de programacion invalido' })
    return null
  }
  if (scheduleMode === 'SCHEDULED' && !scheduledAt) {
    reply.status(400).send({ message: 'Selecciona la fecha y hora de programacion' })
    return null
  }
  if (status === 'SCHEDULED' && scheduleMode !== 'SCHEDULED') {
    reply.status(400).send({ message: 'Una campana programada necesita fecha y hora' })
    return null
  }
  if (deliveryMode === 'MANUAL_ASSISTED' && (type !== 'ONE_TIME' || scheduleMode !== 'IMMEDIATE')) {
    reply.status(400).send({ message: 'Por ahora el envío manual asistido sólo admite campañas puntuales al activar' })
    return null
  }
  if (budgetLimit !== null && (!Number.isInteger(budgetLimit) || budgetLimit < 0)) {
    reply.status(400).send({ message: 'El presupuesto debe ser un numero entero mayor o igual a 0' })
    return null
  }

  return {
    businessId: businessId!,
    name,
    message,
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    type,
    deliveryMode: deliveryMode as (typeof CAMPAIGN_DELIVERY_MODES)[number],
    channel,
    status,
    segment,
    segmentLabel,
    segmentDays,
    priority,
    maxAttempts,
    retryIntervalDays,
    cooldownDays,
    respectCooldown: body.respectCooldown ?? true,
    stopOnBooking: true,
    stopOnReply: true,
    restartAfterVisit: true,
    templateName,
    templateLanguage,
    templateId,
    templateStatus: templateName ? templateStatus : 'NOT_CREATED',
    templateRejectionReason: templateName ? templateRejectionReason : null,
    templateLastSyncedAt: templateName ? templateLastSyncedAt : null,
    whatsappTemplateId,
    scheduleMode,
    scheduledAt,
    budgetLimit
  }
}

function optionalInteger(value?: number | string | null) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : Number.NaN
}

function integerOrDefault(value: number | string | undefined, fallback: number) {
  if (value === undefined || value === '') return fallback
  return Number(value)
}

function normalizeCampaignImage(imageUrl?: string | null) {
  if (imageUrl === undefined) return undefined
  if (imageUrl === null || imageUrl.trim() === '') return null

  const normalized = imageUrl.trim()
  const isSupportedImage = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(normalized)
  return isSupportedImage && normalized.length <= 2_800_000 ? normalized : undefined
}

function normalizeTemplateName(templateName?: string | null) {
  if (templateName === undefined || templateName === null || templateName.trim() === '') return null
  const normalized = templateName.trim()
  return /^[a-z0-9_]{1,512}$/.test(normalized) ? normalized : undefined
}

function normalizeTemplateStatus(status?: string | null) {
  const normalized = status?.trim().toUpperCase() || 'NOT_CREATED'
  return /^[A-Z_]{2,40}$/.test(normalized) ? normalized : 'NOT_CREATED'
}

function extractProviderMessageId(response: unknown) {
  if (!response || typeof response !== 'object') return null
  const messages = (response as { messages?: Array<{ id?: unknown }> }).messages
  const id = Array.isArray(messages) ? messages[0]?.id : null
  return typeof id === 'string' ? id : null
}

function retryDelayMinutes(retryNumber: number) {
  return [15, 30, 60][Math.max(0, Math.min(2, retryNumber - 1))] ?? 60
}

function budgetLimitedQuantity(budgetLimit: number | null | undefined, category: string | null | undefined, requestedQuantity: number) {
  if (budgetLimit === null || budgetLimit === undefined || budgetLimit <= 0) return null
  const normalizedCategory = normalizeWhatsAppTemplateCategory(category) === 'UTILITY' ? 'UTILITY' : 'MARKETING'
  const rate = whatsappPricingRates.find((item) => item.country === 'AR' && item.category === normalizedCategory)
  const unitPrice = Number(rate?.estimatedUnitPrice || 0)
  if (unitPrice <= 0) return requestedQuantity
  return Math.min(requestedQuantity, Math.floor(budgetLimit / unitPrice))
}

async function sendCampaignRecipients(input: {
  campaign: {
    id: string
    businessId: string
    deliveryMode: 'MANUAL_ASSISTED' | 'AUTOMATIC_API'
    channel: string
    whatsappTemplateId: string | null
    restartAfterVisit: boolean
  }
  template: {
    id: string
    metaName: string
    language: string
    body: string
    category: string
    imageUrl: string | null
  }
  recipients: CampaignAudienceRecipient[]
  runId?: string
  now?: Date
}) {
  if (input.campaign.deliveryMode !== 'AUTOMATIC_API') {
    throw new Error('Una campaña manual nunca puede enviarse por la API de Meta')
  }
  if (input.campaign.channel !== 'WHATSAPP') throw new Error('Sólo WhatsApp puede enviarse por la API de campañas')
  const now = input.now ?? new Date()
  let sent = 0
  let failed = 0
  const results: Array<{ customerId: string; name: string; phone: string; status: 'SENT' | 'FAILED'; message?: string }> = []
  const previousDeliveries = input.recipients.length
    ? await prisma.campaignDelivery.findMany({
        where: { campaignId: input.campaign.id, customerId: { in: input.recipients.map((customer) => customer.id) } },
        orderBy: { sentAt: 'desc' }
      })
    : []
  const attemptsByCustomer = new Map<string, number>()
  for (const delivery of previousDeliveries) {
    if (!attemptsByCustomer.has(delivery.customerId)) attemptsByCustomer.set(delivery.customerId, delivery.attemptNumber)
  }

  for (const customer of input.recipients) {
    if (isSimulatorBookingCommunication({ customerId: customer.id, phone: customer.phone })) continue
    const workshop = workshopContextForAudienceRecipient(customer)
    const context = await buildTemplateVariableContext({ businessId: input.campaign.businessId, customerId: customer.id, workshop })
    const resolved = resolveWhatsAppTemplateVariables({
      body: input.template.body,
      category: input.template.category,
      context
    })
    const invalid = [...resolved.unsupported, ...resolved.missing]
    const result = invalid.length
      ? { sent: false as const, to: customer.phone, reason: 'Faltan variables: ' + invalid.join(', ') }
      : await whatsappCloudApi.sendTemplateMessage({
          businessId: input.campaign.businessId,
          to: customer.phone,
          templateName: input.template.metaName,
          languageCode: input.template.language,
          bodyParameters: resolved.bodyParameters,
          headerImageDataUrl: input.template.imageUrl
        })
    const status: 'SENT' | 'FAILED' = result.sent ? 'SENT' : 'FAILED'
    const providerMessageId = result.sent ? extractProviderMessageId(result.response) : null
    const attemptNumber = (attemptsByCustomer.get(customer.id) ?? 0) + 1
    const delivery = await prisma.campaignDelivery.create({
      data: {
        businessId: input.campaign.businessId,
        campaignId: input.campaign.id,
        customerId: customer.id,
        status,
        attemptNumber,
        providerMessageId,
        sentAt: now
      }
    })
    const failureMessage = !result.sent
      ? ('errorMessage' in result ? result.errorMessage : undefined) || ('reason' in result ? result.reason : undefined) || 'No se pudo enviar'
      : null
    await recordCommunicationAttempt.execute({
      businessId: input.campaign.businessId,
      customerId: customer.id,
      customerName: customer.name,
      phone: customer.phone,
      message: resolved.previewText,
      sourceType: 'CAMPAIGN',
      sourceId: input.campaign.id,
      sourceDeliveryId: delivery.id,
      purpose: 'PROMOTIONAL',
      mode: 'WHATSAPP_API',
      status,
      providerMessageId,
      failureReason: failureMessage,
      occurredAt: now,
      ...((input.runId || workshop) ? { metadata: { ...(input.runId ? { campaignRunId: input.runId } : {}), ...(workshop || {}) } } : {})
    })
    const runId = input.runId
    if (runId) {
      await prisma.campaignJob.create({
        data: {
          businessId: input.campaign.businessId,
          campaignId: input.campaign.id,
          runId,
          customerId: customer.id,
          status,
          attemptNumber,
          retryCount: 0,
          maxRetries: 3,
          nextAttemptAt: status === 'FAILED' ? new Date(now.getTime() + retryDelayMinutes(1) * 60_000) : now,
          idempotencyKey: 'real:' + runId + ':' + (customer.recipientKey || customer.id)
        }
      })
    }
    if (result.sent) sent += 1
    else failed += 1
    const resultRow = {
      customerId: customer.id,
      name: customer.name,
      phone: customer.phone,
      status
    }
    results.push(failureMessage ? { ...resultRow, message: failureMessage } : resultRow)
  }

  return { sent, failed, total: input.recipients.length, results }
}

function isApprovedMetaTemplate(status?: string | null) {
  const normalized = normalizeTemplateStatus(status)
  return normalized === 'APPROVED' || normalized === 'ACTIVE'
}

function preferredMetaTemplate<T extends { status?: string | null; language?: string | null }>(templates: T[], preferredLanguage?: string | null) {
  return [...templates].sort((a, b) => {
    const statusDiff = metaTemplateStatusRank(a.status) - metaTemplateStatusRank(b.status)
    if (statusDiff !== 0) return statusDiff
    const aLanguageMatch = preferredLanguage && a.language === preferredLanguage ? 0 : 1
    const bLanguageMatch = preferredLanguage && b.language === preferredLanguage ? 0 : 1
    return aLanguageMatch - bLanguageMatch
  })[0]
}

function metaTemplateStatusRank(status?: string | null) {
  const normalized = normalizeTemplateStatus(status)
  if (normalized === 'APPROVED' || normalized === 'ACTIVE') return 0
  if (normalized === 'PAUSED') return 1
  if (normalized === 'PENDING' || normalized === 'IN_APPEAL') return 2
  if (normalized === 'REJECTED' || normalized === 'DISABLED') return 3
  return 4
}

function normalizeWhatsAppTemplateCategory(category?: string | null): 'MARKETING' | 'UTILITY' | undefined {
  const normalized = category?.trim().toUpperCase()
  if (normalized === 'MARKETING') return 'MARKETING'
  if (normalized === 'UTILITY' || normalized === 'REMINDER' || normalized === 'RECORDATORIO') return 'UTILITY'
  return undefined
}

function supportedTemplateVariables(category?: string | null) {
  return normalizeWhatsAppTemplateCategory(category) === 'UTILITY'
    ? REMINDER_TEMPLATE_VARIABLES
    : MARKETING_TEMPLATE_VARIABLES
}

function unsupportedTemplateVariables(category: string | null | undefined, variables: string[]) {
  const allowed = new Set<string>(supportedTemplateVariables(category))
  return variables.filter((variable) => !allowed.has(variable))
}

function unsupportedTemplateVariablesMessage(category: string | null | undefined, variables: string[]) {
  const label = normalizeWhatsAppTemplateCategory(category) === 'UTILITY' ? 'Recordatorio' : 'Marketing'
  return 'Variables no compatibles para ' + label + ': ' + variables.map((variable) => '{{' + variable + '}}').join(', ')
}

function extractNamedTemplateVariables(text: string) {
  const variables = new Set<string>()
  for (const match of text.matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)) {
    const variable = match[1]
    if (variable) variables.add(variable)
  }
  return Array.from(variables)
}

function normalizeTemplateExamples(examples: Record<string, string> | undefined, variables: string[]) {
  const normalized: Record<string, string> = {}
  for (const variable of variables) {
    const value = examples?.[variable]?.trim()
    if (value) normalized[variable] = value.slice(0, 120)
  }
  return normalized
}

function parseTemplateExamples(exampleJson?: string | null) {
  if (!exampleJson) return {}
  try {
    const parsed = JSON.parse(exampleJson) as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}

function buildMetaTemplateBody(body: string, examples: Record<string, string>) {
  const variables = extractNamedTemplateVariables(body)
  const indexByVariable = new Map(variables.map((variable, index) => [variable, String(index + 1)]))
  const bodyText = body.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_match, variable: string) => {
    return '{{' + (indexByVariable.get(variable) || variable) + '}}'
  })
  return {
    bodyText,
    bodyExamples: variables
      .map((variable) => examples[variable])
      .filter((example): example is string => Boolean(example))
  }
}

type TemplateVariableContext = {
  customer?: { id: string; name: string; phone: string } | null
  lastVisitAt?: Date | null
  appointment?: {
    id: string
    startAt: Date
    customer: { id: string; name: string; phone: string }
    service: { name: string }
    professional: { name: string }
  } | null
  workshop?: {
    vehicleId: string
    plate: string
    overdueServicesText: string
    publicUrl: string | null
    lastVisitAt?: string | null
  } | null
}

async function buildTemplateVariableContext(input: {
  businessId: string
  customerId?: string
  appointmentId?: string
  workshop?: TemplateVariableContext['workshop']
}): Promise<TemplateVariableContext> {
  const appointment = input.appointmentId
    ? await prisma.appointment.findFirst({
        where: { id: input.appointmentId, professional: { businessId: input.businessId } },
        select: {
          id: true,
          startAt: true,
          customer: { select: { id: true, name: true, phone: true } },
          service: { select: { name: true } },
          professional: { select: { name: true } }
        }
      })
    : null
  const customerId = input.customerId || appointment?.customer.id
  const customer = customerId
      ? await prisma.customer.findFirst({
        where: { id: customerId, businessId: input.businessId },
        select: { id: true, name: true, phone: true }
      })
    : null
  const lastVisit = customer
    ? await prisma.appointment.findFirst({
        where: {
          customerId: customer.id,
          professional: { businessId: input.businessId },
          status: { notIn: ['CANCELLED', 'NO_SHOW'] },
          startAt: { lte: new Date() }
        },
        select: { startAt: true },
        orderBy: { startAt: 'desc' }
      })
    : null
  const workshopLastVisitAt = input.workshop?.lastVisitAt ? new Date(input.workshop.lastVisitAt) : null
  return {
    customer: customer || appointment?.customer || null,
    lastVisitAt: workshopLastVisitAt ?? lastVisit?.startAt ?? null,
    appointment,
    workshop: input.workshop ?? null
  }
}

function resolveWhatsAppTemplateVariables(input: { body: string; category?: string | null; context: TemplateVariableContext }) {
  const variables = extractNamedTemplateVariables(input.body)
  const unsupported = unsupportedTemplateVariables(input.category, variables)
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const variable of variables) {
    const value = resolveTemplateVariableValue(variable, input.context)
    if (value) values[variable] = value
    else if (!unsupported.includes(variable)) missing.push(variable)
  }
  const previewText = input.body.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_match, variable: string) => {
    return values[variable] || '{{' + variable + '}}'
  })
  return {
    variables,
    values,
    missing,
    unsupported,
    previewText,
    bodyParameters: variables.map((variable) => values[variable] || '')
  }
}

function resolveTemplateVariableValue(variable: string, context: TemplateVariableContext) {
  if (variable === 'nombre_cliente' || variable === 'usuario') return context.customer?.name?.trim() || null
  if (variable === 'fecha_ultima_visita') return context.lastVisitAt ? formatTemplateDate(context.lastVisitAt) : null
  if (variable === 'fecha_turno') return context.appointment?.startAt ? formatTemplateDate(context.appointment.startAt) : null
  if (variable === 'hora_turno') return context.appointment?.startAt ? formatTemplateTime(context.appointment.startAt) : null
  if (variable === 'servicio') return context.appointment?.service.name?.trim() || null
  if (variable === 'profesional') return context.appointment?.professional.name?.trim() || null
  if (variable === 'patente') return context.workshop?.plate?.trim() || null
  if (variable === 'servicios_vencidos') return context.workshop?.overdueServicesText?.trim() || null
  if (variable === 'enlace_historial') return context.workshop?.publicUrl?.trim() || null
  return null
}

function formatTemplateDate(date: Date) {
  return new Intl.DateTimeFormat('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires' }).format(date)
}

function formatTemplateTime(date: Date) {
  return new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Argentina/Buenos_Aires' }).format(date)
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'P2002')
}

function normalizeTemplateRejectionReason(reason?: string | null) {
  const normalized = reason?.trim()
  if (!normalized || normalized.toUpperCase() === 'NONE') return null
  return normalized
}

function uniqueCopyName(name: string) {
  const suffix = ' (copia)'
  return name.endsWith(suffix) ? name + ' 2' : name + suffix
}

async function replaceManualRecipients(campaignId: string, businessId: string, customerIds?: string[]) {
  const uniqueCustomerIds = Array.from(new Set((customerIds ?? []).map((id) => id.trim()).filter(Boolean)))
  const localCustomers = uniqueCustomerIds.length
    ? await prisma.customer.findMany({
        where: { id: { in: uniqueCustomerIds }, businessId },
        select: { id: true }
      })
    : []
  const localCustomerIds = localCustomers.map((customer) => customer.id)
  await prisma.$transaction([
    prisma.campaignManualRecipient.deleteMany({ where: { campaignId } }),
    ...(localCustomerIds.length
      ? [prisma.campaignManualRecipient.createMany({
          data: localCustomerIds.map((customerId) => ({ campaignId, customerId })),
          skipDuplicates: true
        })]
      : [])
  ])
}

type AudienceAppointment = {
  customerId: string
  startAt: Date
  status: string
  customer: { id: string; name: string; phone: string }
}

type CampaignAudienceRecipient = {
  id: string
  name: string
  phone: string
  lastVisitAt: string | null
  recipientKey?: string
  vehicleId?: string
  plate?: string
  overdueServices?: string[]
  overdueServicesText?: string
  publicUrl?: string | null
}

type CampaignAudienceResult = {
  total: number
  included: CampaignAudienceRecipient[]
  excluded: { missingPhone: number; withFutureAppointment: number }
  note: string
}

async function loadManualCampaignExecutionViewModel(executionId: string, businessId: string) {
  const [execution, statusRows, current] = await Promise.all([
    prisma.communicationExecution.findFirst({
      where: { id: executionId, businessId, sourceType: 'CAMPAIGN', mode: 'WHATSAPP_MANUAL' }
    }),
    prisma.communicationRecipient.groupBy({
      by: ['status'],
      where: { executionId, businessId },
      _count: { _all: true }
    }),
    prisma.communicationRecipient.findFirst({
      where: { executionId, businessId, status: { in: ['PENDING', 'OPENED'] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    })
  ])
  if (!execution) return null
  return toManualCommunicationExecutionSummary(
    execution,
    statusRows.map((row) => ({ status: row.status, count: row._count._all })),
    current
  )
}

function isWorkshopCampaignSegment(segment: string) {
  return segment === 'WORKSHOP_MAINTENANCE_DUE' || segment === 'WORKSHOP_INACTIVE'
}

function workshopContextForAudienceRecipient(customer: CampaignAudienceRecipient): NonNullable<TemplateVariableContext['workshop']> | null {
  if (!customer.vehicleId || !customer.plate) return null
  return {
    vehicleId: customer.vehicleId,
    plate: customer.plate,
    overdueServicesText: customer.overdueServicesText || '',
    publicUrl: customer.publicUrl || null,
    lastVisitAt: customer.lastVisitAt
  }
}

type AudienceCampaign = {
  type: string
  segment: string
  segmentDays: number | null
  stopOnBooking: boolean
  manualRecipients?: Array<{ customer: { id: string; name: string; phone: string } }>
}

type EligibilityCampaign = AudienceCampaign & {
  id: string
  priority: number
  maxAttempts: number
  retryIntervalDays: number
  cooldownDays: number
  respectCooldown: boolean
  stopOnReply: boolean
  restartAfterVisit: boolean
}

type MarketingPreferenceRow = {
  customerId: string
  status: string
}

type CampaignDeliveryRow = {
  campaignId: string
  customerId: string
  sentAt: Date
  respondedAt: Date | null
  bookedAt: Date | null
}

async function calculateCampaignAudience(campaign: EligibilityCampaign & {
  businessId: string
  createdAt: Date
  manualRecipients?: Array<{ customer: { id: string; name: string; phone: string } }>
}) {
  let appointments: (AudienceAppointment & { id: string })[] | null = null
  const loadAppointments = async () => {
    if (appointments) return appointments
    appointments = await prisma.appointment.findMany({
      where: { professional: { businessId: campaign.businessId } },
      select: {
        id: true,
        customerId: true,
        startAt: true,
        status: true,
        customer: { select: { id: true, name: true, phone: true } }
      },
      orderBy: { startAt: 'asc' }
    })
    appointments = appointments.filter(appointment => !isSimulatorBookingCommunication({ appointmentId: appointment.id, customerId: appointment.customer.id, phone: appointment.customer.phone }))
    return appointments
  }

  const business = await prisma.business.findUnique({ where: { id: campaign.businessId }, select: { businessType: true } })
  const baseAudience: CampaignAudienceResult = campaign.segment === 'WORKSHOP_MAINTENANCE_DUE'
    ? await loadWorkshopMaintenanceDueAudience(campaign.businessId)
    : campaign.segment === 'WORKSHOP_INACTIVE' || (campaign.segment === 'INACTIVE' && business?.businessType === 'WORKSHOP')
      ? await loadWorkshopInactiveAudience(campaign.businessId, campaign.segmentDays ?? 180)
      : buildAudiencePreview(campaign, await loadAppointments())
  baseAudience.included = baseAudience.included.filter(customer => !isSimulatorBookingCommunication({ customerId: customer.id, phone: customer.phone }))
  const candidateIds = Array.from(new Set(baseAudience.included.map((customer) => customer.id)))
  if (!candidateIds.length) return {
    ...baseAudience,
    excluded: {
      ...baseAudience.excluded,
      marketingNotAuthorized: 0,
      higherPriorityCampaign: 0,
      promotionCooldown: 0,
      retryWindow: 0,
      attemptLimit: 0,
      replied: 0,
      booked: 0
    }
  }

  const [preferences, deliveries, competingCampaigns] = await Promise.all([
    prisma.customerMarketingPreference.findMany({
      where: { businessId: campaign.businessId, customerId: { in: candidateIds } }
    }),
    prisma.campaignDelivery.findMany({
      where: {
        businessId: campaign.businessId,
        customerId: { in: candidateIds },
        status: { notIn: ['FAILED', 'CANCELLED'] }
      },
      orderBy: { sentAt: 'desc' }
    }),
    prisma.campaign.findMany({
      where: {
        businessId: campaign.businessId,
        type: 'AUTOMATED',
        status: 'ACTIVE',
        id: { not: campaign.id }
      }
    })
  ])

  const higherPriorityCustomerIds = new Set<string>()
  for (const competitor of competingCampaigns) {
    const competitorWins = competitor.priority > campaign.priority ||
      (competitor.priority === campaign.priority && competitor.createdAt < campaign.createdAt)
    if (!competitorWins) continue
    const competitorBaseAudience: CampaignAudienceResult = competitor.segment === 'WORKSHOP_MAINTENANCE_DUE'
      ? await loadWorkshopMaintenanceDueAudience(campaign.businessId)
      : competitor.segment === 'WORKSHOP_INACTIVE' || (competitor.segment === 'INACTIVE' && business?.businessType === 'WORKSHOP')
        ? await loadWorkshopInactiveAudience(campaign.businessId, competitor.segmentDays ?? 180)
        : buildAudiencePreview(competitor, await loadAppointments())
    const eligibleCompetitorAudience = applyCampaignEligibility({
      campaign: competitor,
      baseAudience: competitorBaseAudience,
      preferences,
      deliveries,
      higherPriorityCustomerIds: new Set<string>()
    })
    for (const customer of eligibleCompetitorAudience.included) {
      higherPriorityCustomerIds.add(customer.id)
    }
  }

  return applyCampaignEligibility({ campaign, baseAudience, preferences, deliveries, higherPriorityCustomerIds })
}

function buildAudiencePreview(campaign: AudienceCampaign, appointments: AudienceAppointment[]): CampaignAudienceResult {
  const now = new Date()
  const customers = new Map<string, {
    id: string
    name: string
    phone: string
    visits: Date[]
    hasFutureAppointment: boolean
  }>()

  if (campaign.segment === 'MANUAL') {
    for (const recipient of campaign.manualRecipients ?? []) {
      customers.set(recipient.customer.id, {
        id: recipient.customer.id,
        name: recipient.customer.name,
        phone: recipient.customer.phone,
        visits: [],
        hasFutureAppointment: false
      })
    }
  }

  for (const appointment of appointments) {
    if (campaign.segment === 'MANUAL' && !customers.has(appointment.customerId)) continue
    const customer = customers.get(appointment.customerId) ?? {
      id: appointment.customer.id,
      name: appointment.customer.name,
      phone: appointment.customer.phone,
      visits: [],
      hasFutureAppointment: false
    }
    const active = appointment.status !== 'CANCELLED' && appointment.status !== 'NO_SHOW'
    if (active && appointment.startAt > now) customer.hasFutureAppointment = true
    if (active && (appointment.status === 'COMPLETED' || appointment.startAt <= now)) {
      customer.visits.push(appointment.startAt)
    }
    customers.set(appointment.customerId, customer)
  }

  let missingPhone = 0
  let withFutureAppointment = 0
  const included = Array.from(customers.values()).filter((customer) => {
    if (!isUsableCampaignPhone(customer.phone)) {
      missingPhone += 1
      return false
    }

    const visits = customer.visits.sort((left, right) => left.getTime() - right.getTime())
    const lastVisit = visits.at(-1)
    const firstVisit = visits[0]
    const daysSinceLastVisit = lastVisit ? daysBetween(lastVisit, now) : null
    const daysSinceFirstVisit = firstVisit ? daysBetween(firstVisit, now) : null
    const mustExcludeFuture = ['AT_RISK', 'INACTIVE', 'ONE_TIME_VISITOR'].includes(campaign.segment) ||
      (campaign.type === 'AUTOMATED' && campaign.stopOnBooking)
    if (mustExcludeFuture && customer.hasFutureAppointment) {
      withFutureAppointment += 1
      return false
    }

    if (campaign.segment === 'ALL') return visits.length > 0
    if (campaign.segment === 'MANUAL') return true
    if (campaign.segment === 'INACTIVE' || campaign.segment === 'INACTIVE_90') {
      const requiredDays = campaign.segment === 'INACTIVE_90' ? 90 : campaign.segmentDays ?? 45
      return daysSinceLastVisit !== null && daysSinceLastVisit >= requiredDays
    }
    if (campaign.segment === 'ONE_TIME_VISITOR') {
      return visits.length === 1 && daysSinceLastVisit !== null && daysSinceLastVisit >= (campaign.segmentDays ?? 45)
    }
    if (campaign.segment === 'NEW_CUSTOMER') {
      return visits.length > 0 && daysSinceFirstVisit !== null && daysSinceFirstVisit <= (campaign.segmentDays ?? 30)
    }
    if (campaign.segment === 'AT_RISK' || campaign.segment === 'FREQUENT') {
      if (visits.length < 2 || daysSinceLastVisit === null) return false
      const gaps = visits.slice(1).map((visit, index) => daysBetween(visits[index]!, visit))
      const averageGap = Math.round(gaps.reduce((total, gap) => total + gap, 0) / gaps.length)
      const expectedReturnDays = Math.max(14, Math.round(averageGap * 1.25))
      return campaign.segment === 'AT_RISK'
        ? daysSinceLastVisit > expectedReturnDays
        : daysSinceLastVisit <= expectedReturnDays
    }
    if (campaign.segment === 'NO_FUTURE_APPOINTMENT') return visits.length > 0 && !customer.hasFutureAppointment
    return false
  })

  return {
    total: included.length,
    included: included.map((customer) => ({
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      lastVisitAt: customer.visits.at(-1)?.toISOString() ?? null
    })),
    excluded: {
      missingPhone,
      withFutureAppointment
    },
    note: 'Vista previa calculada con visitas realizadas y proximos turnos.'
  }
}

function applyCampaignEligibility(input: {
  campaign: EligibilityCampaign
  baseAudience: CampaignAudienceResult
  preferences: MarketingPreferenceRow[]
  deliveries: CampaignDeliveryRow[]
  higherPriorityCustomerIds: Set<string>
}) {
  const now = new Date()
  const preferenceByCustomer = new Map(input.preferences.map((preference) => [preference.customerId, preference.status]))
  const deliveriesByCustomer = new Map<string, CampaignDeliveryRow[]>()
  for (const delivery of input.deliveries) {
    const rows = deliveriesByCustomer.get(delivery.customerId) ?? []
    rows.push(delivery)
    deliveriesByCustomer.set(delivery.customerId, rows)
  }

  const excluded = {
    ...input.baseAudience.excluded,
    marketingNotAuthorized: 0,
    higherPriorityCampaign: 0,
    promotionCooldown: 0,
    retryWindow: 0,
    attemptLimit: 0,
    replied: 0,
    booked: 0
  }

  const included = input.baseAudience.included.filter((customer) => {
    if (preferenceByCustomer.get(customer.id) !== 'ACTIVE') {
      excluded.marketingNotAuthorized += 1
      return false
    }
    const deliveries = deliveriesByCustomer.get(customer.id) ?? []
    const respectsCooldown = input.campaign.respectCooldown
    const cooldownDelivery = input.campaign.type === 'AUTOMATED'
      ? deliveries.find((delivery) => delivery.campaignId !== input.campaign.id)
      : deliveries[0]
    if (respectsCooldown && cooldownDelivery && daysBetween(cooldownDelivery.sentAt, now) < input.campaign.cooldownDays) {
      excluded.promotionCooldown += 1
      return false
    }
    if (input.campaign.type !== 'AUTOMATED') return true

    const lastVisitAt = customer.lastVisitAt ? new Date(customer.lastVisitAt) : null
    const sameCampaignDeliveries = deliveries.filter((delivery) => {
      if (delivery.campaignId !== input.campaign.id) return false
      return !input.campaign.restartAfterVisit || !lastVisitAt || delivery.sentAt > lastVisitAt
    })
    if (input.campaign.stopOnBooking && sameCampaignDeliveries.some((delivery) => delivery.bookedAt)) {
      excluded.booked += 1
      return false
    }
    if (input.campaign.stopOnReply && sameCampaignDeliveries.some((delivery) => delivery.respondedAt)) {
      excluded.replied += 1
      return false
    }
    if (sameCampaignDeliveries.length >= input.campaign.maxAttempts) {
      excluded.attemptLimit += 1
      return false
    }
    const lastSameCampaignDelivery = sameCampaignDeliveries[0]
    if (lastSameCampaignDelivery && daysBetween(lastSameCampaignDelivery.sentAt, now) < input.campaign.retryIntervalDays) {
      excluded.retryWindow += 1
      return false
    }
    if (input.campaign.type === 'AUTOMATED' && input.higherPriorityCustomerIds.has(customer.id)) {
      excluded.higherPriorityCampaign += 1
      return false
    }
    return true
  })

  return {
    ...input.baseAudience,
    total: included.length,
    included,
    excluded,
    note: 'Se aplicaron autorizaciones, descansos, contactos, respuestas y reservas; luego se resolvieron coincidencias por prioridad.'
  }
}

function daysBetween(from: Date, to: Date) {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000))
}

function isUsableCampaignPhone(phone: string) {
  return phone.replace(/\D/g, '').length >= 8
}

function safeManualReminderUrl(phone: string, message: string) {
  try {
    return buildManualWhatsAppUrl(phone, message)
  } catch {
    return null
  }
}
