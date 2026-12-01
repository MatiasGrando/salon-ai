import { parseBusinessType } from '../services/business-type.js'
import type { FastifyInstance } from 'fastify'
import { Prisma } from '../generated/prisma/client.js'
import { prisma } from '../config/prisma.js'
import { businessOperationsExcluded, runtimeCrmExcludedBusinessIds } from '../runtime/business-runtime-exclusions.js'
import { whatsappConfig } from '../config/whatsapp.js'
import { getBusinessWhatsAppState } from '../services/business-whatsapp-settings.js'
import { BusinessService } from '../services/business-service.js'
import { verifyPassword, type AuthContext } from '../services/auth-service.js'
import { refreshBusinessOnboarding } from '../services/business-onboarding-service.js'
import { storeBusinessImage } from '../services/media-storage-service.js'
import {
  BOOKING_EMAIL_MEDIA_BODY_LIMIT,
  BookingEmailMediaInputError,
  bookingEmailMediaSources,
  storeBookingEmailMedia
} from '../services/booking-email-media-service.js'
import { CashDomainError, assertIanaTimezone } from '../services/cash-domain.js'
import { getBusinessOperationalResetPreview, operationalResetConfirmationMatches, resetBusinessOperationalData } from '../services/business-operational-reset.js'
import {
  businessAccessWhere,
  canCreateBusiness,
  requireAuthorizedBusiness,
  resolveBusinessScope
} from '../services/business-authorization.js'

const service = new BusinessService()
const LANDING_TEMPLATES = new Set(['classic', 'editorial', 'salon-white', 'luxe-nails'])

