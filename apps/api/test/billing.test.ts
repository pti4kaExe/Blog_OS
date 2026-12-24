/**
 * Биллинг: триал, лимиты AI-действий и каналов, оплата Telegram Stars.
 *
 * Сеть не используется: Bot API (sendInvoice / answerPreCheckoutQuery /
 * sendMessage) подменяется через installFetchMock. В общем прогоне тестов
 * квота триала поднята (test/env.ts), здесь она временно выставляется в 20,
 * чтобы проверить реальное прод-поведение.
 */
import test, { afterEach, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  PLANS,
  assertAiAccess,
  channelLimitEnforced,
  channelLimitFor,
  checkout,
  getBillingStatus,
  handleSuccessfulPayment,
  planLimits,
} from '../src/services/billing.ts'
import {
  api,
  bootstrap,
  createProfile,
  db,
  dbOne,
  freshUser,
  installFetchMock,
  jsonResponse,
} from './helpers.ts'

const BOT_TOKEN = '999002:test-billing-bot-token'
const BOT_USERNAME = 'blogos_billing_test_bot'
const WEBHOOK_SECRET = 'test-billing-webhook-secret'

// Окружение задаём перед каждым тестом: при --test-isolation=none соседние
// файлы могут менять те же переменные (токен бота, лимиты), и «сохранённые»
// значения модуля к моменту теста уже не те.
function resetEnv(): void {
  process.env.TELEGRAM_BOT_TOKEN = ''
  process.env.TELEGRAM_BOT_USERNAME = ''
  process.env.TELEGRAM_WEBHOOK_SECRET = ''
  process.env.BILLING_TRIAL_AI_ACTIONS = '100000'
  delete process.env.BILLING_ENFORCE_CHANNEL_LIMIT
}

function setBotEnv(): void {
  process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN
  process.env.TELEGRAM_BOT_USERNAME = BOT_USERNAME
  process.env.TELEGRAM_WEBHOOK_SECRET = WEBHOOK_SECRET
}

async function sendWebhook(payload: unknown) {
  return api('POST', '/telegram/webhook', {
    body: payload,
    headers: { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
  })
}

interface BillingStatusBody {
  plan: string
  status: string
  trial_ends_at: string | null
  period_end: string | null
  days_left: number
  ai: { used: number; limit: number }
  channels: { used: number; limit: number }
  plans: Array<{
    id: string
    title: string
    price_rub: number
    stars: number
    channels: number
    ai_per_month: number
    days: number
  }>
  bot_username: string
  currency: string
}

interface TelegramCall {
  url: string
  method: string
  body: Record<string, unknown>
}

/** Подменяет Bot API и записывает вызовы (метод + тело). */
function mockBotApi(): TelegramCall[] {
  const calls: TelegramCall[] = []
  installFetchMock((url, init) => {
    const method = url.split('/').pop() ?? ''
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    } catch {
      body = {}
    }
    calls.push({ url, method, body })
    if (method === 'sendInvoice') return jsonResponse({ ok: true, result: { message_id: 100 } })
    if (method === 'answerPreCheckoutQuery') return jsonResponse({ ok: true, result: true })
    if (method === 'sendMessage') return jsonResponse({ ok: true, result: { message_id: 101 } })
    return jsonResponse({ ok: true, result: true })
  })
  return calls
}

async function createInvoice(
  token: string,
  telegramId: number,
  plan: 'starter' | 'pro',
): Promise<{ payload: string; stars: number }> {
  const calls = mockBotApi()
  try {
    const response = await api<{ ok: boolean; stars: number; message: string }>(
      'POST',
      '/billing/checkout',
      { token, body: { plan } },
    )
    assert.equal(response.status, 200, `checkout ${plan}: ${JSON.stringify(response.body)}`)
    const invoice = calls.find((call) => call.method === 'sendInvoice')
    assert.ok(invoice, 'sendInvoice вызван')
    return { payload: String(invoice.body.payload ?? ''), stars: Number(invoice.body.prices ? (invoice.body.prices as Array<{ amount: number }>)[0]?.amount : 0) }
  } finally {
    // Восстанавливаем fetch до следующего теста.
    globalThis.fetch = originalFetch
  }
}

const originalFetch = globalThis.fetch

