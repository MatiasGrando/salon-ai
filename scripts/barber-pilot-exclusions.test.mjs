import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runtimeExcludedBusinessIds, runtimeBusinessAllowed, runtimeBusinessWhere, activeRuntimeBusinessWhere } from '../src/runtime/business-runtime-exclusions.ts'
import { tenantScopeSql } from '../src/bot-options/infrastructure/tenant-scope.ts'
import { instagramPublicationWorkerScope } from '../src/services/instagram-stories-domain.ts'

process.env.DOTENV_CONFIG_PATH = fileURLToPath(new URL('./.no-pilot-env',import.meta.url))
process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/isolated_test'
const previous = process.env.RUNTIME_EXCLUDED_BUSINESS_IDS
test('runtime exclusions compose with existing worker and channel scopes, preserving default behavior', () => {
  try {
    delete process.env.RUNTIME_EXCLUDED_BUSINESS_IDS
    assert.deepEqual(runtimeExcludedBusinessIds(),[])
    assert.deepEqual(runtimeBusinessWhere(),{})
    assert.equal(tenantScopeSql(undefined,'j').text,'')
    const original = instagramPublicationWorkerScope(['other'],true)
    process.env.RUNTIME_EXCLUDED_BUSINESS_IDS='barber,barber'
    assert.deepEqual(runtimeExcludedBusinessIds(),['barber'])
    assert.equal(runtimeBusinessAllowed('barber'),false)
    assert.equal(runtimeBusinessAllowed('other'),true)
    assert.deepEqual(activeRuntimeBusinessWhere(),{accountStatus:'ACTIVE',id:{notIn:['barber']}})
    for (const alias of ['j','o','op','"BotJob"','"BotOutbox"']) {
      const filter=tenantScopeSql({businessId:'other',mode:'include'},alias)
      assert.ok(filter.text.includes('NOT IN'))
      assert.deepEqual(filter.values,['other','barber'])
    }
    assert.deepEqual(instagramPublicationWorkerScope(['other'],true), {AND:[original,{businessId:{notIn:['barber']}}]})
    process.env.RUNTIME_EXCLUDED_BUSINESS_IDS='bad;sql'
    assert.throws(()=>runtimeExcludedBusinessIds(),/Invalid/)
  } finally { if(previous===undefined)delete process.env.RUNTIME_EXCLUDED_BUSINESS_IDS; else process.env.RUNTIME_EXCLUDED_BUSINESS_IDS=previous }
})

test('reminder and post-sale processing rejects excluded business before touching the database',async()=>{
  const [{prepareDueReminders,processDueReminders},{prepareDuePostSales,processDuePostSales},{prisma}] = await Promise.all([
    import('../src/services/reminder-service.ts'),import('../src/services/post-sale-service.ts'),import('../src/config/prisma.ts')
  ])
  const original=prisma.business.findUnique
  let reads=0
  prisma.business.findUnique=async()=>{reads++;throw Error('Unexpected database call')}
  try {
    process.env.RUNTIME_EXCLUDED_BUSINESS_IDS='barber'
    for(const process of [prepareDueReminders,processDueReminders,prepareDuePostSales,processDuePostSales]){
      assert.equal((await process({businessId:'barber'})).blocked,true)
    }
    assert.equal(reads,0)
  }finally{
    prisma.business.findUnique=original
    if(previous===undefined)delete process.env.RUNTIME_EXCLUDED_BUSINESS_IDS; else process.env.RUNTIME_EXCLUDED_BUSINESS_IDS=previous
    await prisma.$disconnect()
  }
})

const excludedTenant = 'barber'

async function withExcludedTenant(run) {
  process.env.RUNTIME_EXCLUDED_BUSINESS_IDS = excludedTenant
  try { await run() }
  finally {
    if (previous === undefined) delete process.env.RUNTIME_EXCLUDED_BUSINESS_IDS
    else process.env.RUNTIME_EXCLUDED_BUSINESS_IDS = previous
  }
}