export async function businessRoutes(app: FastifyInstance) {
  app.get('/businesses/:id/operational-reset-preview', async (request, reply) => {
    const actor = request.auth?.user
    if (!actor || !['BUSINESS_ADMIN', 'ACCOUNT_ADMIN', 'SUPER_ADMIN'].includes(actor.role)) {
      return reply.status(403).send({ message: 'Solo un administrador puede revisar este reinicio' })
    }
    const params = request.params as { id: string }
    if (!await requireAuthorizedBusiness(prisma, actor, params.id)) {
      return reply.status(404).send({ message: 'Comercio no encontrado' })
    }
    return getBusinessOperationalResetPreview(params.id)
  })
  app.post('/businesses/:id/operational-reset', async (request, reply) => {
    const actor = request.auth?.user
    if (!actor || !['BUSINESS_ADMIN', 'ACCOUNT_ADMIN', 'SUPER_ADMIN'].includes(actor.role)) {
      return reply.status(403).send({ message: 'Solo un administrador puede borrar datos de prueba' })
    }

    const params = request.params as { id: string }
    const body = request.body as { businessName?: string; phrase?: string; password?: string }
    if (!await requireAuthorizedBusiness(prisma, actor, params.id)) {
      return reply.status(404).send({ message: 'Comercio no encontrado' })
    }

    const [business, user] = await Promise.all([
      prisma.business.findUnique({ where: { id: params.id }, select: { id: true, name: true } }),
      prisma.user.findUnique({ where: { id: actor.id }, select: { passwordHash: true } })
    ])
    if (!business || !user) return reply.status(404).send({ message: 'Comercio no encontrado' })
    if (!body.password || !await verifyPassword(body.password, user.passwordHash)) {
      return reply.status(403).send({ message: 'La contraseña no es correcta' })
    }
    if (!operationalResetConfirmationMatches({
      businessName: business.name,
      confirmation: body.businessName || '',
      phrase: body.phrase || ''
    })) {
      return reply.status(400).send({
        message: 'Escribí exactamente el nombre del comercio y BORRAR DATOS DE PRUEBA'
      })
    }

    try {
      return await resetBusinessOperationalData({
        businessId: business.id,
        actorUserId: actor.id,
        actorName: actor.name,
        requestPath: '/businesses/:id/operational-reset'
      })
    } catch (error) {
      request.log.error({ err: error, businessId: business.id, actorUserId: actor.id }, 'business_operational_reset_failed')
      return reply.status(500).send({ message: 'No pudimos borrar los datos de prueba. No se aplicaron cambios parciales.' })
    }
  })

  app.post('/businesses', async (request, reply) => {
    if (!request.auth || !canCreateBusiness(request.auth.user)) {
      return reply.status(403).send({ message: 'No tenes permiso para crear comercios' })
    }

    const body = request.body as {
      businessType?: unknown
      name: string
      slug?: string
    }
    const businessType = parseBusinessType(body.businessType)
    if (!businessType) return reply.status(400).send({ message: 'El modelo de negocio no es valido' })

    try {
      return await service.create(body.name, body.slug, {
        businessType,
        accountAdminId: request.auth.user.id,
        createdByUserId: request.auth.user.id
      })
    } catch (error) {
      return reply.status(400).send({ message: businessSlugErrorMessage(error) })
    }
  })

  app.get('/businesses', async (request, reply) => {
    if (!request.auth) return reply.status(401).send({ message: 'Necesitas iniciar sesion' })
    const query = request.query as { q?: string; includeImages?: string }
    const includeImages = query.includeImages !== 'false'
    if (request.auth.user.role === 'SUPER_ADMIN') return service.findAll(query.q, includeImages)
    if (request.auth.user.role === 'ACCOUNT_ADMIN') {
      return prisma.business.findMany({
        where: {
          ...businessAccessWhere(resolveBusinessScope(request.auth.user)),
          ...(query.q?.trim() ? { name: { contains: query.q.trim(), mode: 'insensitive' } } : {})
        },
        omit: {
          bookingEmailMedia: true,
          ...(includeImages ? {} : { logoUrl: true, coverImageUrl: true, landingSocialImageUrl: true, landingGalleryImages: true })
        },
        include: { featureSettings: { select: { pipelineEnabled: true } } },
        orderBy: { name: 'asc' }
      })
    }
    if (!request.auth.user.businessId) return []
    const business = await prisma.business.findUnique({
      where: { id: request.auth.user.businessId },
      omit: {
        bookingEmailMedia: true,
        ...(includeImages ? {} : { logoUrl: true, coverImageUrl: true, landingSocialImageUrl: true, landingGalleryImages: true })
      },
      include: { featureSettings: { select: { pipelineEnabled: true } } }
    })
    return business ? [business] : []
  })

  app.get('/businesses/:id/media', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const canEditMedia = request.auth?.user.role !== 'STAFF'
    const media = await prisma.business.findUnique({
      where: { id: params.id },
      select: {
        id: true,
        logoUrl: true,
        coverImageUrl: true,
        landingSocialImageUrl: true,
        landingGalleryImages: true,
        bookingEmailMedia: canEditMedia
      }
    })
    if (!media) return reply.status(404).send({ message: 'No encontre ese local' })
    return canEditMedia ? { ...media, bookingEmailMediaSources: bookingEmailMediaSources(media) } : media
  })

  app.patch('/businesses/:id/booking-email-media', { bodyLimit: BOOKING_EMAIL_MEDIA_BODY_LIMIT }, async (request, reply) => {
    const actor = request.auth?.user
    if (!actor || actor.role === 'STAFF') {
      return reply.status(403).send({ message: 'No tenés permiso para personalizar el correo.' })
    }
    const { id } = request.params as { id: string }
    const business = await requireAuthorizedBusiness(prisma, actor, id)
    if (!business) return reply.status(404).send({ message: 'Comercio no encontrado.' })

    let bookingEmailMedia
    try {
      bookingEmailMedia = await storeBookingEmailMedia(business, request.body)
    } catch (error) {
      if (error instanceof BookingEmailMediaInputError) return reply.status(error.status).send({ message: error.message })
      request.log.error({ err: error, businessId: id }, 'booking_email_media_storage_failed')
      return reply.status(503).send({ message: 'No pudimos guardar las imágenes del correo. Volvé a intentar.' })
    }

    const saved = await prisma.business.updateMany({
      where: {
        ...businessAccessWhere(resolveBusinessScope(actor), id),
        logoUrl: business.logoUrl,
        coverImageUrl: business.coverImageUrl,
        landingGalleryImages: business.landingGalleryImages,
        bookingEmailMedia: { equals: business.bookingEmailMedia ?? Prisma.DbNull }
      },
      data: { bookingEmailMedia }
    })
    if (!saved.count) return reply.status(409).send({ message: 'Las imágenes cambiaron. Volvé a cargar la configuración antes de guardar.' })
    return { bookingEmailMedia }
  })

  app.get('/businesses/:id/availability-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const business = await prisma.business.findUnique({
      where: { id: params.id },
      select: {
        botOptionsSettings: {
          select: { morningCutTime: true, eveningCutTime: true }
        }
      }
    })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    return {
      morningCutTime: business.botOptionsSettings?.morningCutTime ?? '12:30',
      eveningCutTime: business.botOptionsSettings?.eveningCutTime ?? '16:30'
    }
  })

  app.patch('/businesses/:id/availability-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (request.auth?.user.role === 'STAFF') {
      return reply.status(403).send({ message: 'No tenes permiso para modificar los bloques horarios' })
    }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    if (runtimeCrmExcludedBusinessIds().includes(params.id)) return reply.code(409).send(businessOperationsExcluded)
    const body = request.body as { morningCutTime?: unknown; eveningCutTime?: unknown }
    const morningCutTime = normalizeAvailabilityCutTime(body.morningCutTime)
    const eveningCutTime = normalizeAvailabilityCutTime(body.eveningCutTime)
    const morningMinutes = availabilityCutMinutes(morningCutTime)
    const eveningMinutes = availabilityCutMinutes(eveningCutTime)
    if (!morningCutTime || !eveningCutTime || morningMinutes === null || eveningMinutes === null || morningMinutes >= eveningMinutes) {
      return reply.status(400).send({ message: 'El primer corte debe ser anterior al segundo' })
    }
    const business = await prisma.business.findUnique({
      where: { id: params.id },
      select: { timezone: true }
    })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    if (!business.timezone) {
      return reply.status(409).send({ message: 'Configura primero la zona horaria del comercio' })
    }
    return prisma.businessBotOptionsSettings.upsert({
      where: { businessId: params.id },
      create: {
        businessId: params.id,
        timezone: business.timezone,
        morningCutTime,
        eveningCutTime
      },
      update: {
        timezone: business.timezone,
        morningCutTime,
        eveningCutTime
      },
      select: { morningCutTime: true, eveningCutTime: true }
    })
  })

  app.get('/businesses/:id/booking-management-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const business = await prisma.business.findUnique({
      where: { id: params.id },
      select: { botOptionsSettings: { select: { cancellationLeadMinutes: true } } }
    })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    return { cancellationLeadMinutes: business.botOptionsSettings?.cancellationLeadMinutes ?? 60 }
  })

  app.patch('/businesses/:id/booking-management-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (request.auth?.user.role === 'STAFF') {
      return reply.status(403).send({ message: 'No tenes permiso para modificar las cancelaciones' })
    }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    if (runtimeCrmExcludedBusinessIds().includes(params.id)) return reply.code(409).send(businessOperationsExcluded)
    const body = request.body as { cancellationLeadMinutes?: unknown } | null
    const lead = body?.cancellationLeadMinutes
    if (typeof lead !== 'number' || !Number.isInteger(lead) || lead < 0 || lead > 2147483647) {
      return reply.status(400).send({ message: 'La anticipacion debe ser un numero entero de minutos igual o mayor a 0' })
    }
    const business = await prisma.business.findUnique({
      where: { id: params.id }, select: { timezone: true }
    })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    const existing = await prisma.businessBotOptionsSettings.findUnique({
      where: { businessId: params.id }, select: { timezone: true }
    })
    const settingsTimezone = existing?.timezone || business.timezone
    if (!settingsTimezone) {
      return reply.status(409).send({ message: 'Configura primero la zona horaria del comercio' })
    }
    return prisma.businessBotOptionsSettings.upsert({
      where: { businessId: params.id },
      create: { businessId: params.id, timezone: settingsTimezone, cancellationLeadMinutes: lead },
      update: { cancellationLeadMinutes: lead },
      select: { cancellationLeadMinutes: true }
    })
  })

  app.get('/businesses/:id/payment-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const business = await prisma.business.findUnique({ where: { id: params.id }, select: { id: true } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    if ((process.env.WEEX_RUNTIME_MODE === 'barber-pilot' && process.env.PILOT_MANUAL_WRITES_ENABLED !== 'true') || runtimeCrmExcludedBusinessIds().includes(params.id)) {
      return prisma.businessPaymentSettings.findUnique({ where: { businessId: params.id } })
    }
    return prisma.businessPaymentSettings.upsert({
      where: { businessId: params.id },
      create: { businessId: params.id },
      update: {}
    })
  })

  app.patch('/businesses/:id/payment-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (request.auth?.user.role === 'STAFF') {
      return reply.status(403).send({ message: 'No tenes permiso para modificar medios de pago' })
    }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    if (runtimeCrmExcludedBusinessIds().includes(params.id)) return reply.code(409).send(businessOperationsExcluded)
    const body = request.body as {
      transferEnabled?: boolean
      alias?: string | null
      cbu?: string | null
      cvu?: string | null
      accountHolder?: string | null
      paymentLinkEnabled?: boolean
      paymentLink?: string | null
      instructions?: string | null
    }
    const alias = normalizePaymentIdentifier(body.alias, 80)
    const cbu = normalizePaymentIdentifier(body.cbu, 22)
    const cvu = normalizePaymentIdentifier(body.cvu, 22)
    const accountHolder = normalizePaymentIdentifier(body.accountHolder, 120)
    const paymentLink = normalizeOptionalUrl(body.paymentLink)
    const instructions = normalizePaymentIdentifier(body.instructions, 500)
    if ([alias, cbu, cvu, accountHolder, instructions].some((value) => value === undefined)) {
      return reply.status(400).send({ message: 'Revisa los datos del medio de pago' })
    }
    if (cbu && !/^\d{22}$/.test(cbu)) {
      return reply.status(400).send({ message: 'El CBU debe tener 22 digitos' })
    }
    if (cvu && !/^\d{22}$/.test(cvu)) {
      return reply.status(400).send({ message: 'El CVU debe tener 22 digitos' })
    }
    if (body.paymentLink !== undefined && paymentLink === undefined) {
      return reply.status(400).send({ message: 'El enlace de pago no es valido' })
    }
    const current = await prisma.businessPaymentSettings.findUnique({
      where: { businessId: params.id }
    })
    const transferEnabled = body.transferEnabled ?? current?.transferEnabled ?? false
    const paymentLinkEnabled = body.paymentLinkEnabled ?? current?.paymentLinkEnabled ?? false
    const nextAlias = alias === undefined ? current?.alias ?? null : alias
    const nextCbu = cbu === undefined ? current?.cbu ?? null : cbu
    const nextCvu = cvu === undefined ? current?.cvu ?? null : cvu
    const nextPaymentLink = paymentLink === undefined ? current?.paymentLink ?? null : paymentLink
    if (transferEnabled && !nextAlias && !nextCbu && !nextCvu) {
      return reply.status(400).send({ message: 'Para habilitar transferencias carga alias, CBU o CVU' })
    }
    if (paymentLinkEnabled && !nextPaymentLink) {
      return reply.status(400).send({ message: 'Para habilitar el enlace de pago carga una URL valida' })
    }

    return prisma.businessPaymentSettings.upsert({
      where: { businessId: params.id },
      create: {
        businessId: params.id,
        transferEnabled,
        alias: nextAlias,
        cbu: nextCbu,
        cvu: nextCvu,
        accountHolder: accountHolder ?? null,
        paymentLinkEnabled,
        paymentLink: nextPaymentLink,
        instructions: instructions ?? null
      },
      update: {
        transferEnabled,
        ...(alias !== undefined ? { alias } : {}),
        ...(cbu !== undefined ? { cbu } : {}),
        ...(cvu !== undefined ? { cvu } : {}),
        ...(accountHolder !== undefined ? { accountHolder } : {}),
        paymentLinkEnabled,
        ...(paymentLink !== undefined ? { paymentLink } : {}),
        ...(instructions !== undefined ? { instructions } : {})
      }
    })
  })

  app.patch('/businesses/:id', async (request, reply) => {
    if (request.auth?.user.role === 'STAFF') {
      return reply.status(403).send({ message: 'No tenes permiso para modificar el local' })
    }
    const params = request.params as {
      id: string
    }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    if (runtimeCrmExcludedBusinessIds().includes(params.id)) return reply.code(409).send(businessOperationsExcluded)
    const body = request.body as {
      name?: string
      timezone?: string | null
      slug?: string | null
      logoUrl?: string | null
      landingEnabled?: boolean
      allowGuestWebBooking?: boolean
      webBookingPrioritizeLeastBooked?: boolean
      landingTemplate?: string
      landingSubtitle?: string | null
      landingFeature?: string | null
      landingOpeningYear?: number | string | null
      landingDescription?: string | null
      landingTemplateContent?: unknown
      bookingTheme?: string | null
      coverImageUrl?: string | null
      landingSocialImageUrl?: string | null
      landingGalleryImages?: string[] | null
      publicWhatsapp?: string | null
      contactEmail?: string | null
      publicAddress?: string | null
      publicAddressArea?: string | null
      publicMapsUrl?: string | null
      instagramUrl?: string | null
      facebookUrl?: string | null
      tiktokUrl?: string | null
    }
    const name = body.name?.trim()
    let timezone: string | undefined
    try {
      timezone = body.timezone === undefined ? undefined : assertIanaTimezone(body.timezone)
    } catch (error) {
      if (error instanceof CashDomainError) {
        return reply.status(400).send({ message: 'Seleccioná una zona horaria válida para el comercio' })
      }
      throw error
    }
    const slug = body.slug === undefined ? undefined : normalizeOptionalText(body.slug)
    let logoUrl = normalizeLogoUrl(body.logoUrl)
    let coverImageUrl = normalizeCoverImageUrl(body.coverImageUrl)
    let landingSocialImageUrl = normalizeLandingSocialImageUrl(body.landingSocialImageUrl)
    const landingTemplate = normalizeLandingTemplate(body.landingTemplate)
    const landingSubtitle = normalizeOptionalText(body.landingSubtitle)
    const landingFeature = normalizeOptionalText(body.landingFeature)
    const landingOpeningYear = normalizeOpeningYear(body.landingOpeningYear)
    const landingDescription = normalizeOptionalText(body.landingDescription)
    const landingTemplateContent = normalizeLandingTemplateContent(body.landingTemplateContent)
    if (body.allowGuestWebBooking !== undefined && typeof body.allowGuestWebBooking !== 'boolean') {
      return reply.status(400).send({ message: 'La reserva sin cuenta debe estar activada o desactivada' })
    }
    if (body.webBookingPrioritizeLeastBooked !== undefined && typeof body.webBookingPrioritizeLeastBooked !== 'boolean') {
      return reply.status(400).send({ message: 'La prioridad de profesionales debe estar activada o desactivada' })
    }
    if (body.webBookingPrioritizeLeastBooked === true) {
      const current = timezone === undefined
        ? await prisma.business.findUnique({ where: { id: params.id }, select: { timezone: true } })
        : null
      try {
        assertIanaTimezone(timezone ?? current?.timezone)
      } catch (error) {
        if (!(error instanceof CashDomainError)) throw error
        return reply.status(400).send({ message: 'Configurá una zona horaria válida del comercio antes de activar esta prioridad' })
      }
    }
    const bookingTheme = normalizeBookingTheme(body.bookingTheme)
    let landingGalleryImages = normalizeGalleryImages(body.landingGalleryImages)
    const publicWhatsapp = normalizeOptionalText(body.publicWhatsapp)
    const contactEmail = normalizeOptionalEmail(body.contactEmail)
    const publicAddress = normalizeOptionalText(body.publicAddress)
    const publicAddressArea = normalizeOptionalText(body.publicAddressArea)
    const publicMapsUrl = normalizeMapsUrl(body.publicMapsUrl)
    const instagramUrl = normalizeOptionalUrl(body.instagramUrl)
    const facebookUrl = normalizeOptionalUrl(body.facebookUrl)
    const tiktokUrl = normalizeOptionalUrl(body.tiktokUrl)

    if (body.name !== undefined && !name) {
      return reply.status(400).send({
        message: 'El nombre del local es requerido'
      })
    }

    if (body.slug !== undefined && slug === null) {
      return reply.status(400).send({
        message: 'El subdominio es requerido'
      })
    }

    if (body.logoUrl !== undefined && logoUrl === undefined) {
      return reply.status(400).send({
        message: 'El logo debe ser una imagen valida de hasta 2 MB'
      })
    }

    if (body.coverImageUrl !== undefined && coverImageUrl === undefined) {
      return reply.status(400).send({
        message: 'La portada debe ser una imagen valida de hasta 3 MB'
      })
    }

    if (body.landingSocialImageUrl !== undefined && landingSocialImageUrl === undefined) {
      return reply.status(400).send({
        message: 'La imagen para compartir debe ser una imagen válida de hasta 3 MB'
      })
    }

    if (body.landingTemplate !== undefined && landingTemplate === undefined) {
      return reply.status(400).send({
        message: 'El diseño de landing seleccionado no es válido'
      })
    }

    if (body.landingGalleryImages !== undefined && landingGalleryImages === undefined) {
      return reply.status(400).send({
        message: 'La galería permite hasta 6 imágenes PNG, JPG, WEBP o GIF de hasta 3 MB'
      })
    }

    if (body.landingTemplateContent !== undefined && landingTemplateContent === undefined) {
      return reply.status(400).send({
        message: 'El contenido específico de la plantilla no es válido'
      })
    }

    if (body.bookingTheme !== undefined && bookingTheme === undefined) {
      return reply.status(400).send({
        message: 'El tema de reserva seleccionado no es v\u00e1lido'
      })
    }

    if (body.landingOpeningYear !== undefined && landingOpeningYear === undefined) {
      return reply.status(400).send({
        message: 'El año de apertura debe ser válido'
      })
    }

    if (body.instagramUrl !== undefined && instagramUrl === undefined) {
      return reply.status(400).send({
        message: 'El link de Instagram debe ser una URL valida'
      })
    }

    if (body.facebookUrl !== undefined && facebookUrl === undefined) {
      return reply.status(400).send({
        message: 'El link de Facebook debe ser una URL valida'
      })
    }

    if (body.tiktokUrl !== undefined && tiktokUrl === undefined) {
      return reply.status(400).send({
        message: 'El link de TikTok debe ser una URL valida'
      })
    }

    if (body.contactEmail !== undefined && contactEmail === undefined) {
      return reply.status(400).send({
        message: 'El email del comercio debe ser valido'
      })
    }

    if (body.publicMapsUrl !== undefined && publicMapsUrl === undefined) {
      return reply.status(400).send({
        message: 'Pegá un link válido de Google Maps'
      })
    }

    if (
      name === undefined &&
      timezone === undefined &&
      slug === undefined &&
      logoUrl === undefined &&
      body.landingEnabled === undefined &&
      body.allowGuestWebBooking === undefined &&
      body.webBookingPrioritizeLeastBooked === undefined &&
      landingTemplate === undefined &&
      landingSubtitle === undefined &&
      landingFeature === undefined &&
      landingOpeningYear === undefined &&
      landingDescription === undefined &&
      landingTemplateContent === undefined &&
      bookingTheme === undefined &&
      coverImageUrl === undefined &&
      landingSocialImageUrl === undefined &&
      landingGalleryImages === undefined &&
      publicWhatsapp === undefined &&
      contactEmail === undefined &&
      publicAddress === undefined &&
      publicAddressArea === undefined &&
      publicMapsUrl === undefined &&
      instagramUrl === undefined &&
      facebookUrl === undefined &&
      tiktokUrl === undefined
    ) {
      return reply.status(400).send({
        message: 'No hay cambios para guardar'
      })
    }

    try {
      if (logoUrl) {
        logoUrl = await storeBusinessImage({
          businessId: params.id,
          kind: 'logos',
          value: logoUrl,
          maxBytes: 2 * 1024 * 1024
        })
      }
      if (coverImageUrl) {
        coverImageUrl = await storeBusinessImage({
          businessId: params.id,
          kind: 'covers',
          value: coverImageUrl,
          maxBytes: 3 * 1024 * 1024
        })
      }
      if (landingSocialImageUrl) {
        landingSocialImageUrl = await storeBusinessImage({
          businessId: params.id,
          kind: 'social',
          value: landingSocialImageUrl,
          maxBytes: 3 * 1024 * 1024
        })
      }
      if (Array.isArray(body.landingGalleryImages) && body.landingGalleryImages.length) {
        const storedGallery = await Promise.all(body.landingGalleryImages.map((imageUrl) =>
          storeBusinessImage({
            businessId: params.id,
            kind: 'gallery',
            value: imageUrl,
            maxBytes: 3 * 1024 * 1024
          })
        ))
        landingGalleryImages = normalizeGalleryImages(storedGallery as string[])
      }
    } catch (error) {
      return reply.status(503).send({
        message: error instanceof Error ? error.message : 'No pude guardar las imágenes en Supabase Storage.'
      })
    }

    let business
    try {
      business = await service.update(params.id, {
        ...(name !== undefined ? { name } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
        ...(slug !== undefined ? { slug } : {}),
        ...(logoUrl !== undefined ? { logoUrl } : {}),
        ...(body.landingEnabled !== undefined ? { landingEnabled: Boolean(body.landingEnabled) } : {}),
        ...(body.allowGuestWebBooking !== undefined ? { allowGuestWebBooking: body.allowGuestWebBooking } : {}),
        ...(body.webBookingPrioritizeLeastBooked !== undefined ? { webBookingPrioritizeLeastBooked: body.webBookingPrioritizeLeastBooked } : {}),
        ...(landingTemplate !== undefined ? { landingTemplate } : {}),
        ...(landingSubtitle !== undefined ? { landingSubtitle } : {}),
        ...(landingFeature !== undefined ? { landingFeature } : {}),
        ...(landingOpeningYear !== undefined ? { landingOpeningYear } : {}),
        ...(landingDescription !== undefined ? { landingDescription } : {}),
        ...(landingTemplateContent !== undefined ? { landingTemplateContent } : {}),
        ...(bookingTheme !== undefined ? { bookingTheme: bookingTheme } : {}),
        ...(coverImageUrl !== undefined ? { coverImageUrl } : {}),
        ...(landingSocialImageUrl !== undefined ? { landingSocialImageUrl } : {}),
        ...(landingGalleryImages !== undefined ? { landingGalleryImages } : {}),
        ...(publicWhatsapp !== undefined ? { publicWhatsapp } : {}),
        ...(contactEmail !== undefined ? { contactEmail } : {}),
        ...(publicAddress !== undefined ? { publicAddress } : {}),
        ...(publicAddressArea !== undefined ? { publicAddressArea } : {}),
        ...(publicMapsUrl !== undefined ? { publicMapsUrl } : {}),
        ...(instagramUrl !== undefined ? { instagramUrl } : {}),
        ...(facebookUrl !== undefined ? { facebookUrl } : {}),
        ...(tiktokUrl !== undefined ? { tiktokUrl } : {})
      })
    } catch (error) {
      return reply.status(400).send({ message: businessSlugErrorMessage(error) })
    }

    if (!business) {
      return reply.status(404).send({
        message: 'No encontre ese local'
      })
    }

    await refreshBusinessOnboarding(params.id)
    return business
  })

  app.get('/businesses/:id/whatsapp-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const business = await prisma.business.findUnique({ where: { id: params.id }, select: { id: true } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    await ensureBusinessSettings(params.id)
    await refreshBusinessOnboarding(params.id)
    return getBusinessWhatsAppState(params.id)
  })

  app.get('/businesses/:id/whatsapp-embedded-signup-config', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const business = await prisma.business.findUnique({ where: { id: params.id }, select: { id: true } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    if (!whatsappConfig.appId || !whatsappConfig.embeddedSignupConfigId) {
      return reply.status(409).send({
        message: 'Falta configurar META_APP_ID y META_EMBEDDED_SIGNUP_CONFIG_ID para abrir Embedded Signup.'
      })
    }
    return {
      appId: whatsappConfig.appId,
      configId: whatsappConfig.embeddedSignupConfigId,
      apiVersion: whatsappConfig.apiVersion,
      redirectUri: whatsappConfig.oauthRedirectUri,
      extras: {
        setup: {
          external_business_id: params.id
        },
        sessionInfoVersion: '3'
      }
    }
  })

  app.patch('/businesses/:id/whatsapp-settings', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const body = request.body as {
      connectionStatus?: string
      campaignsEnabled?: boolean
      remindersEnabled?: boolean
      realWhatsappEnabled?: boolean
      bookingV2Enabled?: boolean
      campaignSendingLocked?: boolean
      reminderSendingLocked?: boolean
      billingOwner?: string
      botEnabled?: boolean
      aiEnabled?: boolean
      wabaId?: string
      phoneNumberId?: string
      displayPhoneNumber?: string
      accessToken?: string
      appSecret?: string
      tokenExpiresAt?: string
      redirectUri?: string
    }
    const business = await prisma.business.findUnique({ where: { id: params.id }, select: { id: true } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    await ensureBusinessSettings(params.id)

    if (body.connectionStatus !== undefined) {
      if (!['NOT_CONNECTED', 'CONNECTING', 'CONNECTED', 'NEEDS_PAYMENT', 'NEEDS_REVIEW', 'ERROR'].includes(body.connectionStatus)) {
        return reply.status(400).send({ message: 'Estado de WhatsApp invalido' })
      }
      await prisma.businessWhatsAppConfig.update({
        where: { businessId: params.id },
        data: {
          connectionStatus: body.connectionStatus as never,
          ...(body.connectionStatus === 'CONNECTED' ? { connectedAt: new Date(), disconnectedAt: null } : {}),
          ...(body.connectionStatus === 'NOT_CONNECTED' ? { connectedAt: null, disconnectedAt: new Date() } : {})
        }
      })
    }

    const technicalWhatsAppData = {
      wabaId: normalizeOptionalText(body.wabaId),
      phoneNumberId: normalizeOptionalText(body.phoneNumberId),
      displayPhoneNumber: normalizeOptionalText(body.displayPhoneNumber),
      accessToken: normalizeOptionalText(body.accessToken),
      tokenExpiresAt: body.tokenExpiresAt ? new Date(body.tokenExpiresAt) : undefined,
      appSecret: body.appSecret !== undefined ? body.appSecret.trim() : undefined
    }
    if (technicalWhatsAppData.appSecret !== undefined && !/^[a-fA-F0-9]{32}$/.test(technicalWhatsAppData.appSecret)) {
      return reply.status(400).send({ message: 'El App Secret de Meta debe tener 32 caracteres hexadecimales' })
    }
    const hasTechnicalWhatsAppData = Object.values(technicalWhatsAppData).some((value) => value !== undefined)
    if (hasTechnicalWhatsAppData) {
      const current = await prisma.businessWhatsAppConfig.findUnique({ where: { businessId: params.id } })
      const nextWabaId = technicalWhatsAppData.wabaId ?? current?.wabaId ?? null
      const nextPhoneNumberId = technicalWhatsAppData.phoneNumberId ?? current?.phoneNumberId ?? null
      const nextAccessToken = technicalWhatsAppData.accessToken ?? current?.accessToken ?? null
      const connected = Boolean(nextWabaId && nextPhoneNumberId && nextAccessToken)
      await prisma.businessWhatsAppConfig.update({
        where: { businessId: params.id },
        data: {
          ...(technicalWhatsAppData.wabaId !== undefined ? { wabaId: technicalWhatsAppData.wabaId } : {}),
          ...(technicalWhatsAppData.phoneNumberId !== undefined ? { phoneNumberId: technicalWhatsAppData.phoneNumberId } : {}),
          ...(technicalWhatsAppData.displayPhoneNumber !== undefined ? { displayPhoneNumber: technicalWhatsAppData.displayPhoneNumber } : {}),
          ...(technicalWhatsAppData.accessToken !== undefined ? { accessToken: technicalWhatsAppData.accessToken } : {}),
          ...(technicalWhatsAppData.tokenExpiresAt !== undefined ? { tokenExpiresAt: technicalWhatsAppData.tokenExpiresAt } : {}),
          ...(technicalWhatsAppData.appSecret !== undefined ? { appSecret: technicalWhatsAppData.appSecret } : {}),
          metaAppId: whatsappConfig.appId ?? null,
          mode: 'CLIENT_OWNED',
          connectionStatus: connected ? 'CONNECTED' : 'CONNECTING',
          connectedAt: connected ? new Date() : null,
          lastError: connected ? null : 'Faltan WABA ID, Phone Number ID o token para completar la conexion.'
        }
      })
      if (connected) {
        await prisma.businessFeatureSettings.update({
          where: { businessId: params.id },
          data: {
            realWhatsappEnabled: true,
            remindersEnabled: true,
            reminderSendingLocked: false,
            billingOwner: 'CLIENT'
          }
        })
      }
    }

    if (body.billingOwner !== undefined && !['CLIENT', 'SALON_AI'].includes(body.billingOwner)) {
      return reply.status(400).send({ message: 'Responsable de facturacion invalido' })
    }

    await prisma.businessFeatureSettings.update({
      where: { businessId: params.id },
      data: {
        ...(body.botEnabled !== undefined ? { botEnabled: Boolean(body.botEnabled) } : {}),
        ...(body.aiEnabled !== undefined ? { aiEnabled: Boolean(body.aiEnabled) } : {}),
        ...(body.campaignsEnabled !== undefined ? { campaignsEnabled: Boolean(body.campaignsEnabled) } : {}),
        ...(body.remindersEnabled !== undefined ? { remindersEnabled: Boolean(body.remindersEnabled) } : {}),
        ...(body.realWhatsappEnabled !== undefined ? { realWhatsappEnabled: Boolean(body.realWhatsappEnabled) } : {}),
        ...(body.bookingV2Enabled !== undefined ? { bookingV2Enabled: Boolean(body.bookingV2Enabled) } : {}),
        ...(body.campaignSendingLocked !== undefined ? { campaignSendingLocked: Boolean(body.campaignSendingLocked) } : {}),
        ...(body.reminderSendingLocked !== undefined ? { reminderSendingLocked: Boolean(body.reminderSendingLocked) } : {}),
        ...(body.billingOwner !== undefined ? { billingOwner: body.billingOwner as never } : {})
      }
    })

    await prisma.business.update({
      where: { id: params.id },
      data: {
        ...(body.botEnabled !== undefined ? { botEnabled: Boolean(body.botEnabled) } : {}),
        ...(body.aiEnabled !== undefined ? { aiEnabled: Boolean(body.aiEnabled) } : {})
      }
    })

    await refreshBusinessOnboarding(params.id)
    return getBusinessWhatsAppState(params.id)
  })

  app.post('/businesses/:id/whatsapp/embedded-signup-callback', async (request, reply) => {
    const params = request.params as { id: string }
    if (!await canAccessBusiness(request.auth, params.id)) {
      return reply.status(403).send({ message: 'No tenes acceso a ese comercio' })
    }
    const body = request.body as {
      code?: string
      wabaId?: string
      phoneNumberId?: string
      displayPhoneNumber?: string
      accessToken?: string
      tokenExpiresAt?: string
      redirectUri?: string
      embeddedSignupReceived?: boolean
      embeddedSignupPayloadKeys?: string[]
      metaMessagesSeen?: string[]
    }
    const business = await prisma.business.findUnique({ where: { id: params.id }, select: { id: true } })
    if (!business) return reply.status(404).send({ message: 'No encontre ese local' })
    await ensureBusinessSettings(params.id)

    const tokenResult = body.accessToken
      ? await exchangeSdkAccessToken(body.accessToken, body.tokenExpiresAt)
      : await exchangeEmbeddedSignupCode(body.code, body.redirectUri)
    let resolvedWabaId = body.wabaId?.trim() || undefined
    let resolvedPhoneNumberId = body.phoneNumberId?.trim() || undefined
    let resolvedDisplayPhoneNumber = body.displayPhoneNumber?.trim() || undefined
    let assetLookupError: string | null = null
    if (tokenResult.accessToken && (!resolvedWabaId || !resolvedPhoneNumberId)) {
      const resolvedAssets = await resolveWhatsAppAssetsFromToken(tokenResult.accessToken)
      resolvedWabaId = resolvedWabaId || resolvedAssets.wabaId
      resolvedPhoneNumberId = resolvedPhoneNumberId || resolvedAssets.phoneNumberId
      resolvedDisplayPhoneNumber = resolvedDisplayPhoneNumber || resolvedAssets.displayPhoneNumber
      assetLookupError = resolvedAssets.error
    }
    const connected = Boolean(tokenResult.accessToken && resolvedWabaId && resolvedPhoneNumberId)
    const missingConnectionParts = [
      tokenResult.accessToken ? null : 'token',
      resolvedWabaId ? null : 'WABA ID',
      resolvedPhoneNumberId ? null : 'Phone Number ID'
    ].filter(Boolean).join(', ')
    const incompleteSignupError = !connected
      ? [
          `Embedded Signup devolvio datos incompletos. Falta: ${missingConnectionParts}.`,
          body.embeddedSignupReceived === false ? 'No llego el mensaje final del popup de Meta al CRM. Meta puede limitar Embedded Signup completo a apps BSP o Technology Provider.' : null,
          body.embeddedSignupPayloadKeys?.length ? `Campos recibidos: ${body.embeddedSignupPayloadKeys.join(', ')}.` : null,
          body.metaMessagesSeen?.length ? `Mensajes Meta vistos: ${body.metaMessagesSeen.join(' | ')}.` : null,
          assetLookupError ? `Meta no permitio resolverlos automaticamente: ${assetLookupError}` : null
        ].filter(Boolean).join(' ')
      : null

    await prisma.businessWhatsAppConfig.update({
      where: { businessId: params.id },
      data: {
        connectionStatus: connected ? 'CONNECTED' : 'CONNECTING',
        mode: 'CLIENT_OWNED',
        wabaId: resolvedWabaId ?? null,
        phoneNumberId: resolvedPhoneNumberId ?? null,
        displayPhoneNumber: resolvedDisplayPhoneNumber ?? null,
        metaAppId: whatsappConfig.appId ?? null,
        accessToken: tokenResult.accessToken?.trim() || null,
        tokenExpiresAt: tokenResult.tokenExpiresAt ?? null,
        connectedAt: connected ? new Date() : null,
        disconnectedAt: connected ? null : new Date(),
        lastError: tokenResult.error || incompleteSignupError
      }
    })
    if (connected) {
      await prisma.businessFeatureSettings.update({
        where: { businessId: params.id },
        data: {
          realWhatsappEnabled: true,
          remindersEnabled: true,
          reminderSendingLocked: false,
          campaignsEnabled: false,
          campaignSendingLocked: true,
          billingOwner: 'CLIENT'
        }
      })
    }

    await refreshBusinessOnboarding(params.id)
    return getBusinessWhatsAppState(params.id)
  })

}

async function exchangeEmbeddedSignupCode(code?: string, redirectUri?: string) {
  const normalizedCode = code?.trim()
  if (!normalizedCode) return { accessToken: null, tokenExpiresAt: undefined, error: 'Meta no devolvio codigo de autorizacion.' }
  if (!whatsappConfig.appId || !whatsappConfig.appSecret) {
    return { accessToken: null, tokenExpiresAt: undefined, error: 'Falta META_APP_SECRET para intercambiar el codigo de Meta por token.' }
  }

  const candidateRedirectUri = redirectUri?.trim()
  const url = new URL(`https://graph.facebook.com/${whatsappConfig.apiVersion}/oauth/access_token`)
  url.searchParams.set('client_id', whatsappConfig.appId)
  url.searchParams.set('client_secret', whatsappConfig.appSecret)
  if (candidateRedirectUri) url.searchParams.set('redirect_uri', candidateRedirectUri)
  url.searchParams.set('code', normalizedCode)

  const response = await fetch(url)
  const body = await response.json().catch(() => ({})) as {
    access_token?: string
    expires_in?: number
    error?: {
      code?: number
      error_subcode?: number
      fbtrace_id?: string
      message?: string
      type?: string
    }
  }
  if (!response.ok || !body.access_token) {
    const metaError = body.error?.message || 'No pude intercambiar el codigo de Meta por token.'
    const metaDetails = [
      body.error?.type ? `tipo ${body.error.type}` : null,
      body.error?.code ? `codigo ${body.error.code}` : null,
      body.error?.error_subcode ? `subcodigo ${body.error.error_subcode}` : null,
      body.error?.fbtrace_id ? `trace ${body.error.fbtrace_id}` : null
    ].filter(Boolean).join(' · ')
    return {
      accessToken: null,
      tokenExpiresAt: undefined,
      error: `${metaError} Redirect usado: ${candidateRedirectUri || 'sin redirect_uri'}${metaDetails ? ` · Meta: ${metaDetails}` : ''}`
    }
  }

  return {
    accessToken: body.access_token,
    tokenExpiresAt: body.expires_in ? new Date(Date.now() + body.expires_in * 1000) : undefined,
    error: null
  }
}

async function exchangeSdkAccessToken(accessToken: string, tokenExpiresAt?: string) {
  const normalizedToken = accessToken.trim()
  const fallback = {
    accessToken: normalizedToken,
    tokenExpiresAt: tokenExpiresAt ? new Date(tokenExpiresAt) : undefined,
    error: null
  }
  if (!normalizedToken || !whatsappConfig.appId || !whatsappConfig.appSecret) return fallback

  const url = new URL(`https://graph.facebook.com/${whatsappConfig.apiVersion}/oauth/access_token`)
  url.searchParams.set('grant_type', 'fb_exchange_token')
  url.searchParams.set('client_id', whatsappConfig.appId)
  url.searchParams.set('client_secret', whatsappConfig.appSecret)
  url.searchParams.set('fb_exchange_token', normalizedToken)

  const response = await fetch(url)
  const body = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number }
  if (!response.ok || !body.access_token) return fallback

  return {
    accessToken: body.access_token,
    tokenExpiresAt: body.expires_in ? new Date(Date.now() + body.expires_in * 1000) : fallback.tokenExpiresAt,
    error: null
  }
}