before(async () => {
  await bootstrap()
})

beforeEach(() => {
  resetEnv()
  setBotEnv()
})

afterEach(() => {
  resetEnv()
})

test('статус нового пользователя: trial, 20 AI-действий, 1 канал, два тарифа', async () => {
  process.env.BILLING_TRIAL_AI_ACTIONS = '20'
  try {
    const user = await freshUser('Биллинг-статус')
    const response = await api<BillingStatusBody>('GET', '/billing/status', {
      token: user.token,
    })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.plan, 'trial')
    assert.equal(response.body.status, 'trial')
    assert.equal(response.body.ai.used, 0)
    assert.equal(response.body.ai.limit, 20)
    assert.equal(response.body.channels.used, 0)
    assert.equal(response.body.channels.limit, 1)
    assert.equal(response.body.currency, 'XTR')
    assert.equal(response.body.bot_username, BOT_USERNAME)
    assert.ok(response.body.trial_ends_at, 'trial_ends_at заполнен')
    assert.equal(response.body.period_end, null)
    assert.ok(response.body.days_left >= 1 && response.body.days_left <= 3)

    assert.equal(response.body.plans.length, 2)
    assert.deepEqual(
      response.body.plans.map((plan) => plan.id),
      ['starter', 'pro'],
    )
    const [starter, pro] = response.body.plans
    assert.deepEqual(starter, {
      id: 'starter',
      title: 'Старт',
      price_rub: 490,
      stars: 250,
      channels: 1,
      ai_per_month: 150,
      days: 30,
    })
    assert.deepEqual(pro, {
      id: 'pro',
      title: 'Про',
      price_rub: 990,
      stars: 500,
      channels: 3,
      ai_per_month: 500,
      days: 30,
    })

    // Подписка создаётся при входе (ensureSubscription в upsertUser).
    const sub = await dbOne<{ plan: string; status: string }>(
      'SELECT plan, status FROM subscriptions WHERE user_id = $1',
      [user.user.id],
    )
    assert.ok(sub, 'строка subscriptions создана при регистрации')
    assert.equal(sub.plan, 'trial')
    assert.equal(sub.status, 'trial')
  } finally {
    delete process.env.BILLING_TRIAL_AI_ACTIONS
  }
})

test('истёкший триал → AI-маршрут отвечает 402 payment_required (trial_expired)', async () => {
  const user = await freshUser('Биллинг-триал')
  const profile = await createProfile(user.token)
  await db('UPDATE subscriptions SET trial_ends_at = now() - interval \'1 day\' WHERE user_id = $1', [
    user.user.id,
  ])

  const response = await api<{
    error: { code: string; message: string; details: { reason?: string; plans?: unknown[] } }
  }>('POST', `/author-profiles/${String(profile.id)}/tov/analyze`, {
    token: user.token,
    body: { texts: ['Тестовый текст для анализа стиля. '.repeat(9)], use_llm: true },
  })
  assert.equal(response.status, 402)
  assert.equal(response.body.error.code, 'payment_required')
  assert.equal(response.body.error.message, 'Пробный период закончился — оформите подписку')
  assert.equal(response.body.error.details.reason, 'trial_expired')
  assert.equal(response.body.error.details.plans?.length, 2)

  // Подписка истекла (платная, но period_end в прошлом) → subscription_expired.
  await db(
    `UPDATE subscriptions
        SET plan = 'starter', status = 'active', period_start = now() - interval '40 days',
            period_end = now() - interval '10 days'
      WHERE user_id = $1`,
    [user.user.id],
  )
  const expiredPaid = await api<{
    error: { code: string; details: { reason?: string } }
  }>('POST', `/author-profiles/${String(profile.id)}/tov/analyze`, {
    token: user.token,
    body: { texts: ['Тестовый текст для анализа стиля. '.repeat(9)], use_llm: true },
  })
  assert.equal(expiredPaid.status, 402)
  assert.equal(expiredPaid.body.error.code, 'payment_required')
  assert.equal(expiredPaid.body.error.details.reason, 'subscription_expired')

  // Статус тоже показывает expired.
  const status = await api<BillingStatusBody>('GET', '/billing/status', { token: user.token })
  assert.equal(status.body.plan, 'starter')
  assert.equal(status.body.status, 'expired')
  assert.equal(status.body.days_left, 0)
})