test('WhatsApp skips a resolved excluded tenant before authoritative, shadow or legacy work', () => withExcludedTenant(async () => {
  const [{ PrismaAuthoritativeAdmissionRepository }, { createAuthoritativeWebhookAdmission, createProviderEventAdmission }, { WhatsAppWebhookService }] = await Promise.all([
    import('../src/bot-options/infrastructure/prisma-admission.ts'),
    import('../src/bot-options/application/admit-provider-events.ts'),
    import('../src/services/whatsapp-webhook-service.ts')
  ])
  const tenant = { businessId: excludedTenant, appSecret: 'fixture', appSecretPrevious: null, appSecretPreviousValidUntil: null }
  const unexpected = () => { throw new Error('Excluded WhatsApp tenant reached a database operation') }
  const payload = { entry: [{ changes: [{ value: { metadata: { phone_number_id: 'number' }, messages: [{ id: 'wamid.fixture', from: '5491100000000', type: 'text', text: { body: 'hola' } }] } }] }] }
  const rawBody = Buffer.from(JSON.stringify(payload))
  const signatureHeader = 'sha256=' + createHmac('sha256', tenant.appSecret).update(rawBody).digest('hex')
  const admission = createAuthoritativeWebhookAdmission(new PrismaAuthoritativeAdmissionRepository({
    businessWhatsAppConfig: { findMany: async () => [tenant] }, $queryRaw: unexpected, $transaction: unexpected
  }))
  assert.deepEqual(await admission.routeAndAdmit({ rawBody, signatureHeader }), {
    route: 'new', outcome: { status: 'runtime_excluded' }
  })
  assert.deepEqual(await admission.routeAndAdmit({ rawBody, signatureHeader: 'invalid' }), {
    route: 'new', outcome: { status: 'invalid_signature' }
  })
  const shadow = createProviderEventAdmission({
    findConnectedTenantsByPhoneNumberId: async () => [tenant], insertShadowEvents: unexpected
  })
  assert.deepEqual(await shadow.admit({ rawBody, signatureHeader }), { status: 'runtime_excluded' })

  const legacy = new WhatsAppWebhookService()
  legacy.resolveTargetBusiness = async () => ({ businessId: excludedTenant, business: { accountStatus: 'ACTIVE' } })
  const result = await legacy.handleWebhook(payload)
  assert.equal(result.results[0].skipped, true)
  assert.equal(result.results[0].reason, 'Comercio excluido de este entorno')
}))

test('Instagram skips a resolved excluded tenant before messaging admission and comment execution', () => withExcludedTenant(async () => {
  const [{ InstagramWebhookService }, { PrismaInstagramCommentIngressStore }, { prisma }] = await Promise.all([
    import('../src/services/instagram-webhook-service.ts'), import('../src/services/instagram-comment-ingress-service.ts'),
    import('../src/config/prisma.ts')
  ])
  const unexpected = () => { throw new Error('Excluded Instagram tenant reached an effect') }
  const configuration = { businessId: excludedTenant, instagramAccountId: 'account', business: { accountStatus: 'ACTIVE' } }
  const original = prisma.businessInstagramConfig.findFirst
  prisma.businessInstagramConfig.findFirst = async () => configuration
  try {
    const messaging = new InstagramWebhookService({ admit: unexpected })
    const result = await messaging.handleWebhook({ object: 'instagram', entry: [{ id: 'account', messaging: [{
      sender: { id: 'visitor' }, recipient: { id: 'account' }, message: { mid: 'message', text: 'hola' }
    }] }] })
    assert.equal(result.results[0].skipped, true)
    const store = new PrismaInstagramCommentIngressStore({
      businessInstagramConfig: { findFirst: async () => configuration }, $transaction: unexpected
    })
    assert.equal(await store.resolveTarget({ instagramAccountIds: ['account'], mediaId: 'media' }), null)
    assert.equal(await store.createExecutionIfAbsent({ businessId: excludedTenant }), false)
  } finally { prisma.businessInstagramConfig.findFirst = original }
}))

test('public booking mutations and internal chat refuse only the excluded business', () => withExcludedTenant(async () => {
  const [{ default: fastify }, { publicBookingRoutes }, { chatRoutes }, { prisma }] = await Promise.all([
    import('fastify'), import('../src/routes/public-booking.ts'), import('../src/routes/chat.ts'), import('../src/config/prisma.ts')
  ])
  const app = fastify()
  const original = prisma.business.findUnique
  prisma.business.findUnique = async ({ where }) => ({
    id: where.id ?? where.slug, landingEnabled: true, accountStatus: 'ACTIVE', allowGuestWebBooking: true
  })
  try {
    await app.register(publicBookingRoutes)
    await app.register(chatRoutes)
    for (const suffix of ['book', 'book-coordinated', 'appointments/id/cancel', 'appointments/id/reschedule', 'deposits/id/proof']) {
      const result = await app.inject({ method: 'POST', url: `/public/booking/${excludedTenant}/${suffix}`, payload: {} })
      assert.equal(result.statusCode, 409, suffix)
    }
    const other = await app.inject({ method: 'POST', url: '/public/booking/other/book', payload: {} })
    assert.equal(other.statusCode, 400)
    const chat = await app.inject({ method: 'POST', url: '/chat', payload: { phone: '5491100000000', message: 'hola', businessId: excludedTenant } })
    assert.deepEqual(chat.json(), { reply: null, skipped: true, reason: 'Comercio excluido de este entorno' })
  } finally {
    prisma.business.findUnique = original
    await app.close()
  }
}))