async function resolveWhatsAppAssetsFromToken(accessToken: string) {
  type GraphPhoneNumber = {
    display_phone_number?: string
    id?: string
  }
  type GraphWaba = {
    id?: string
    phone_numbers?: { data?: GraphPhoneNumber[] }
  }
  type GraphBusiness = {
    client_whatsapp_business_accounts?: { data?: GraphWaba[] }
    owned_whatsapp_business_accounts?: { data?: GraphWaba[] }
  }
  type GraphBusinessesResponse = {
    data?: GraphBusiness[]
    error?: { message?: string }
  }

  const url = new URL(`https://graph.facebook.com/${whatsappConfig.apiVersion}/me/businesses`)
  url.searchParams.set('access_token', accessToken)
  url.searchParams.set('fields', [
    'owned_whatsapp_business_accounts{id,phone_numbers{id,display_phone_number}}',
    'client_whatsapp_business_accounts{id,phone_numbers{id,display_phone_number}}'
  ].join(','))

  const response = await fetch(url)
  const body = await response.json().catch(() => ({})) as GraphBusinessesResponse
  if (!response.ok) {
    return { wabaId: undefined, phoneNumberId: undefined, displayPhoneNumber: undefined, error: body.error?.message || 'No pude consultar activos de WhatsApp.' }
  }

  for (const business of body.data || []) {
    const wabas = [
      ...(business.owned_whatsapp_business_accounts?.data || []),
      ...(business.client_whatsapp_business_accounts?.data || [])
    ]
    for (const waba of wabas) {
      const phoneNumber = waba.phone_numbers?.data?.find((item) => item.id)
      if (waba.id && phoneNumber?.id) {
        return {
          wabaId: waba.id,
          phoneNumberId: phoneNumber.id,
          displayPhoneNumber: phoneNumber.display_phone_number,
          error: null
        }
      }
    }
  }

  return { wabaId: undefined, phoneNumberId: undefined, displayPhoneNumber: undefined, error: 'Graph API no devolvio cuentas o numeros de WhatsApp para este token.' }
}

