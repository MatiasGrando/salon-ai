export function runtimeExcludedBusinessIds(env: Record<string, string | undefined> = process.env): string[] {
  const values = (env.RUNTIME_EXCLUDED_BUSINESS_IDS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  if (values.some(value => !/^[A-Za-z0-9_-]{1,100}$/.test(value))) throw new Error('Invalid RUNTIME_EXCLUDED_BUSINESS_IDS')
  return [...new Set(values)]
}
export function runtimeBusinessAllowed(businessId: string) {
  return !runtimeExcludedBusinessIds().includes(businessId)
}
export function runtimeBusinessWhere() {
  const excluded = runtimeExcludedBusinessIds()
  return excluded.length ? { businessId: { notIn: excluded } } : {}
}
export function activeRuntimeBusinessWhere() {
  const excluded = runtimeExcludedBusinessIds()
  return { accountStatus: 'ACTIVE' as const, ...(excluded.length ? { id: { notIn: excluded } } : {}) }
}

export function runtimeCrmExcludedBusinessIds() {
  return process.env.WEEX_RUNTIME_MODE === 'barber-pilot' ? [] : runtimeExcludedBusinessIds()
}

export const businessOperationsExcluded = {
  code: 'BUSINESS_OPERATIONS_EXCLUDED',
  message: 'Esta operación del comercio no está habilitada en este entorno.'
} as const
