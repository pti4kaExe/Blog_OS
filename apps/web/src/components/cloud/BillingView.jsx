import { useState } from 'react'
import { RefreshCw, Sparkles } from 'lucide-react'
import { apiErrorMessage, fmtDate } from '../../lib/format.js'
import { billingHeadline, billingTone } from '../../lib/billing.js'
import { Bar, ErrorState, Loading, Notice, Tag } from '../ui.jsx'
import { Icon } from '../ui/Icon.jsx'
import BillingPlans from './BillingPlans.jsx'

const TONE_TAG = { good: 'good', bad: 'bad', warn: 'warn', muted: 'muted' }

function usageBarTone(used, limit) {
  if (!limit || limit <= 0) return 'ok'
  if (used >= limit) return 'bad'
  if (used / limit >= 0.8) return 'warn'
  return 'ok'
}

/**
 * Экран «Подписка»: статус тарифа/триала, расход лимитов и оплата звёздами.
 *
 * Данные — только с сервера (GET /billing/status). Статус обновляется при
 * возврате фокуса на окно (слушает CloudApp) и по кнопке «Проверить оплату».
 */
export default function BillingView({
  billing, billingState, billingError, onRefresh,
}) {
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(null)

  const checkPayment = async () => {
    if (checking || !onRefresh) return
    setChecking(true)
    setChecked(null)
    try {
      const before = billing
      const fresh = await onRefresh()
      if (!fresh) {
        setChecked('Не удалось проверить оплату. Попробуйте ещё раз.')
        return
      }
      const changed = !before || fresh.status !== before.status || fresh.plan !== before.plan
        || fresh.period_end !== before.period_end
        || fresh?.ai?.limit !== before?.ai?.limit || fresh?.ai?.used !== before?.ai?.used
      if (!changed) {
        setChecked('Оплата пока не поступила. Если только что оплатили — подождите минуту и проверьте снова.')
      } else if (fresh.status === 'active') {
        setChecked('Оплата получена — тариф активен.')
      } else {
        setChecked('Статус обновлён')
      }
    } catch (error) {
      setChecked(apiErrorMessage(error))
    } finally {
      setChecking(false)
    }
  }

  if (!billing && (billingState === 'loading' || billingState === 'idle')) {
    return (
      <section className="card">
        <Loading label="Загружаем подписку…" />
      </section>
    )
  }

  if (!billing && billingState === 'error') {
    return (
      <section className="card">
        <ErrorState error={billingError} title="Не удалось загрузить подписку" onRetry={onRefresh} />
      </section>
    )
  }

  if (!billing) {
    return (
      <section className="card">
        <ErrorState error={billingError} title="Не удалось загрузить подписку" onRetry={onRefresh} />
      </section>
    )
  }

  const headline = billingHeadline(billing)
  const tone = billingTone(billing)
  const plans = Array.isArray(billing.plans) ? billing.plans : []
  const aiUsed = Number(billing.ai?.used) || 0
  const aiLimit = Number(billing.ai?.limit) || 0
  const aiPercent = aiLimit > 0 ? Math.min(100, (aiUsed / aiLimit) * 100) : 0
  const chUsed = Number(billing.channels?.used) || 0
  const chLimit = Number(billing.channels?.limit) || 0
  const chPercent = chLimit > 0 ? Math.min(100, (chUsed / chLimit) * 100) : 0
  const botUsername = billing.bot_username || ''

  return (
    <div className="billing-view">
      <section className="card billing-status">
        <div className="billing-status-head">
          <span className="billing-status-icon" aria-hidden="true">
            <Icon as={Sparkles} size="sm" />
          </span>
          <div className="billing-status-title">
            <div className="billing-status-kicker">
              <span>Подписка</span>
              <Tag kind={TONE_TAG[tone] || 'muted'}>
                {billing.status === 'active' ? 'активна' : billing.status === 'expired' ? 'истекла' : 'пробный период'}
              </Tag>
            </div>
            <h2 className="billing-headline">{headline.title}</h2>
            <p className="billing-sub">{headline.detail}</p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost billing-check"
            onClick={checkPayment}
            disabled={checking}
          >
            <Icon as={RefreshCw} size="sm" />
            <span>{checking ? 'Проверяем…' : 'Проверить оплату'}</span>
          </button>
        </div>

        {checked && <div className="billing-checked faint" role="status">{checked}</div>}

        {billing.plan === 'trial' && billing.status === 'trial' && billing.trial_ends_at && (
          <p className="billing-dates faint mb-0">
            Пробный период до {fmtDate(billing.trial_ends_at)}
            {botUsername && (
              <>
                {' · '}счёт приходит в бота{' '}
                <a href={`https://t.me/${botUsername}`} target="_blank" rel="noreferrer">@{botUsername}</a>
              </>
            )}
          </p>
        )}

        <div className="billing-usage">
          <div className="billing-usage-item">
            <div className="billing-usage-top">
              <span className="billing-usage-label">AI-действия</span>
              <span className="billing-usage-value">использовано {aiUsed} из {aiLimit}</span>
            </div>
            <Bar value={aiPercent} tone={usageBarTone(aiUsed, aiLimit)} />
            <div className="faint billing-usage-hint">
              Генерация, проверка, разбор стиля и ответы в CommentRadar расходуют действия.
            </div>
          </div>

          <div className="billing-usage-item">
            <div className="billing-usage-top">
              <span className="billing-usage-label">Каналы</span>
              <span className="billing-usage-value">использовано {chUsed} из {chLimit}</span>
            </div>
            <Bar value={chPercent} tone={usageBarTone(chUsed, chLimit)} />
            <div className="faint billing-usage-hint">
              Канал — площадка со своим стилем, черновиками и лимитом AI.
            </div>
          </div>
        </div>

        {billingError && (
          <Notice kind="warn">
            Не удалось обновить статус: {apiErrorMessage(billingError)}. Показаны последние известные данные.
          </Notice>
        )}
      </section>

      <section className="card billing-plans-card">
        <div className="billing-plans-head">
          <div>
            <h2 className="billing-section-title">Тарифы</h2>
            <p className="billing-section-sub faint">
              Оплата — звёздами Telegram. Счёт приходит в чат с ботом
              {botUsername ? ` @${botUsername}` : ''}, там же его нужно оплатить.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={checkPayment}
            disabled={checking}
          >
            <Icon as={RefreshCw} size="sm" />
            <span>{checking ? 'Проверяем…' : 'Проверить оплату'}</span>
          </button>
        </div>

        <BillingPlans
          plans={plans}
          currentPlan={billing.plan}
          botUsername={botUsername}
          onRefresh={onRefresh}
        />

        <Notice>
          <strong>3 дня бесплатно</strong>, потом 490 ₽/мес. Звёзды покупаются в Telegram
          (Профиль → Звёзды){botUsername ? `, счёт на оплату приходит в бота @${botUsername}` : ''}.
          После оплаты статус обновится сам при возврате в окно — или нажмите «Проверить оплату».
        </Notice>
      </section>
    </div>
  )
}