test('квота триала: 20 generation_runs → 402 ai_quota_exceeded', async () => {
  process.env.BILLING_TRIAL_AI_ACTIONS = '20'
  try {
    const user = await freshUser('Биллинг-квота')
    const profile = await createProfile(user.token)
    const profileId = Number(profile.id)
    await db(
      `INSERT INTO generation_runs (author_id, task_type, model, status)
       SELECT $1, 'lint', 'mock', 'success' FROM generate_series(1, 20)`,
      [profileId],
    )

    const before = await api<BillingStatusBody>('GET', '/billing/status', { token: user.token })
    assert.equal(before.body.ai.used, 20)
    assert.equal(before.body.ai.limit, 20)

    const response = await api<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>('POST', `/author-profiles/${profileId}/tov/analyze`, {
      token: user.token,
      body: { texts: ['Тестовый текст для анализа стиля. '.repeat(9)], use_llm: true },
    })
    assert.equal(response.status, 402)
    assert.equal(response.body.error.code, 'ai_quota_exceeded')
    assert.equal(
      response.body.error.message,
      'Закончились AI-действия на этот период — продлите подписку или перейдите на «Про»',
    )
    assert.deepEqual(response.body.error.details, {
      reason: 'quota',
      used: 20,
      limit: 20,
      plan: 'trial',
    })

    // Тот же гейт срабатывает и на другом AI-маршруте (lint черновика).
    const draft = await api<{ id: number }>('POST', `/author-profiles/${profileId}/drafts`, {
      token: user.token,
      body: { title: 'Квота', text: 'Текст черновика для проверки квоты AI-действий.' },
    })
    const lint = await api<{ error: { code: string } }>(
      'POST',
      `/drafts/${String(draft.body.id)}/lint`,
      { token: user.token, body: { use_llm: true } },
    )
    assert.equal(lint.status, 402)
    assert.equal(lint.body.error.code, 'ai_quota_exceeded')

    // Прямой вызов политики тоже бросает 402.
    await assert.rejects(
      () => assertAiAccess(Number(user.user.id)),
      (error: { code?: string }) => error.code === 'ai_quota_exceeded',
    )
  } finally {
    delete process.env.BILLING_TRIAL_AI_ACTIONS
  }
})

