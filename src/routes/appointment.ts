import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { prisma } from '../config/prisma.js'
import { AppointmentService } from '../services/appointment-service.js'
import { sendAuthorizationFailure } from '../services/authorization-response.js'
import { authorizedAppointmentWhere, authorizedProfessionalWhere } from '../services/tenant-resource-authorization.js'
import { businessOperationsExcluded, runtimeCrmExcludedBusinessIds } from '../runtime/business-runtime-exclusions.js'
import { requireAuthorizedBusiness } from '../services/business-authorization.js'
import { PrismaCashRepository } from '../repositories/prisma-cash-repository.js'
import { CashService, CashServiceError, standaloneNewAppointmentEvidence } from '../services/cash-service.js'
import { appointmentRequestFingerprint, normalizeAppointmentRequestId } from '../services/appointment-mutation-request.js'
import { hasCashPermission, type CashPermission, type StaffAuthorizationUser } from '../services/staff-permission-service.js'
import { sendCashError } from './cash-register.js'
import {
  buildAppointmentFinanceSummaries,
  type AppointmentFinanceSummarySource
} from '../services/appointment-finance-summary.js'

const service = new AppointmentService()
const defaultCashService = new CashService(new PrismaCashRepository(prisma))

function startAppointmentActionTiming(reply: FastifyReply) {
  const timings: string[] = []
  let lastMark = performance.now()
  const record = (phase: string, duration: number) => {
    timings.push(phase + ';dur=' + Math.round(duration))
  }
  const mark = (phase: string) => {
    const now = performance.now()
    record(phase, now - lastMark)
    lastMark = now
  }
  return {
    mark,
    record,
    finish: () => {
      reply.header('Server-Timing', [...timings, 'server;dur=' + Math.round(reply.elapsedTime)].join(', '))
    }
  }
}