async function ensureBusinessSettings(businessId: string) {
  await prisma.$transaction([
    prisma.businessWhatsAppConfig.upsert({
      where: { businessId },
      create: { businessId },
      update: {}
    }),
    prisma.businessFeatureSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {}
    })
  ])
}

function normalizeLogoUrl(logoUrl?: string | null) {
  return normalizeImageUrl(logoUrl, 2)
}

function normalizeCoverImageUrl(coverImageUrl?: string | null) {
  return normalizeImageUrl(coverImageUrl, 3)
}

function normalizeLandingSocialImageUrl(imageUrl?: string | null) {
  return normalizeImageUrl(imageUrl, 3)
}

function normalizeGalleryImages(images?: string[] | null) {
  if (images === undefined) return undefined
  if (images === null) return null
  if (!Array.isArray(images) || images.length > 6) return undefined

  const normalizedImages = images.map((imageUrl) => normalizeImageUrl(imageUrl, 3))
  if (normalizedImages.some((imageUrl) => !imageUrl)) return undefined

  return normalizedImages.length ? JSON.stringify(normalizedImages) : null
}

function normalizeImageUrl(imageUrl: string | null | undefined, maxSizeMb: number) {
  if (imageUrl === undefined) {
    return undefined
  }

  if (imageUrl === null || imageUrl.trim() === '') {
    return null
  }

  const normalized = imageUrl.trim()
  const isImageDataUrl = /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(normalized)
  const isHttpsImageUrl = /^https:\/\/[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(normalized)

  return (isImageDataUrl && normalized.length <= maxSizeMb * 1_400_000) || isHttpsImageUrl
    ? normalized
    : undefined
}

function normalizeOptionalText(value?: string | null) {
  if (value === undefined) return undefined
  const normalized = value?.trim()
  return normalized || null
}

function normalizeLandingTemplateContent(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const normalized: Record<string, Record<string, string>> = {}
  for (const [templateId, templateContent] of Object.entries(value)) {
    if (!LANDING_TEMPLATES.has(templateId) || !templateContent || typeof templateContent !== 'object' || Array.isArray(templateContent)) {
      return undefined
    }
    const fields: Record<string, string> = {}
    const entries = Object.entries(templateContent)
    if (entries.length > 24) return undefined
    for (const [key, fieldValue] of entries) {
      if (!/^[a-zA-Z][a-zA-Z0-9]{0,49}$/.test(key) || typeof fieldValue !== 'string') return undefined
      const trimmed = fieldValue.trim()
      if (trimmed.length > 500) return undefined
      fields[key] = trimmed
    }
    normalized[templateId] = fields
  }
  return normalized as Prisma.InputJsonValue
}

function normalizePaymentIdentifier(value: string | null | undefined, maxLength: number) {
  if (value === undefined) return undefined
  const normalized = value?.trim()
  if (!normalized) return null
  return normalized.length <= maxLength ? normalized : undefined
}

function normalizeAvailabilityCutTime(value: unknown) {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(normalized) ? normalized : null
}

function availabilityCutMinutes(value: string | null) {
  if (!value) return null
  const [hours, minutes] = value.split(':').map(Number)
  return hours! * 60 + minutes!
}

function normalizeOptionalEmail(value?: string | null) {
  if (value === undefined) return undefined
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return null
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : undefined
}

function normalizeOptionalUrl(value?: string | null) {
  if (value === undefined) return undefined
  const normalized = value?.trim()
  if (!normalized) return null
  try {
    const url = new URL(normalized)
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : undefined
  } catch {
    return undefined
  }
}

function normalizeMapsUrl(value?: string | null) {
  if (value === undefined) return undefined
  const normalized = value?.trim()
  if (!normalized) return null
  try {
    const url = new URL(normalized)
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '')
    const isGoogleMaps =
      hostname === 'maps.app.goo.gl' ||
      hostname === 'goo.gl' && url.pathname.startsWith('/maps') ||
      hostname === 'google.com' && url.pathname.startsWith('/maps') ||
      hostname.endsWith('.google.com') && url.pathname.startsWith('/maps')
    return ['http:', 'https:'].includes(url.protocol) && isGoogleMaps ? url.toString() : undefined
  } catch {
    return undefined
  }
}

