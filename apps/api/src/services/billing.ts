/**
 * Биллинг BlogOS: триал и платные тарифы, оплата Telegram Stars.
 *
 * Тарифы (фиксированы):
 *   trial   — 3 дня с регистрации, 1 канал, 20 AI-действий всего;
 *   starter — «Старт»: 490 ₽/мес (250 звёзд), 1 канал, 150 AI-действий/30 дней;
 *   pro     — «Про»: 990 ₽/мес (500 звёзд), 3 канала, 500 AI-действий/30 дней.
 *
 * AI-действие — строка generation_runs (успешный или неудачный вызов модели;
 * правиловые откаты без вызова модели строк не создают и не считаются).
 * Считаем по всем каналам пользователя: author_profiles.user_id.
 *
 * Доступ определяется датами, а не полем status в БД:
 *   trial — план trial и now < trial_ends_at;
 *   active — план starter/pro и now < period_end;
 *   иначе expired.
 *
 * Оплата: checkout создаёт pending-платёж и выставляет счёт sendInvoice (XTR);
 * webhook отвечает на pre_checkout_query и по successful_payment помечает
 * платёж paid и активирует подписку. Продление активной подписки сохраняет
 * period_start (окно квоты не сбрасывается) и добавляет 30 дней к period_end;
 * переход с триала/истёкшей — новый период с текущего момента.
 */
import { randomBytes } from 'node:crypto'
import { env, isTest } from '../env.ts'
import { query, queryOne } from '../db.ts'
import {
  aiQuotaExceeded,
  paymentRequired,
  telegramNotLinked,
  telegramUnavailable,
  validationError,
} from '../errors.ts'
import { liveString } from '../lib/liveEnv.ts'
import * as users from '../repositories/users.ts'
import { assertRateAllowed } from './authRateLimit.ts'
import { embeddingsProviderName } from './embeddings/index.ts'
import {
  answerPreCheckoutQuery,
  botUsername,
  sendInvoice,
  type TelegramMessage,
  type TelegramPreCheckoutQuery,
} from './telegramBot.ts'

export type PlanId = 'trial' | 'starter' | 'pro'
export type PaidPlanId = 'starter' | 'pro'
export type BillingStatusKind = 'trial' | 'active' | 'expired'

const DAY_MS = 24 * 60 * 60 * 1000
const PERIOD_DAYS = 30

export interface PaidPlan {
  id: PaidPlanId
  title: string
  price_rub: number
  stars: number
  channels: number
  ai_per_month: number
  days: number
}

/** Платные тарифы. Цены и звёзды берутся из env (дефолты: 490/990 ₽, 250/500 звёзд). */
export const PLANS: Record<PaidPlanId, PaidPlan> = {
  starter: {
    id: 'starter',
    title: 'Старт',
    price_rub: env.STARTER_PRICE_RUB,
    stars: env.BILLING_STARTER_STARS,
    channels: 1,
    ai_per_month: 150,
    days: PERIOD_DAYS,
  },
  pro: {
    id: 'pro',
    title: 'Про',
    price_rub: env.PRO_PRICE_RUB,
    stars: env.BILLING_PRO_STARS,
    channels: 3,
    ai_per_month: 500,
    days: PERIOD_DAYS,
  },
}

export const PAID_PLANS: PaidPlan[] = [PLANS.starter, PLANS.pro]

export function paidPlans(): PaidPlan[] {
  return [
    { ...PLANS.starter, price_rub: env.STARTER_PRICE_RUB, stars: env.BILLING_STARTER_STARS },
    { ...PLANS.pro, price_rub: env.PRO_PRICE_RUB, stars: env.BILLING_PRO_STARS },
  ]
}

/** Лимит AI-действий триала: 20 в проде; в тестах поднимается через env. */
function trialAiLimit(): number {
  const raw = liveString('BILLING_TRIAL_AI_ACTIONS', String(env.BILLING_TRIAL_AI_ACTIONS))
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20
}