test('checkout: счёт Telegram Stars со stars, XTR, без provider_token; платёж pending', async () => {
  const user = await freshUser('Биллинг-счёт')
  const telegramId = Number(user.user.telegram_id)
  const calls = mockBotApi()
  try {
    const response = await api<{ ok: boolean; plan: string; stars: number; message: string }>(
      'POST',
      '/billing/checkout',
      { token: user.token, body: { plan: 'starter' } },
    )
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.ok, true)
    assert.equal(response.body.plan, 'starter')
    assert.equal(response.body.stars, 250)
    assert.equal(
      response.body.message,
      `Счёт на 250 звёзд отправлен в бота @${BOT_USERNAME} — оплатите его в чате с ботом`,
    )

    const invoice = calls.find((call) => call.method === 'sendInvoice')
    assert.ok(invoice, 'sendInvoice вызван')
    assert.equal(invoice.body.chat_id, telegramId)
    assert.equal(invoice.body.currency, 'XTR')
    assert.equal(invoice.body.protect_content, true)
    assert.equal(invoice.body.provider_token, undefined, 'для XTR provider_token не передаётся')
    assert.ok(String(invoice.body.title).includes('Старт'))
    assert.ok(String(invoice.body.title).includes('30 дней'))
    assert.deepEqual(invoice.body.prices, [
      { label: 'BlogOS Старт, 30 дней', amount: 250 },
    ])

    const payload = String(invoice.body.payload)
    assert.ok(payload.startsWith(`sub:${String(user.user.id)}:starter:`))
    const payment = await dbOne<{ plan: string; stars: number; status: string; currency: string }>(
      'SELECT plan, stars, status, currency FROM payments WHERE payload = $1',
      [payload],
    )
    assert.ok(payment)
    assert.equal(payment.plan, 'starter')
    assert.equal(payment.stars, 250)
    assert.equal(payment.status, 'pending')
    assert.equal(payment.currency, 'XTR')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('checkout: неизвестный тариф → 400; нет telegram_id → 409 telegram_not_linked', async () => {
  const user = await freshUser('Биллинг-ошибки')
  const bad = await api<{ error: { code: string } }>('POST', '/billing/checkout', {
    token: user.token,
    body: { plan: 'business' },
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'validation_error')

  // В схеме users.telegram_id NOT NULL, поэтому «нет пользователя» — тот же
  // путь отказа, что и отсутствие telegram_id: счёт отправить некуда.
  await assert.rejects(
    () => checkout(987_654_321, 'starter'),
    (error: { code?: string; status?: number }) =>
      error.code === 'telegram_not_linked' && error.status === 409,
  )
})

test('вебхук: pre_checkout_query всегда получает ответ; неверная сумма/чужой payload → отказ', async () => {
  const user = await freshUser('Биллинг-precheckout')
  const telegramId = Number(user.user.telegram_id)
  const invoice = await createInvoice(user.token, telegramId, 'starter')

  const calls = mockBotApi()
  try {
    const okUpdate = {
      update_id: 101,
      pre_checkout_query: {
        id: 'q-ok',
        from: { id: telegramId, first_name: 'Автор' },
        currency: 'XTR',
        total_amount: invoice.stars,
        invoice_payload: invoice.payload,
      },
    }
    const okResponse = await sendWebhook(okUpdate)
    assert.equal(okResponse.status, 200)
    let answer = calls.find((call) => call.method === 'answerPreCheckoutQuery')
    assert.ok(answer, 'answerPreCheckoutQuery вызван')
    assert.equal(answer.body.pre_checkout_query_id, 'q-ok')
    assert.equal(answer.body.ok, true)
    assert.equal(answer.body.error_message, undefined)

    // Неверная сумма — отказ, но ответ всё равно отправлен.
    const wrongAmount = {
      update_id: 102,
      pre_checkout_query: {
        id: 'q-sum',
        from: { id: telegramId },
        currency: 'XTR',
        total_amount: invoice.stars - 1,
        invoice_payload: invoice.payload,
      },
    }
    assert.equal((await sendWebhook(wrongAmount)).status, 200)
    answer = calls.filter((call) => call.method === 'answerPreCheckoutQuery').at(-1)
    assert.equal(answer?.body.pre_checkout_query_id, 'q-sum')
    assert.equal(answer?.body.ok, false)
    assert.ok(typeof answer?.body.error_message === 'string' && answer.body.error_message.length > 0)

    // Неизвестный payload — отказ с ответом.
    const unknown = {
      update_id: 103,
      pre_checkout_query: {
        id: 'q-unknown',
        from: { id: telegramId },
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: 'sub:0:starter:unknown',
      },
    }
    assert.equal((await sendWebhook(unknown)).status, 200)
    answer = calls.filter((call) => call.method === 'answerPreCheckoutQuery').at(-1)
    assert.equal(answer?.body.pre_checkout_query_id, 'q-unknown')
    assert.equal(answer?.body.ok, false)

    // Платёж остался pending: отказы не меняют состояние.
    const payment = await dbOne<{ status: string }>(
      'SELECT status FROM payments WHERE payload = $1',
      [invoice.payload],
    )
    assert.equal(payment?.status, 'pending')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('вебхук: successful_payment активирует starter; повтор не продлевает; pro продлевает период', async () => {
  const user = await freshUser('Биллинг-оплата')
  const telegramId = Number(user.user.telegram_id)
  const userId = Number(user.user.id)

  const starterInvoice = await createInvoice(user.token, telegramId, 'starter')
  const calls = mockBotApi()
  try {
    const paymentUpdate = {
      update_id: 201,
      message: {
        message_id: 1,
        chat: { id: telegramId, type: 'private' },
        from: { id: telegramId, first_name: 'Автор' },
        successful_payment: {
          currency: 'XTR',
          total_amount: starterInvoice.stars,
          invoice_payload: starterInvoice.payload,
          telegram_payment_charge_id: 'charge-starter-1',
          provider_payment_charge_id: 'provider-1',
        },
      },
    }
    assert.equal((await sendWebhook(paymentUpdate)).status, 200)

    let status = await api<BillingStatusBody>('GET', '/billing/status', { token: user.token })
    assert.equal(status.body.plan, 'starter')
    assert.equal(status.body.status, 'active')
    assert.ok(status.body.period_end, 'period_end заполнен')
    assert.equal(status.body.ai.limit, 150)
    assert.equal(status.body.channels.limit, 1)
    const periodEnd1 = new Date(String(status.body.period_end)).getTime()
    const days = (periodEnd1 - Date.now()) / (24 * 60 * 60 * 1000)
    assert.ok(days > 29 && days < 31, `period_end ≈ 30 дней (сейчас ${days.toFixed(2)})`)

    const paid = await dbOne<{
      status: string
      telegram_payment_charge_id: string | null
      provider_payment_charge_id: string | null
    }>(
      'SELECT status, telegram_payment_charge_id, provider_payment_charge_id FROM payments WHERE payload = $1',
      [starterInvoice.payload],
    )
    assert.equal(paid?.status, 'paid')
    assert.equal(paid?.telegram_payment_charge_id, 'charge-starter-1')
    assert.equal(paid?.provider_payment_charge_id, 'provider-1')
    const sub1 = await dbOne<{ plan: string; status: string; period_start: string; period_end: string }>(
      'SELECT plan, status, period_start, period_end FROM subscriptions WHERE user_id = $1',
      [userId],
    )
    assert.equal(sub1?.plan, 'starter')
    assert.equal(sub1?.status, 'active')

    // Повторная доставка того же charge_id не продлевает второй раз.
    assert.equal((await sendWebhook(paymentUpdate)).status, 200)
    const subAfterRepeat = await dbOne<{ period_end: string }>(
      'SELECT period_end FROM subscriptions WHERE user_id = $1',
      [userId],
    )
    assert.equal(
      new Date(String(subAfterRepeat?.period_end)).getTime(),
      new Date(String(sub1?.period_end)).getTime(),
      'period_end не изменился при повторе',
    )

    // Неизвестный payload — 200 и ничего не меняет.
    const unknown = {
      update_id: 202,
      message: {
        message_id: 2,
        chat: { id: telegramId, type: 'private' },
        from: { id: telegramId, first_name: 'Автор' },
        successful_payment: {
          currency: 'XTR',
          total_amount: 250,
          invoice_payload: 'sub:0:starter:unknown',
          telegram_payment_charge_id: 'charge-unknown',
        },
      },
    }
    assert.equal((await sendWebhook(unknown)).status, 200)

    // Апгрейд до «Про»: активная подписка продлевается на 30 дней от period_end,
    // period_start не сдвигается (окно квоты не обнуляется).
    const proInvoice = await createInvoice(user.token, telegramId, 'pro')
    const proUpdate = {
      update_id: 203,
      message: {
        message_id: 3,
        chat: { id: telegramId, type: 'private' },
        from: { id: telegramId, first_name: 'Автор' },
        successful_payment: {
          currency: 'XTR',
          total_amount: proInvoice.stars,
          invoice_payload: proInvoice.payload,
          telegram_payment_charge_id: 'charge-pro-1',
        },
      },
    }
    assert.equal((await sendWebhook(proUpdate)).status, 200)
    status = await api<BillingStatusBody>('GET', '/billing/status', { token: user.token })
    assert.equal(status.body.plan, 'pro')
    assert.equal(status.body.status, 'active')
    assert.equal(status.body.ai.limit, 500)
    assert.equal(status.body.channels.limit, 3)
    const periodEnd2 = new Date(String(status.body.period_end)).getTime()
    assert.ok(
      Math.abs(periodEnd2 - (periodEnd1 + 30 * 24 * 60 * 60 * 1000)) < 5000,
      'period_end продлён на 30 дней от старого конца',
    )
    const sub2 = await dbOne<{ period_start: string }>(
      'SELECT period_start FROM subscriptions WHERE user_id = $1',
      [userId],
    )
    assert.equal(
      new Date(String(sub2?.period_start)).getTime(),
      new Date(String(sub1?.period_start)).getTime(),
      'period_start не сдвинулся при продлении',
    )

    // Нет оплаты с неверной валютой (например, RUB) — не активируется.
    const wrongCurrency = {
      update_id: 204,
      message: {
        message_id: 4,
        chat: { id: telegramId, type: 'private' },
        from: { id: telegramId, first_name: 'Автор' },
        successful_payment: {
          currency: 'RUB',
          total_amount: 250,
          invoice_payload: starterInvoice.payload,
          telegram_payment_charge_id: 'charge-rub',
        },
      },
    }
    assert.equal((await sendWebhook(wrongCurrency)).status, 200)
    const handled = await handleSuccessfulPayment({
      message_id: 5,
      chat: { id: telegramId, type: 'private' },
      successful_payment: {
        currency: 'RUB',
        total_amount: 250,
        invoice_payload: starterInvoice.payload,
        telegram_payment_charge_id: 'charge-rub-2',
      },
    })
    assert.equal(handled, false)
    // Подтверждение об оплате отправлено в чат.
    assert.ok(calls.some((call) => call.method === 'sendMessage'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('лимит каналов по тарифу: trial/starter — 1, pro — 3; в тестах включается флагом', async () => {
  // Юнит-проверка политики.
  assert.equal(planLimits('trial').channels, 1)
  assert.equal(planLimits('starter').channels, 1)
  assert.equal(planLimits('pro').channels, 3)
  assert.equal(planLimits('starter').aiLimit, 150)
  assert.equal(planLimits('pro').aiLimit, 500)
  assert.equal(planLimits('trial').aiLimit, Number(process.env.BILLING_TRIAL_AI_ACTIONS))
  assert.equal(channelLimitFor('trial'), 1)
  assert.equal(channelLimitFor('pro'), 3)
  assert.equal(PLANS.starter.price_rub, 490)
  assert.equal(PLANS.pro.price_rub, 990)
  assert.equal(PLANS.starter.stars, 250)
  assert.equal(PLANS.pro.stars, 500)

  // По умолчанию в NODE_ENV=test лимит каналов не применяется (старые тесты).
  assert.equal(channelLimitEnforced(), false)

  process.env.BILLING_ENFORCE_CHANNEL_LIMIT = '1'
  const user = await freshUser('Биллинг-каналы')
  const userId = Number(user.user.id)
  try {
    const create = (name: string) =>
      api<{ id?: number; error?: { code: string; details?: Record<string, unknown> } }>(
        'POST',
        '/author-profiles',
        { token: user.token, body: { name, platform: 'telegram' } },
      )

    const first = await create('Канал первый')
    assert.equal(first.status, 201, JSON.stringify(first.body))
    const second = await create('Канал второй')
    assert.equal(second.status, 402)
    assert.equal(second.body.error?.code, 'payment_required')
    assert.equal(second.body.error?.details?.reason, 'channel_limit')
    assert.equal(second.body.error?.details?.limit, 1)

    // Перевели на «Про» — доступно 3 канала.
    await db(
      `UPDATE subscriptions SET plan = 'pro', status = 'active', period_start = now(),
              period_end = now() + interval '30 days' WHERE user_id = $1`,
      [userId],
    )
    assert.equal((await create('Канал второй')).status, 201)
    assert.equal((await create('Канал третий')).status, 201)
    const fourth = await create('Канал четвёртый')
    assert.equal(fourth.status, 402)
    assert.equal(fourth.body.error?.details?.reason, 'channel_limit')
    assert.equal(fourth.body.error?.details?.limit, 3)

    // Статус показывает использованные каналы и лимит.
    const status = await api<BillingStatusBody>('GET', '/billing/status', { token: user.token })
    assert.equal(status.body.channels.used, 3)
    assert.equal(status.body.channels.limit, 3)
  } finally {
    delete process.env.BILLING_ENFORCE_CHANNEL_LIMIT
    await api('DELETE', '/users/me', { token: user.token })
  }
})

test('getBillingStatus: истёкший триал отдаёт status=expired и days_left=0 (сервис)', async () => {
  const user = await freshUser('Биллинг-сервис')
  await db('UPDATE subscriptions SET trial_ends_at = now() - interval \'1 hour\' WHERE user_id = $1', [
    user.user.id,
  ])
  const status = await getBillingStatus(Number(user.user.id))
  assert.equal(status.plan, 'trial')
  assert.equal(status.status, 'expired')
  assert.equal(status.days_left, 0)
  assert.equal(status.ai.used, 0)
})