export async function appointmentRoutes(app: FastifyInstance, options: { cashService?: CashService; cashRegisterEnabled?: boolean } = {}) {
  const cashService = options.cashService ?? defaultCashService

  app.addHook('preHandler', async (request, reply) => {
    if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) return
    const user = request.auth?.user
    const ids = runtimeCrmExcludedBusinessIds()
    if (!user || !ids.length) return
    const { id } = (request.params ?? {}) as { id?: string }
    if (id) {
      const excluded = await prisma.appointment.findFirst({
        where: { AND: [authorizedAppointmentWhere(user, id), { professional: { businessId: { in: ids } } }] },
        select: { id: true }
      })
      if (excluded) return reply.code(409).send(businessOperationsExcluded)
    } else if (request.routeOptions.url === '/appointments') {
      const professionalId = (request.body as { professionalId?: unknown } | null)?.professionalId
      if (typeof professionalId !== 'string') return
      const excluded = await prisma.professional.findFirst({
        where: { ...authorizedProfessionalWhere(user, professionalId), businessId: { in: ids } },
        select: { id: true }
      })
      if (excluded) return reply.code(409).send(businessOperationsExcluded)
    }
  })

  app.post('/appointments/check-availability', async (request, reply) => {
    const body = request.body as {
      professionalId: string
      serviceId: string
      serviceIds?: string[]
      startAt: string
      appointmentId?: string
    }
    const permission = body.appointmentId ? 'canEditAppointments' : 'canCreateAppointments'
    if (!hasAgendaPermission(request.auth, permission)) {
      return reply.status(403).send({
        message: body.appointmentId ? 'No tenes permiso para editar turnos' : 'No tenes permiso para cargar turnos'
      })
    }
    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')

    const timing = startAppointmentActionTiming(reply)
    const result = await service.checkManualAvailability(body, authUser).finally(() => {
      timing.mark('availability')
      timing.finish()
    })
    if (!result.ok) return reply.status(result.statusCode).send({ message: result.message })
    return { conflicts: result.conflicts }
  })

  app.post('/appointments', async (request, reply) => {
    if (!hasAgendaPermission(request.auth, 'canCreateAppointments')) {
      return reply.status(403).send({ message: 'No tenes permiso para cargar turnos' })
    }

    const body = request.body as {
      requestId?: string
      customerId?: string
      customerPhone?: string
      professionalId: string
      serviceId: string
      serviceIds?: string[]
      startAt: string
      force?: boolean
      manualDepositPaid?: boolean
      manualDepositAmount?: number | string | null
      notes?: string | null
      attentionColor?: 'NONE' | 'YELLOW' | 'ORANGE'
      payment?: {
        businessId?: string
        cashSessionId?: string
        lines?: Array<{ amount: number; method: 'CASH' | 'TRANSFER' | 'CARD'; paymentMethodId?: string }>
        observation?: string | null
        agreedAmount?: number
        discountType?: 'AMOUNT' | 'PERCENTAGE'
        discountValue?: number
      }
    }
    if (body.force && request.auth?.user.role === 'STAFF' && !request.auth.user.canForceAppointments) {
      return reply.status(403).send({ message: 'No tenes permiso para forzar turnos fuera de disponibilidad' })
    }

    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const payment = body.payment
    const hasPaymentLines = Boolean(payment && Array.isArray(payment.lines) && payment.lines.length > 0)
    const hasAgreedTotal = payment?.agreedAmount !== undefined
    const hasDiscount = payment?.discountType !== undefined || payment?.discountValue !== undefined
    const paymentBusinessId = payment ? financeBusinessId(authUser, payment.businessId) : null
    if (payment && options.cashRegisterEnabled === false) {
      return reply.status(409).send({ code: 'CASH_DISABLED', message: 'Caja no está habilitada' })
    }
    if ((hasPaymentLines || hasAgreedTotal) && !hasCashPermission(authUser, 'canRecordAppointmentPayments')) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para registrar pagos del turno' })
    }
    if (hasDiscount && !hasCashPermission(authUser, 'canApplyDiscounts')) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para aplicar descuentos' })
    }
    if (payment && !paymentBusinessId) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Negocio requerido para registrar datos financieros' })
    }
    if (hasPaymentLines && !payment?.cashSessionId?.trim()) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Sesión y líneas de pago son requeridas' })
    }
    if (payment && payment.lines !== undefined && !Array.isArray(payment.lines)) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Las líneas de pago son inválidas' })
    }
    if (hasDiscount) {
      if (!['AMOUNT', 'PERCENTAGE'].includes(payment?.discountType || '') || typeof payment?.discountValue !== 'number') {
        return reply.status(400).send({ code: 'VALIDATION', message: 'Tipo y valor de descuento requeridos' })
      }
      if (payment.discountType === 'PERCENTAGE' && (!Number.isFinite(payment.discountValue) || payment.discountValue <= 0 || payment.discountValue > 100)) {
        return reply.status(400).send({ code: 'VALIDATION', message: 'El porcentaje debe ser mayor a 0 y no superar 100' })
      }
      if (payment.discountType === 'AMOUNT' && (!Number.isSafeInteger(payment.discountValue) || payment.discountValue <= 0)) {
        return reply.status(400).send({ code: 'VALIDATION', message: 'El monto debe ser un entero mayor a 0' })
      }
    }

    const timing = startAppointmentActionTiming(reply)
    let result
    try {
      result = await service.create({
        customerId: body.customerId ?? '',
        ...(body.customerPhone === undefined ? {} : { customerPhone: body.customerPhone }),
        professionalId: body.professionalId,
        serviceId: body.serviceId,
        ...(body.serviceIds ? { serviceIds: body.serviceIds } : {}),
        startAt: body.startAt,
        origin: 'MANUAL',
        ...(body.manualDepositPaid === undefined ? {} : { manualDepositPaid: body.manualDepositPaid }),
        ...(body.manualDepositAmount === undefined ? {} : { manualDepositAmount: body.manualDepositAmount }),
        ...(body.notes === undefined ? {} : { notes: body.notes }),
        ...(body.attentionColor === undefined ? {} : { attentionColor: body.attentionColor }),
        ...(body.force === undefined ? {} : { force: body.force })
      }, authUser, {
        recordTiming: timing.record,
        ...(body.requestId === undefined ? {} : { mutationRequest: {
          requestId: normalizeAppointmentRequestId(body.requestId),
          requestFingerprint: appointmentRequestFingerprint({ ...body, requestId: undefined }),
          requirePayment: hasPaymentLines || hasAgreedTotal, requireDiscount: hasDiscount
        } }),
        ...(payment ? { afterCreateInTransaction: async ({ transaction, appointment, businessId }) => {
          if (businessId !== paymentBusinessId) throw new CashServiceError('BUSINESS_NOT_FOUND')
          const transactionalCashService = new CashService(new PrismaCashRepository(transaction, true),
            body.requestId === undefined ? undefined : standaloneNewAppointmentEvidence(appointment))
          if (payment.agreedAmount !== undefined) {
            await transactionalCashService.setEstimatedAppointmentTotal({
              businessId,
              appointmentId: appointment.id,
              agreedAmount: payment.agreedAmount,
              actorUserId: authUser.id,
              actorName: authUser.name,
              reason: 'Total acordado al crear el turno'
            })
          }
          if (hasDiscount) {
            await transactionalCashService.setAppointmentDiscount({
              businessId,
              appointmentId: appointment.id,
              discountType: payment.discountType!,
              discountValue: payment.discountValue!
            })
          }
          if (hasPaymentLines) {
            await transactionalCashService.recordAppointmentPayment({
              businessId,
              appointmentId: appointment.id,
              cashSessionId: payment.cashSessionId!.trim(),
              origin: 'AGENDA',
              lines: payment.lines!,
              ...(payment.observation === undefined ? {} : { observation: payment.observation })
            })
          }
        } } : {})
      }).finally(timing.finish)
    } catch (error) {
      return sendCashError(reply, error)
    }

    if (!result.ok) {
      return reply.status(result.statusCode).send({
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(result.forceable !== undefined ? { forceable: result.forceable } : {}),
        ...(result.conflicts ? { conflicts: result.conflicts } : {})
      })
    }

    if ('replayed' in result.appointment && result.appointment.replayed === true) request.appointmentMutationReplayed = true
    return result.appointment
  })

  app.post('/appointments/:id/add-service', async (request, reply) => {
    if (!hasAgendaPermission(request.auth, 'canCreateAppointments') || !hasAgendaPermission(request.auth, 'canEditAppointments')) {
      return reply.status(403).send({ message: 'No tenes permiso para agregar servicios a una visita' })
    }

    const params = request.params as { id: string }
    const body = request.body as {
      professionalId: string
      serviceId: string
      startAt: string
      force?: boolean
    }
    if (body.force && request.auth?.user.role === 'STAFF' && !request.auth.user.canForceAppointments) {
      return reply.status(403).send({ message: 'No tenes permiso para forzar turnos fuera de disponibilidad' })
    }
    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const appointmentAuthorizationUser = authUser as NonNullable<Parameters<AppointmentService['create']>[1]>

    const anchor = await prisma.appointment.findFirst({
      where: authorizedAppointmentWhere(authUser, params.id),
      include: { accountLink: true, serviceItems: true }
    })
    if (!anchor) return sendAuthorizationFailure(reply, 'notFound')
    if (anchor.status === 'COMPLETED') {
      return reply.status(409).send({ code: 'COMPLETED_APPOINTMENT_IMMUTABLE', message: 'Para corregir un turno realizado, usá la corrección administrativa de servicio' })
    }
    if (['CANCELLED', 'NO_SHOW'].includes(anchor.status)) {
      return reply.status(409).send({ code: 'APPOINTMENT_NOT_ACTIVE', message: 'No se pueden agregar servicios a un turno cancelado o ausente' })
    }

    const visitAppointments = anchor.coordinationGroupId
      ? await prisma.appointment.findMany({
          where: { businessId: anchor.businessId, customerId: anchor.customerId, coordinationGroupId: anchor.coordinationGroupId },
          include: { accountLink: true, serviceItems: true },
          orderBy: { startAt: 'asc' }
        })
      : [anchor]
    if (visitAppointments.some((appointment) => appointment.accountLink)) {
      return reply.status(409).send({
        code: 'APPOINTMENT_FINANCE_ALREADY_STARTED',
        message: 'La cuenta de esta visita ya fue iniciada. Agrega el servicio como un nuevo turno para no modificar importes ya conciliados.'
      })
    }

    const target = visitAppointments.find((appointment) =>
      appointment.professionalId === body.professionalId && appointment.status !== 'CANCELLED'
    )
    let result
    if (target) {
      const serviceIds = Array.from(new Set([
        target.serviceId,
        ...target.serviceItems.map((item) => item.serviceId),
        body.serviceId
      ]))
      if (target.serviceId === body.serviceId || target.serviceItems.some((item) => item.serviceId === body.serviceId)) {
        return reply.status(409).send({ code: 'SERVICE_ALREADY_ADDED', message: 'Ese servicio ya forma parte del turno de este profesional' })
      }
      result = await service.update({
        id: target.id,
        customerId: target.customerId,
        professionalId: target.professionalId,
        serviceId: target.serviceId,
        serviceIds,
        startAt: target.startAt.toISOString(),
        manualDepositPaid: target.manualDepositPaid,
        manualDepositAmount: target.manualDepositAmount,
        notes: target.notes,
        attentionColor: target.attentionColor,
        ...(body.force === undefined ? {} : { force: body.force })
      }, appointmentAuthorizationUser)
    } else {
      const coordinationGroupId = anchor.coordinationGroupId ?? randomUUID()
      try {
        result = await service.create({
          customerId: anchor.customerId,
          professionalId: body.professionalId,
          serviceId: body.serviceId,
          startAt: body.startAt,
          origin: anchor.origin,
          coordinationGroupId,
          ...(body.force === undefined ? {} : { force: body.force })
        }, appointmentAuthorizationUser, anchor.coordinationGroupId ? {} : {
          afterCreateInTransaction: async ({ transaction }) => {
            const updated = await transaction.appointment.updateMany({
              where: {
                id: anchor.id,
                businessId: anchor.businessId,
                customerId: anchor.customerId,
                coordinationGroupId: null
              },
              data: { coordinationGroupId }
            })
            if (updated.count !== 1) throw new Error('COORDINATION_GROUP_CONFLICT')
          }
        })
      } catch (error) {
        if (error instanceof Error && error.message === 'COORDINATION_GROUP_CONFLICT') {
          return reply.status(409).send({
            code: 'COORDINATION_GROUP_CONFLICT',
            message: 'La visita cambio mientras agregabas el servicio. Actualiza la agenda e intenta nuevamente.'
          })
        }
        throw error
      }
    }

    if (!result.ok) {
      return reply.status(result.statusCode).send({
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(result.forceable !== undefined ? { forceable: result.forceable } : {}),
        ...(result.conflicts ? { conflicts: result.conflicts } : {})
      })
    }
    return {
      mode: target ? 'SAME_PROFESSIONAL' : 'COORDINATED_PROFESSIONAL',
      appointment: result.appointment
    }
  })
  app.get('/appointments', async (request, reply) => {
    const query = request.query as {
      businessId?: string
      customerId?: string
      customerPhone?: string
      from?: string
      to?: string
      professionalId?: string
      includeFinance?: string
      appointmentId?: unknown
    }
    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const hasAppointmentId = Object.prototype.hasOwnProperty.call(query, 'appointmentId')
    if (hasAppointmentId && (typeof query.appointmentId !== 'string' || !query.appointmentId.trim() || query.appointmentId !== query.appointmentId.trim())) {
      return reply.status(400).send({ message: 'appointmentId debe ser un identificador válido' })
    }
    if (!query.businessId) {
      return reply.status(400).send({ message: 'businessId es requerido para consultar turnos' })
    }
    const business = await requireAuthorizedBusiness(prisma, authUser, query.businessId)
    if (!business) return sendAuthorizationFailure(reply, 'notFound')

    const canViewFinance = query.includeFinance !== 'false' && options.cashRegisterEnabled !== false
      && hasAnyCashPermission(authUser, ['canRecordAppointmentPayments', 'canApplyDiscounts'])
    const appointments = await service.findAll({
      businessId: query.businessId,
      ...(hasAppointmentId ? { appointmentId: query.appointmentId as string } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.customerPhone ? { customerPhone: query.customerPhone } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(query.professionalId ? { professionalId: query.professionalId } : {}),
      includeFinanceSummary: canViewFinance
    })
    const linkedFinanceSummaries = canViewFinance
      ? await cashService.listAppointmentFinanceSummaries({
          businessId: query.businessId,
          appointmentIds: appointments.map((appointment) => appointment.id)
        })
      : []
    const financeSummaries = canViewFinance
      ? buildAppointmentFinanceSummaries(appointments as AppointmentFinanceSummarySource[], linkedFinanceSummaries)
      : new Map()
    return appointments.map((appointment) => {
      const { accountLink: _accountLink, visit: _visit, ...publicAppointment } = appointment as typeof appointment & {
        accountLink?: unknown
        visit?: unknown
      }
      return appointmentForAuthenticatedUser({
        ...publicAppointment,
        ...(canViewFinance ? { financeSummary: financeSummaries.get(appointment.id) ?? null } : {})
      }, authUser)
    })
  })

  if (options.cashRegisterEnabled !== false) app.get('/appointments/finance-summaries', async (request, reply) => {
    const query = request.query as { businessId?: string; from?: string; to?: string; professionalId?: string }
    const authUser = request.auth?.user
    const businessId = financeBusinessId(authUser, query.businessId)
    if (!businessId || !hasAnyCashPermission(authUser, ['canRecordAppointmentPayments', 'canApplyDiscounts'])) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para consultar pagos del turno' })
    }
    const business = await requireAuthorizedBusiness(prisma, authUser!, businessId)
    if (!business) return sendAuthorizationFailure(reply, 'notFound')
    const appointments = await service.findAll({
      businessId,
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(query.professionalId ? { professionalId: query.professionalId } : {}),
      includeFinanceSummary: true
    })
    const linkedFinanceSummaries = await cashService.listAppointmentFinanceSummaries({
      businessId,
      appointmentIds: appointments.map((appointment) => appointment.id)
    })
    const summaries = buildAppointmentFinanceSummaries(
      appointments as AppointmentFinanceSummarySource[],
      linkedFinanceSummaries
    )
    return appointments.map((appointment) => ({
      appointmentId: appointment.id,
      financeSummary: summaries.get(appointment.id) ?? null
    }))
  })

  app.patch('/appointments/:id/status', async (request, reply) => {
    const params = request.params as {
      id: string
    }

    const body = request.body as {
      status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'COMPLETED' | 'NO_SHOW'
    }

    const allowedStatuses = ['PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED', 'NO_SHOW']

    if (!allowedStatuses.includes(body.status)) {
      return reply.status(400).send({
        message: 'Estado de turno invalido'
      })
    }
    const permission = body.status === 'CANCELLED' || body.status === 'NO_SHOW'
      ? 'canCancelAppointments'
      : body.status === 'COMPLETED' ? 'canCompleteAppointments' : 'canEditAppointments'
    if (!hasAgendaPermission(request.auth, permission)) {
      return reply.status(403).send({ message: 'No tenes permiso para cambiar el estado del turno' })
    }

    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const result = await service.updateStatus(params.id, body.status, authUser)

    if (!result.ok) {
      return reply.status(result.statusCode).send({
        message: result.message
      })
    }

    return result.appointment
  })

  app.patch('/appointments/:id', async (request, reply) => {
    if (!hasAgendaPermission(request.auth, 'canEditAppointments')) {
      return reply.status(403).send({ message: 'No tenes permiso para editar turnos' })
    }

    const params = request.params as {
      id: string
    }

    const body = request.body as {
      customerId: string
      professionalId: string
      serviceId: string
      serviceIds?: string[]
      startAt: string
      force?: boolean
      manualDepositPaid?: boolean
      manualDepositAmount?: number | string | null
      notes?: string | null
      attentionColor?: 'NONE' | 'YELLOW' | 'ORANGE'
    }

    if (body.force && request.auth?.user.role === 'STAFF' && !request.auth.user.canForceAppointments) {
      return reply.status(403).send({ message: 'No tenes permiso para forzar turnos fuera de disponibilidad' })
    }

    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const timing = startAppointmentActionTiming(reply)
    const result = await service.update({
      ...body,
      id: params.id
    }, authUser, timing.mark).finally(timing.finish)

    if (!result.ok) {
      return reply.status(result.statusCode).send({
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(result.forceable !== undefined ? { forceable: result.forceable } : {}),
        ...(result.conflicts ? { conflicts: result.conflicts } : {})
      })
    }

    return result.appointment
  })

  app.delete('/appointments/:id', async (request, reply) => {
    if (!hasAgendaPermission(request.auth, 'canCancelAppointments')) {
      return reply.status(403).send({ message: 'No tenes permiso para cancelar turnos' })
    }

    const params = request.params as {
      id: string
    }

    const authUser = request.auth?.user
    if (!authUser) return sendAuthorizationFailure(reply, 'unauthenticated')
    const result = await service.cancel(params.id, authUser)

    if (!result.ok) {
      return reply.status(result.statusCode).send({
        message: result.message
      })
    }

    return result.appointment
  })

  if (options.cashRegisterEnabled !== false) app.get('/appointments/:id/finance', async (request, reply) => {
    const params = request.params as { id: string }
    const query = request.query as { businessId?: string; view?: string }
    const businessId = financeBusinessId(request.auth?.user, query.businessId)
    if (!businessId || !hasAnyCashPermission(request.auth?.user, ['canRecordAppointmentPayments', 'canApplyDiscounts'])) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para consultar pagos del turno' })
    }
    if (!await canAccessAppointmentFinance(request.auth?.user, params.id, businessId)) {
      return sendAuthorizationFailure(reply, 'notFound')
    }
    try {
      if (query.view === 'summary') {
        if (!request.auth?.user || !await requireAuthorizedBusiness(prisma, request.auth.user, businessId)) return sendAuthorizationFailure(reply, 'notFound')
        return await cashService.getAppointmentFinanceSummary({ businessId, appointmentId: params.id,
          ...appointmentFinanceProfessionalScope(request.auth.user) })
      }
      const finance = await cashService.getAppointmentFinance({ businessId, appointmentId: params.id })
      const benefit = await prisma.benefitUse.findUnique({ where: { appointmentId: params.id }, select: { businessId: true, coveredAmount: true, benefit: { select: { name: true, endsOn: true } } } })
      const membership = benefit?.businessId === businessId ? { ...benefit.benefit, coveredAmount: benefit.coveredAmount } : null
      if (request.auth?.user.role !== 'STAFF') return { ...finance, membership }
      return {
        ...finance,
        membership,
        serviceCorrections: (finance.serviceCorrections || []).map(({ previousCompensation: _before, newCompensation: _after, requestFingerprint: _fingerprint, requestId: _requestId, ...correction }) => correction)
      }
    } catch (error) {
      return sendCashError(reply, error)
    }
  })

  if (options.cashRegisterEnabled !== false) app.patch('/appointments/:id/estimated-total', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { businessId?: string; agreedAmount?: number; reason?: string }
    const authUser = request.auth?.user
    const businessId = financeBusinessId(request.auth?.user, body.businessId)
    if (!businessId || !authUser || !hasCashPermission(authUser, 'canRecordAppointmentPayments')) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para definir el total del turno' })
    }
    if (body.agreedAmount === undefined) return reply.status(400).send({ code: 'VALIDATION', message: 'Total requerido' })
    if (!body.reason?.trim()) return reply.status(400).send({ code: 'VALIDATION', message: 'Motivo del ajuste requerido' })
    if (!await canAccessAppointmentFinance(request.auth?.user, params.id, businessId)) {
      return sendAuthorizationFailure(reply, 'notFound')
    }
    try {
      return await cashService.setEstimatedAppointmentTotal({
        businessId,
        appointmentId: params.id,
        ...appointmentFinanceProfessionalScope(request.auth?.user),
        agreedAmount: body.agreedAmount,
        actorUserId: authUser.id,
        actorName: authUser.name,
        reason: body.reason
      })
    } catch (error) {
      return sendCashError(reply, error)
    }
  })

  if (options.cashRegisterEnabled !== false) app.patch('/appointments/:id/adjust-total', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { businessId?: string; newAmount?: number; reason?: string }
    const authUser = request.auth?.user
    const businessId = financeBusinessId(authUser, body.businessId)
    if (!businessId || !authUser || !hasCashPermission(authUser, 'canRecordAppointmentPayments')) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para ajustar el total del turno' })
    }
    if (body.newAmount === undefined) return reply.status(400).send({ code: 'VALIDATION', message: 'Total final requerido' })
    if (!body.reason?.trim()) return reply.status(400).send({ code: 'VALIDATION', message: 'Motivo del ajuste requerido' })
    if (!await canAccessAppointmentFinance(request.auth?.user, params.id, businessId)) {
      return sendAuthorizationFailure(reply, 'notFound')
    }
    try {
      return await cashService.adjustAppointmentTotal({
        businessId,
        appointmentId: params.id,
        ...appointmentFinanceProfessionalScope(request.auth?.user),
        newAmount: body.newAmount,
        reason: body.reason,
        actorUserId: authUser.id,
        actorName: authUser.name
      })
    } catch (error) {
      return sendCashError(reply, error)
    }
  })

  if (options.cashRegisterEnabled !== false) app.patch('/appointments/:id/discount', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as {
      businessId?: string
      discountAmount?: number
      discountType?: 'AMOUNT' | 'PERCENTAGE'
      discountValue?: number
    }
    const businessId = financeBusinessId(request.auth?.user, body.businessId)
    if (!businessId || !hasAnyCashPermission(request.auth?.user, ['canApplyDiscounts'])) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para aplicar descuentos' })
    }
    const usesLegacyAmount = body.discountAmount !== undefined
    const usesTypedDiscount = body.discountType !== undefined || body.discountValue !== undefined
    if (usesLegacyAmount && usesTypedDiscount) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Indicá el descuento como monto o porcentaje, no ambos' })
    }
    if (!usesLegacyAmount && !usesTypedDiscount) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Descuento requerido' })
    }
    if (usesTypedDiscount) {
      if (!['AMOUNT', 'PERCENTAGE'].includes(body.discountType || '') || typeof body.discountValue !== 'number') {
        return reply.status(400).send({ code: 'VALIDATION', message: 'Tipo y valor de descuento requeridos' })
      }
      if (body.discountType === 'PERCENTAGE' && (!Number.isFinite(body.discountValue) || body.discountValue <= 0 || body.discountValue > 100)) {
        return reply.status(400).send({ code: 'VALIDATION', message: 'El porcentaje debe ser mayor a 0 y no superar 100' })
      }
      if (body.discountType === 'AMOUNT' && (!Number.isSafeInteger(body.discountValue) || body.discountValue < 0)) {
        return reply.status(400).send({ code: 'VALIDATION', message: 'El monto debe ser un entero mayor o igual a 0' })
      }
    }
    if (!await canAccessAppointmentFinance(request.auth?.user, params.id, businessId)) {
      return sendAuthorizationFailure(reply, 'notFound')
    }
    try {
      return await cashService.setAppointmentDiscount({
        businessId,
        appointmentId: params.id,
        ...appointmentFinanceProfessionalScope(request.auth?.user),
        ...(usesLegacyAmount
          ? { discountAmount: body.discountAmount }
          : { discountType: body.discountType, discountValue: body.discountValue })
      })
    } catch (error) {
      return sendCashError(reply, error)
    }
  })

  if (options.cashRegisterEnabled !== false) app.post('/appointments/:id/payments', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as {
      businessId?: string
      cashSessionId?: string
      lines?: Array<{ amount: number; method: 'CASH' | 'TRANSFER' | 'CARD'; paymentMethodId?: string }>
      observation?: string | null
      requestId?: string
      expectedBalance?: number
      completeAppointment?: boolean
    }
    const businessId = financeBusinessId(request.auth?.user, body.businessId)
    if (!businessId || !hasAnyCashPermission(request.auth?.user, ['canRecordAppointmentPayments'])) {
      return reply.status(403).send({ code: 'CASH_PERMISSION_REQUIRED', message: 'No tenés permiso para registrar pagos del turno' })
    }
    if (!body.cashSessionId?.trim() || !Array.isArray(body.lines)) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Sesión y líneas de pago son requeridas' })
    }
    if (body.completeAppointment !== undefined && typeof body.completeAppointment !== 'boolean') {
      return reply.status(400).send({ code: 'VALIDATION', message: 'La confirmación de servicio realizado es inválida' })
    }
    if (body.completeAppointment && !hasAgendaPermission(request.auth, 'canCompleteAppointments')) {
      return reply.status(403).send({ code: 'AGENDA_PERMISSION_REQUIRED', message: 'No tenés permiso para marcar el turno como realizado' })
    }
    if (!await canAccessAppointmentFinance(request.auth?.user, params.id, businessId)) {
      return sendAuthorizationFailure(reply, 'notFound')
    }
    const timing = startAppointmentActionTiming(reply)
    try {
      const result = await cashService.recordAppointmentPayment({
        businessId,
        appointmentId: params.id,
        ...appointmentFinanceProfessionalScope(request.auth?.user),
        cashSessionId: body.cashSessionId.trim(),
        origin: 'AGENDA',
        lines: body.lines,
        ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
        ...(body.expectedBalance === undefined ? {} : { expectedBalance: body.expectedBalance }),
        actorUserId: request.auth!.user.id,
        ...(request.auth!.user.authorizedBusinessIdOverride ? { authorizedBusinessIdOverride: request.auth!.user.authorizedBusinessIdOverride } : {}),
        ...(body.observation === undefined ? {} : { observation: body.observation }),
        ...(body.completeAppointment ? {
          completeAppointment: true,
          actorUserId: request.auth!.user.id,
          actorName: request.auth!.user.name
        } : {})
      }, timing.mark).finally(timing.finish)
      if ('replayed' in result && result.replayed === true) request.appointmentMutationReplayed = true
      return result
    } catch (error) {
      return sendCashError(reply, error)
    }
  })

  if (options.cashRegisterEnabled !== false) app.get('/appointments/:id/service-correction-context', async (request, reply) => {
    const authUser = request.auth?.user
    const administrator = await serviceCorrectionAdministrator(authUser)
    if (!administrator) return reply.status(403).send({ code: 'BUSINESS_ADMIN_REQUIRED', message: 'Se requiere un administrador activo con acceso al local' })
    const query = request.query as { businessId?: string }
    const businessId = financeBusinessId(administrator, query.businessId)
    if (!businessId) return sendAuthorizationFailure(reply, 'notFound')
    const business = await requireAuthorizedBusiness(prisma, administrator, businessId)
    if (!business) return sendAuthorizationFailure(reply, 'notFound')
    const params = request.params as { id: string }
    const appointments = await service.findAll({ businessId, appointmentId: params.id })
    const appointment = appointments[0]
    if (!appointment || appointment.businessId !== businessId || appointment.status !== 'COMPLETED') return sendAuthorizationFailure(reply, 'notFound')
    return appointmentForAuthenticatedUser(appointment, authUser)
  })

  if (options.cashRegisterEnabled !== false) app.post('/appointments/:id/correct-completed-service', async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as {
      serviceId?: string
      expectedServiceId?: string
      requestId?: string
      expectedServicePrice?: number
      expectedAgreedAmount?: number
      expectedPaidAmount?: number
      expectedDiscountAmount?: number
      expectedProductSubtotal?: number
      reason?: string
      cashSessionId?: string
      paymentMethodId?: string
    }
    const authUser = request.auth?.user
    const administrator = await serviceCorrectionAdministrator(authUser)
    if (!administrator) return reply.status(403).send({ code: 'BUSINESS_ADMIN_REQUIRED', message: 'Se requiere un administrador activo con acceso al local' })
    const query = request.query as { businessId?: string }
    const businessId = financeBusinessId(administrator, query.businessId)
    if (!businessId || !await requireAuthorizedBusiness(prisma, administrator, businessId)) return sendAuthorizationFailure(reply, 'notFound')
    if (!body || typeof body !== 'object' || typeof body.serviceId !== 'string' || typeof body.reason !== 'string' ||
      typeof body.expectedServiceId !== 'string' || typeof body.requestId !== 'string' ||
      ![body.expectedServicePrice, body.expectedAgreedAmount, body.expectedPaidAmount, body.expectedDiscountAmount, body.expectedProductSubtotal]
        .every(amount => typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0)) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'Servicio correcto y motivo son requeridos' })
    }
    if ((body.cashSessionId !== undefined && typeof body.cashSessionId !== 'string') ||
      (body.paymentMethodId !== undefined && typeof body.paymentMethodId !== 'string')) {
      return reply.status(400).send({ code: 'VALIDATION', message: 'La sesión de Caja y el medio de devolución no son válidos' })
    }
    try {
      return await cashService.correctCompletedAppointmentService({
        businessId,
        appointmentId: params.id,
        serviceId: body.serviceId,
        expectedServiceId: body.expectedServiceId,
        requestId: body.requestId,
        expectedServicePrice: body.expectedServicePrice!, expectedAgreedAmount: body.expectedAgreedAmount!,
        expectedPaidAmount: body.expectedPaidAmount!, expectedDiscountAmount: body.expectedDiscountAmount!,
        expectedProductSubtotal: body.expectedProductSubtotal!,
        reason: body.reason,
        actorUserId: administrator.id,
        actorName: administrator.name,
        ...(body.cashSessionId === undefined ? {} : { cashSessionId: body.cashSessionId }),
        ...(body.paymentMethodId === undefined ? {} : { paymentMethodId: body.paymentMethodId })
      })
    } catch (error) {
      return sendCashError(reply, error)
    }
  })
}