export interface PlanLimits {
  channels: number
  aiLimit: number
  days: number
}

export function planLimits(plan: PlanId): PlanLimits {
  if (plan === 'starter') return { channels: 1, aiLimit: PLANS.starter.ai_per_month, days: PERIOD_DAYS }
  if (plan === 'pro') return { channels: 3, aiLimit: PLANS.pro.ai_per_month, days: PERIOD_DAYS }
  return { channels: 1, aiLimit: trialAiLimit(), days: env.TRIAL_DAYS }
}

export function channelLimitFor(plan: PlanId): number {
  return planLimits(plan).channels
}

export function planTitle(plan: PlanId): string {
  if (plan === 'starter') return 'Старт'
  if (plan === 'pro') return 'Про'
  return 'Пробный'
}

interface SubscriptionRow {
  user_id: number
  plan: string
  status: string
  trial_started_at: string | Date
  trial_ends_at: string | Date | null
  period_start: string | Date | null
  period_end: string | Date | null
}

interface PaymentRow {
  id: number
  user_id: number | null
  plan: string
  stars: number
  currency: string
  payload: string
  status: string
}

function toIso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

async function getSubscription(userId: number): Promise<SubscriptionRow | null> {
  return queryOne<SubscriptionRow>(
    `SELECT user_id, plan, status, trial_started_at, trial_ends_at, period_start, period_end
       FROM subscriptions WHERE user_id = $1`,
    [userId],
  )
}

/**
 * Ленивое создание подписки: пользователь без строки получает триал
 * с текущего момента (3 дня из TRIAL_DAYS). Повторный вызов безопасен.
 */
export async function ensureSubscription(userId: number): Promise<SubscriptionRow> {
  const inserted = await queryOne<SubscriptionRow>(
    `INSERT INTO subscriptions (user_id, plan, status, trial_started_at, trial_ends_at)
     VALUES ($1, 'trial', 'trial', now(), now() + make_interval(days => $2))
     ON CONFLICT (user_id) DO NOTHING
     RETURNING user_id, plan, status, trial_started_at, trial_ends_at, period_start, period_end`,
    [userId, env.TRIAL_DAYS],
  )
  if (inserted) return inserted
  const row = await getSubscription(userId)
  if (!row) throw new Error('Подписка не создана')
  return row
}

/**
 * AI-действия пользователя с момента fromIso: строки generation_runs по всем
 * его каналам. Правиловые откаты без вызова модели строк не создают.
 */
