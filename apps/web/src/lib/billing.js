/**
 * Подписка, тарифы и пейволл — чистые помощники для клиента.
 *
 * Все данные приходят с сервера (GET /billing/status); здесь только подписи
 * и правила: что показать в бейдже, в шапке экрана «Подписка» и в пейволле,
 * и когда пейволл считается снятым после оплаты.
 */
import { fmtDate } from './format.js'

const PLAN_FALLBACK = { trial: 'Пробный период', starter: 'Старт', pro: 'Про' }

export function planTitle(planId, plans) {
  if (Array.isArray(plans)) {
    const found = plans.find((plan) => plan && plan.id === planId)
    if (found && found.title) return found.title
  }
  return PLAN_FALLBACK[planId] || planId || 'Тариф'
}

function daysWord(days) {
  return `${Math.max(0, Math.trunc(Number(days) || 0))} дн.`
}

/** Компактный бейдж статуса: «Триал: 2 дн.» / «Старт» / «Триал закончился». */
export function billingBadge(billing) {
  if (!billing) return ''
  if (billing.plan === 'trial') {
    if (billing.status === 'expired') return 'Триал закончился'
    return `Триал: ${daysWord(billing.days_left)}`
  }
  const title = planTitle(billing.plan, billing.plans)
  if (billing.status === 'active') return title
  return `${title}: истёк`
}

/** Тон бейджа для CSS: нейтральный, предупреждение или ошибка. */
export function billingTone(billing) {
  if (!billing) return 'muted'
  if (billing.status === 'expired') return 'bad'
  if (billing.plan === 'trial') return 'warn'
  return 'good'
}

/** Заголовок и пояснение для карточки статуса на экране «Подписка». */
export function billingHeadline(billing) {
  if (!billing) return { tone: 'muted', title: 'Подписка', detail: '' }
  if (billing.plan === 'trial') {
    if (billing.status === 'expired') {
      return {
        tone: 'bad',
        title: 'Пробный период закончился',
        detail: 'AI-функции недоступны. Выберите тариф, чтобы продолжить создавать посты.',
      }
    }
    const until = billing.trial_ends_at ? ` Доступ открыт до ${fmtDate(billing.trial_ends_at)}.` : ''
    return {
      tone: 'warn',
      title: `Пробный период · осталось ${daysWord(billing.days_left)}`,
      detail: `3 дня бесплатно, потом 490 ₽/мес.${until}`,
    }
  }
  const title = planTitle(billing.plan, billing.plans)
  if (billing.status === 'active') {
    const until = billing.period_end ? fmtDate(billing.period_end) : null
    return {
      tone: 'good',
      title: until ? `Тариф ${title} · активен до ${until}` : `Тариф ${title} · активен`,
      detail: 'AI-действия и каналы доступны в пределах лимитов тарифа.',
    }
  }
  return {
    tone: 'bad',
    title: `Тариф ${title} · истёк`,
    detail: 'Продлите подписку, чтобы AI-функции снова заработали.',
  }
}

/** Что показать в пейволле при 402. */
export function paywallCopy(paywall, billing) {
  const details = (paywall && paywall.details) || {}
  const reason = details.reason || (paywall && paywall.code === 'ai_quota_exceeded' ? 'quota' : '')
  const message = (paywall && paywall.message) || ''
  if (reason === 'quota' || (paywall && paywall.code === 'ai_quota_exceeded')) {
    const used = details.used ?? billing?.ai?.used
    const limit = details.limit ?? billing?.ai?.limit
    const plan = planTitle(details.plan || billing?.plan, billing?.plans)
    const usage = Number.isFinite(Number(used)) && Number.isFinite(Number(limit))
      ? ` Использовано ${used} из ${limit} AI-действий на тарифе «${plan}».`
      : ''
    return {
      reason: 'quota',
      title: 'Лимит AI-действий исчерпан',
      text: `${usage} Выберите тариф побольше или дождитесь обновления лимита.`.trim(),
    }
  }
  if (reason === 'channel_limit') {
    const plan = planTitle(details.plan || billing?.plan, billing?.plans)
    const usage = Number.isFinite(Number(details.used)) && Number.isFinite(Number(details.limit))
      ? ` Использовано ${details.used} из ${details.limit} каналов на тарифе «${plan}».`
      : ''
    return {
      reason: 'channel_limit',
      title: 'Лимит каналов исчерпан',
      text: message || `${usage} Перейдите на тариф «Про» или удалите лишний канал.`.trim(),
    }
  }
  if (reason === 'subscription_expired') {
    return {
      reason: 'subscription_expired',
      title: 'Подписка истекла',
      text: 'Срок тарифа закончился. Продлите подписку, чтобы AI-функции снова заработали.',
    }
  }
  if (reason === 'trial_expired') {
    return {
      reason: 'trial_expired',
      title: 'Пробный период закончился',
      text: '3 дня бесплатно закончились. Выберите тариф, чтобы продолжить создавать посты.',
    }
  }
  return {
    reason: reason || '',
    title: 'Нужна подписка',
    text: message || 'Чтобы продолжить, выберите тариф.',
  }
}

/**
 * Снят ли пейволл после обновления статуса.
 *
 * payment_required (триал/подписка истекли) — ждём статус active.
 * ai_quota_exceeded — статус уже active, поэтому смотрим, что изменилось:
 * другой тариф, больший лимит или сброшенный счётчик действий.
 */
export function paywallResolved(paywall, billing) {
  if (!paywall || !billing) return false
  const details = paywall.details || {}
  const reason = details.reason || (paywall.code === 'ai_quota_exceeded' ? 'quota' : '')
  if (reason === 'quota' || reason === 'channel_limit') {
    if (billing.status !== 'active') return false
    const planChanged = Boolean(details.plan) && billing.plan !== details.plan
    const usage = reason === 'quota' ? billing.ai : billing.channels
    const limitRaised = Number.isFinite(Number(details.limit)) && Number(usage?.limit) > Number(details.limit)
    const usedReset = Number.isFinite(Number(details.used)) && Number.isFinite(Number(usage?.used))
      && Number(usage.used) < Number(details.used)
    return planChanged || limitRaised || usedReset
  }
  return billing.status === 'active'
}

/** Список преимуществ тарифа для карточки. */
export function planFeatures(plan) {
  return [
    `${plan.channels} ${pluralRu(plan.channels, 'канал', 'канала', 'каналов')}`,
    `${plan.ai_per_month} ${pluralRu(plan.ai_per_month, 'AI-действие', 'AI-действия', 'AI-действий')} в месяц`,
    `${plan.days} ${pluralRu(plan.days, 'день', 'дня', 'дней')} доступа`,
  ]
}

function pluralRu(n, one, few, many) {
  const abs = Math.abs(Number(n) || 0) % 100
  const last = abs % 10
  if (abs > 10 && abs < 20) return many
  if (last === 1) return one
  if (last >= 2 && last <= 4) return few
  return many
}

/** Звёзды Telegram: «250 звёзд». */
export function starsLabel(stars) {
  return `${stars} ${pluralRu(stars, 'звезда', 'звезды', 'звёзд')}`
}