async function serviceCorrectionAdministrator(user: Parameters<typeof requireAuthorizedBusiness>[1] | undefined) {
  if (!user || !['BUSINESS_ADMIN', 'ACCOUNT_ADMIN', 'SUPER_ADMIN'].includes(user.role)) return null
  // Re-read the role and business relationship: a stale session or support/demo
  // override must not grant this financial mutation to an unassigned account.
  const administrator = await prisma.user.findFirst({
    where: { id: user.id, role: user.role, isActive: true },
    select: { id: true, name: true, role: true, businessId: true, canCreateBusinesses: true }
  })
  return administrator
}

function financeBusinessId(user: { role: string; businessId: string | null } | undefined, requested: string | undefined) {
  if (!user) return null
  if (user.role === 'SUPER_ADMIN' || user.role === 'ACCOUNT_ADMIN') return requested?.trim() || user.businessId?.trim() || null
  return user.businessId?.trim() || null
}

function hasAnyCashPermission(
  user: Parameters<typeof hasCashPermission>[0] | undefined,
  permissions: CashPermission[]
) {
  return Boolean(user && permissions.some((permission) => hasCashPermission(user, permission)))
}

function appointmentForAuthenticatedUser<T extends {
  quotedPrice: number | null
  manualDepositAmount: number | null
  customer: { phone: string }
  service: { price: number | null }
  serviceItems: Array<{ service: { price: number | null } }>
}>(appointment: T, user: { role: string; canViewCustomers?: boolean; canViewFinancialAmounts?: boolean } | undefined) {
  if (!user || user.role !== 'STAFF') return appointment

  const customer = user.canViewCustomers
    ? appointment.customer
    : omitKey(appointment.customer, 'phone')
  const service = user.canViewFinancialAmounts
    ? appointment.service
    : omitKey(appointment.service, 'price')
  const serviceItems = user.canViewFinancialAmounts
    ? appointment.serviceItems
    : appointment.serviceItems.map((item) => ({
        ...item,
        service: omitKey(item.service, 'price')
      }))

  const protectedAppointment = {
    ...appointment,
    customer,
    service,
    serviceItems
  }
  if (user.canViewFinancialAmounts) return protectedAppointment

  const {
    quotedPrice: _quotedPrice,
    manualDepositAmount: _manualDepositAmount,
    ...appointmentWithoutFinancialAmounts
  } = protectedAppointment
  return appointmentWithoutFinancialAmounts
}

function omitKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const result = { ...value }
  delete result[key]
  return result
}

function hasAgendaPermission(
  auth: { user: { role: string; canCreateAppointments?: boolean; canEditAppointments?: boolean; canCompleteAppointments?: boolean; canCancelAppointments?: boolean } } | undefined,
  permission: 'canCreateAppointments' | 'canEditAppointments' | 'canCompleteAppointments' | 'canCancelAppointments'
) {
  if (!auth) return false
  if (auth.user.role !== 'STAFF') return true
  return permission === 'canCompleteAppointments' ? auth.user[permission] === true : auth.user[permission] !== false
}

// Payment permission exposes only the professional's own appointments, including direct ID requests.
async function canAccessAppointmentFinance(user: StaffAuthorizationUser | undefined, appointmentId: string, businessId: string) {
  if (!user) return false
  if (user.role !== 'STAFF' || user.staffProfile === 'SECRETARY' && user.agendaScope === 'ALL') return true
  if (!user.professionalId || user.businessId !== businessId) return false
  const appointment = await prisma.appointment.findFirst({
    where: { id: appointmentId, professionalId: user.professionalId, professional: { businessId } },
    select: { professionalId: true, professional: { select: { businessId: true } } }
  })
  return Boolean(appointment && appointment.professionalId === user.professionalId && appointment.professional.businessId === businessId)
}

function appointmentFinanceProfessionalScope(user: StaffAuthorizationUser | undefined) {
  return user?.role === 'STAFF' && (user.staffProfile !== 'SECRETARY' || user.agendaScope !== 'ALL')
    ? { allowedProfessionalId: user.professionalId ?? '' } : {}
}