test('Railway rejects overlapping CRM writes using the authorized resource or business', () => withExcludedTenant(async () => {
  const [{ default: fastify }, { appointmentRoutes }, { businessRoutes }, { cashRegisterRoutes }, { prisma }, { AppointmentService }] = await Promise.all([
    import('fastify'), import('../src/routes/appointment.ts'), import('../src/routes/business.ts'),
    import('../src/routes/cash-register.ts'), import('../src/config/prisma.ts'), import('../src/services/appointment-service.ts')
  ])
  const app = fastify()
  const mutations = [
    ['POST', '/appointments', { professionalId: 'fixture' }],
    ['PATCH', '/appointments/fixture', { businessId: 'other' }],
    ['POST', '/appointments/fixture/payments', { businessId: excludedTenant }],
    ['POST', '/cash-register/open', { businessId: excludedTenant }],
    ['POST', '/cash-register/entries', { businessId: excludedTenant, type: 'ADJUSTMENT' }],
    ['PATCH', '/businesses/barber/payment-settings', {}],
    ['PATCH', '/businesses/barber/availability-settings', {}]
  ]
  const lookups = [prisma.business, prisma.professional, prisma.appointment]
  const original = lookups.map(model => model.findFirst)
  for (const model of lookups) model.findFirst = async () => ({ id: 'fixture', businessId: excludedTenant })
  prisma.appointment.findFirst = async ({ where }) => where.AND[0].id === 'fixture' ? { id: 'fixture' } : null
  const originalUpdate = AppointmentService.prototype.update
  const updated = []
  AppointmentService.prototype.update = async ({ id }) => { updated.push(id); return { ok: true, appointment: { id } } }
  const env = process.env.WEEX_RUNTIME_MODE
  let role = 'SUPER_ADMIN'
  app.addHook('onRequest', async (request) => {
    request.auth = { user: { id: 'actor', name: 'Actor', role, businessId: excludedTenant } }
  })
  try {
    delete process.env.WEEX_RUNTIME_MODE
    await app.register(appointmentRoutes)
    await app.register(cashRegisterRoutes, { authorizeBusiness: async () => true })
    await app.register(businessRoutes)
    for (const [method, url, payload] of mutations) {
      const result = await app.inject({ method, url, payload })
      assert.equal(result.statusCode, 409, url)
      assert.equal(result.json().code, 'BUSINESS_OPERATIONS_EXCLUDED', url)
    }
    const spoofed = await app.inject({ method: 'PATCH', url: '/appointments/other', payload: { id: 'fixture' } })
    assert.equal(spoofed.statusCode, 200)
    assert.deepEqual(updated, ['other'])
    role = 'BUSINESS_ADMIN'
    const overridden = await app.inject({ method: 'POST', url: '/cash-register/open', payload: { businessId: 'other' } })
    assert.equal(overridden.statusCode, 409)
    role = 'SUPER_ADMIN'
    const other = await app.inject({ method: 'POST', url: '/cash-register/open', payload: { businessId: 'other' } })
    assert.equal(other.statusCode, 400)
    process.env.WEEX_RUNTIME_MODE = 'barber-pilot'
    const fly = await app.inject({ method: 'POST', url: '/cash-register/open', payload: { businessId: excludedTenant } })
    assert.equal(fly.statusCode, 400)
  } finally {
    AppointmentService.prototype.update = originalUpdate
    if (env === undefined) delete process.env.WEEX_RUNTIME_MODE
    else process.env.WEEX_RUNTIME_MODE = env
    for (const [index, model] of lookups.entries()) model.findFirst = original[index]
    await app.close()
  }
}))