export async function countAiActions(userId: number, fromIso: string): Promise<number> {
  const row = await queryOne<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM generation_runs gr
       JOIN author_profiles ap ON ap.id = gr.author_id
      WHERE ap.user_id = $1 AND gr.created_at >= $2::timestamptz`,
    [userId, fromIso],
  )
  return Number(row?.count ?? 0)
}

async function countChannels(userId: number): Promise<number> {
  const row = await queryOne<{ count: number }>(
    `SELECT count(*)::int AS count FROM author_profiles WHERE user_id = $1`,
    [userId],
  )
  return Number(row?.count ?? 0)
}

export interface BillingAccess {
  userId: number
  plan: PlanId
  status: BillingStatusKind
  trialEndsAt: string | null
  periodStart: string | null
  periodEnd: string | null
  daysLeft: number
  aiUsed: number
  aiLimit: number
  channelsUsed: number
  channelsLimit: number
  allowed: boolean
}

export async function getAccess(userId: number): Promise<BillingAccess> {
  const sub = await ensureSubscription(userId)
  const plan: PlanId = sub.plan === 'starter' || sub.plan === 'pro' ? sub.plan : 'trial'
  const now = Date.now()
  const trialEndsAt = toIso(sub.trial_ends_at)
  const periodEnd = toIso(sub.period_end)
  const periodStart = toIso(sub.period_start)
  const trialStartedAt = toIso(sub.trial_started_at)

  let status: BillingStatusKind
  let allowed: boolean
  let from: string | null
  let endIso: string | null
  if (plan === 'trial') {
    const end = trialEndsAt ? new Date(trialEndsAt).getTime() : 0
    status = end > now ? 'trial' : 'expired'
    allowed = status === 'trial'
    from = trialStartedAt
    endIso = trialEndsAt
  } else {
    const end = periodEnd ? new Date(periodEnd).getTime() : 0
    status = end > now ? 'active' : 'expired'
    allowed = status === 'active'
    from = periodStart
    endIso = periodEnd
  }

  const limits = planLimits(plan)
  const aiUsed = from ? await countAiActions(userId, from) : 0
  const channelsUsed = await countChannels(userId)
  const endMs = endIso ? new Date(endIso).getTime() : 0
  const daysLeft = endMs > now ? Math.max(1, Math.ceil((endMs - now) / DAY_MS)) : 0

  return {
    userId,
    plan,
    status,
    trialEndsAt,
    periodStart,
    periodEnd: plan === 'trial' ? null : periodEnd,
    daysLeft,
    aiUsed,
    aiLimit: limits.aiLimit,
    channelsUsed,
    channelsLimit: limits.channels,
    allowed,
  }
}

export interface BillingStatusResponse {
  plan: PlanId
  status: BillingStatusKind
  trial_ends_at: string | null
  period_end: string | null
  days_left: number
  ai: { used: number; limit: number }
  channels: { used: number; limit: number }
  plans: PaidPlan[]
  bot_username: string
  currency: 'XTR'
}

/** Ответ GET /billing/status. */
export async function getBillingStatus(userId: number): Promise<BillingStatusResponse> {
  const access = await getAccess(userId)
  return {
    plan: access.plan,
    status: access.status,
    trial_ends_at: access.trialEndsAt,
    period_end: access.periodEnd,
    days_left: access.daysLeft,
    ai: { used: access.aiUsed, limit: access.aiLimit },
    channels: { used: access.channelsUsed, limit: access.channelsLimit },
    plans: paidPlans(),
    bot_username: botUsername(),
    currency: 'XTR',
  }
}

/**
 * Гейт AI-функций: подписка/триал активны и квота AI-действий не исчерпана.
 * Бросает 402 payment_required | ai_quota_exceeded.
 */
export async function assertAiAccess(userId: number): Promise<BillingAccess> {
  const access = await getAccess(userId)
  if (!access.allowed) {
    const reason = access.plan === 'trial' ? 'trial_expired' : 'subscription_expired'
    throw paymentRequired('Пробный период закончился — оформите подписку', {
      reason,
      plans: paidPlans(),
    })
  }
  if (access.aiUsed >= access.aiLimit) {
    throw aiQuotaExceeded('Закончились AI-действия на этот период — продлите подписку или перейдите на «Про»', {
      reason: 'quota',
      used: access.aiUsed,
      limit: access.aiLimit,
      plan: access.plan,
    })
  }
  return access
}

/** Владелец канала (author_profiles.user_id) или null, если канала нет. */
export async function ownerUserIdOfAuthor(authorId: number): Promise<number | null> {
  const row = await queryOne<{ user_id: number }>(
    'SELECT user_id FROM author_profiles WHERE id = $1',
    [authorId],
  )
  return row ? Number(row.user_id) : null
}

/**
 * Гейт по каналу (authorId) — для AI-маршрутов, которые работают с каналом.
 * Если канала нет, возвращает null: дальше сработает существующая проверка 404.
 */
export async function assertAiAccessForAuthor(authorId: number): Promise<BillingAccess | null> {
  const userId = await ownerUserIdOfAuthor(authorId)
  if (userId === null) return null
  return assertAiAccess(userId)
}

/**
 * Эмбеддинги — внешняя модель (OpenAI), если EMBEDDINGS_PROVIDER=openai.
 * По определению AI-действий они не пишут generation_runs, но подписка должна
 * закрывать и эту AI-функцию. Mock/none — локальные/выключенные, не гейтятся.
 */
export async function assertEmbeddingsModelAccess(authorId: number): Promise<void> {
  if (embeddingsProviderName() !== 'openai') return
  await assertAiAccessForAuthor(authorId)
}

/**
 * Лимит каналов по тарифу. В NODE_ENV=test обход включён (существующие тесты
 * создают много каналов на пользователя); в проде лимит обязателен.
 * Для проверки в тестах: BILLING_ENFORCE_CHANNEL_LIMIT=1.
 */
export function channelLimitEnforced(): boolean {
  return !isTest || process.env.BILLING_ENFORCE_CHANNEL_LIMIT === '1'
}

export async function assertCanCreateChannel(userId: number): Promise<void> {
  if (!channelLimitEnforced()) return
  const access = await getAccess(userId)
  if (access.channelsUsed >= access.channelsLimit) {
    throw paymentRequired(
      `Лимит каналов на тарифе «${planTitle(access.plan)}»: ${access.channelsLimit} — оформите подписку или перейдите на «Про»`,
      {
        reason: 'channel_limit',
        plan: access.plan,
        used: access.channelsUsed,
        limit: access.channelsLimit,
        plans: paidPlans(),
      },
    )
  }
}

export interface CheckoutResult {
  ok: true
  plan: PaidPlanId
  stars: number
  message: string
}

function pluralChannels(count: number): string {
  if (count % 10 === 1 && count % 100 !== 11) return 'канал'
  if ([2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100)) return 'канала'
  return 'каналов'
}

/**
 * POST /billing/checkout: создаёт pending-платёж и выставляет счёт Stars
 * в личный чат с ботом. 409 telegram_not_linked, 503 telegram_unavailable.
 */
export async function checkout(userId: number, planInput: string): Promise<CheckoutResult> {
  if (planInput !== 'starter' && planInput !== 'pro') {
    throw validationError('Неизвестный тариф', { reason: 'unknown_plan', allowed: ['starter', 'pro'] })
  }
  assertRateAllowed(
    `billing-checkout:${userId}`,
    5,
    60_000,
    'Слишком часто: попробуйте выставить счёт через минуту',
  )
  const plan = planInput === 'pro' ? PLANS.pro : PLANS.starter

  const user = await users.getById(userId)
  const telegramId = user?.telegram_id
  if (!user || telegramId === null || telegramId === undefined || String(telegramId).trim() === '') {
    throw telegramNotLinked()
  }

  const payload = `sub:${userId}:${plan.id}:${randomBytes(8).toString('hex')}`
  const created = await queryOne<{ id: number }>(
    `INSERT INTO payments (user_id, plan, stars, currency, payload, status)
     VALUES ($1, $2, $3, 'XTR', $4, 'pending')
     RETURNING id`,
    [userId, plan.id, plan.stars, payload],
  )
  if (!created) throw new Error('Платёж не создан')

  try {
    await sendInvoice({
      chatId: Number(telegramId),
      title: `BlogOS · ${plan.title}, ${plan.days} дней`,
      description: `Подписка BlogOS «${plan.title}» на ${plan.days} дней: ${plan.channels} ${pluralChannels(plan.channels)} и ${plan.ai_per_month} AI-действий.`,
      payload,
      prices: [{ label: `BlogOS ${plan.title}, ${plan.days} дней`, amount: plan.stars }],
      currency: 'XTR',
      protectContent: true,
    })
  } catch (error) {
    // Счёт не ушёл — платёж не должен остаться pending и «съесть» попытку.
    await query(`UPDATE payments SET status = 'failed' WHERE id = $1`, [created.id])
    console.warn('[billing] sendInvoice не выполнен:', error instanceof Error ? error.message : error)
    throw telegramUnavailable()
  }

  const username = botUsername()
  return {
    ok: true,
    plan: plan.id,
    stars: plan.stars,
    message: `Счёт на ${plan.stars} звёзд отправлен в бота @${username} — оплатите его в чате с ботом`,
  }
}

/**
 * pre_checkout_query: проверяем pending-платёж, валюту XTR и сумму.
 * Отвечаем ВСЕГДА (ok=true или ok=false с причиной), иначе Telegram ретраит.
 */
export async function handlePreCheckoutQuery(
  queryPayload: TelegramPreCheckoutQuery,
): Promise<boolean> {
  let ok = false
  let errorMessage: string | undefined
  try {
    const payment = await queryOne<PaymentRow>(
      `SELECT id, user_id, plan, stars, currency, payload, status
         FROM payments WHERE payload = $1`,
      [queryPayload.invoice_payload],
    )
    if (!payment) errorMessage = 'Счёт не найден'
    else if (payment.status !== 'pending') errorMessage = 'Счёт уже оплачен или отменён'
    else if (queryPayload.currency !== 'XTR') errorMessage = 'Поддерживается только оплата звёздами Telegram'
    else if (Number(queryPayload.total_amount) !== Number(payment.stars)) errorMessage = 'Сумма счёта не совпадает'
    else if (payment.plan !== 'starter' && payment.plan !== 'pro') errorMessage = 'Неизвестный тариф'
    else if (payment.user_id === null) errorMessage = 'Счёт не привязан к пользователю'
    else ok = true
  } catch (error) {
    console.warn('[billing] pre_checkout_query не проверен:', error instanceof Error ? error.message : error)
    errorMessage = 'Не удалось проверить счёт'
  }

  try {
    await answerPreCheckoutQuery(queryPayload.id, ok, ok ? undefined : (errorMessage ?? 'Оплата недоступна'))
  } catch (error) {
    console.warn('[billing] answerPreCheckoutQuery не выполнен:', error instanceof Error ? error.message : error)
  }
  return ok
}

/** Активирует/продлевает платный период. См. правила периодов в шапке файла. */
async function activateSubscription(userId: number, plan: PaidPlanId): Promise<void> {
  const sub = await ensureSubscription(userId)
  const now = new Date()
  const currentEnd = sub.period_end ? new Date(sub.period_end) : null
  const activePaid = sub.plan !== 'trial' && currentEnd !== null && currentEnd.getTime() > now.getTime()
  const periodStart = activePaid && sub.period_start ? toIso(sub.period_start)! : now.toISOString()
  const baseMs = activePaid && currentEnd ? currentEnd.getTime() : now.getTime()
  const periodEnd = new Date(baseMs + PERIOD_DAYS * DAY_MS).toISOString()
  await query(
    `UPDATE subscriptions
        SET plan = $2, status = 'active', period_start = $3, period_end = $4
      WHERE user_id = $1`,
    [userId, plan, periodStart, periodEnd],
  )
}

/**
 * successful_payment: атомарно помечаем pending-платёж paid (повторная
 * доставка того же charge_id не продлит подписку второй раз) и активируем тариф.
 */
export async function handleSuccessfulPayment(message: TelegramMessage): Promise<boolean> {
  const payment = message.successful_payment
  if (!payment) return false
  if (payment.currency !== 'XTR') {
    console.warn('[billing] successful_payment с неожиданной валютой:', payment.currency)
    return false
  }

  const claimed = await queryOne<PaymentRow>(
    `UPDATE payments
        SET status = 'paid',
            telegram_payment_charge_id = $2,
            provider_payment_charge_id = $3
      WHERE payload = $1
        AND status = 'pending'
        AND currency = 'XTR'
        AND stars = $4
      RETURNING id, user_id, plan, stars, currency, payload, status`,
    [
      payment.invoice_payload,
      payment.telegram_payment_charge_id,
      payment.provider_payment_charge_id ?? null,
      Number(payment.total_amount),
    ],
  )
  if (!claimed) return false
  if (claimed.user_id === null) {
    console.warn('[billing] оплачен счёт без пользователя:', claimed.payload)
    return false
  }
  if (claimed.plan !== 'starter' && claimed.plan !== 'pro') return false
  await activateSubscription(Number(claimed.user_id), claimed.plan)
  return true
}