function normalizeOpeningYear(value?: number | string | null) {
  if (value === undefined) return undefined
  if (value === null || String(value).trim() === '') return null
  const year = Number(value)
  const currentYear = new Date().getFullYear()
  return Number.isInteger(year) && year >= 1900 && year <= currentYear ? year : undefined
}

function normalizeLandingTemplate(value?: string) {
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  return LANDING_TEMPLATES.has(normalized) ? normalized : undefined
}

const BOOKING_THEMES = new Set(['light', 'dark', 'rose', 'sage', 'blue', 'violet', 'yellow-black'])

export function normalizeBookingTheme(value?: string | null) {
  if (value === undefined) return undefined
  if (value === null || !value.trim()) return null
  const normalized = value.trim().toLowerCase()
  return BOOKING_THEMES.has(normalized) ? normalized : undefined
}

function businessSlugErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (message === 'SLUG_INVALID') return 'El subdominio debe tener letras o numeros'
  if (message === 'SLUG_RESERVED') return 'Ese subdominio esta reservado'
  return message || 'No pude guardar el subdominio'
}

async function canAccessBusiness(auth: AuthContext | undefined, businessId: string) {
  if (!auth) return false
  return Boolean(await requireAuthorizedBusiness(prisma, auth.user, businessId))
}
