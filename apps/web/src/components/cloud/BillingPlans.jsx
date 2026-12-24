import { useState } from 'react'
import { Check, Star } from 'lucide-react'
import api from '../../api/client.js'
import { apiErrorMessage, fmtMoney } from '../../lib/format.js'
import { planFeatures, starsLabel } from '../../lib/billing.js'
import { Notice, Tag } from '../ui.jsx'
import { Icon } from '../ui/Icon.jsx'

/**
 * Карточки тарифов и оплата звёздами Telegram.
 *
 * Один компонент на экран «Подписка» и на пейволл: тарифы всегда приходят
 * с сервера (GET /billing/status → plans, либо details.plans из 402),
 * клиент ничего не придумывает. После успешного checkout показываем ответ
 * сервера («Счёт на 250 звёзд отправлен в бота @…») и даём кнопку
 * «Проверить оплату» — она перезапрашивает статус.
 */
export default function BillingPlans({
  plans = [], currentPlan = null, botUsername = '', onRefresh, showCheckButton = true,
}) {
  const [busyPlan, setBusyPlan] = useState(null)
  const [notice, setNotice] = useState(null) // { kind: 'good'|'error', text, link? }
  const [checking, setChecking] = useState(false)

  const list = (Array.isArray(plans) ? plans : []).filter((plan) => plan && plan.id)

  const pay = async (plan) => {
    if (busyPlan) return
    setBusyPlan(plan.id)
    setNotice(null)
    try {
      const result = await api.billing.checkout(plan.id)
      const bot = result?.bot_username || botUsername
      const text = result?.message
        || `Счёт на ${plan.stars} звёзд отправлен в бота${bot ? ` @${bot}` : ''} — оплатите его в чате с ботом`
      setNotice({ kind: 'good', text })
    } catch (error) {
      const text = error?.message || apiErrorMessage(error)
      setNotice({
        kind: 'error',
        text,
        link: error?.code === 'telegram_not_linked' && botUsername ? `https://t.me/${botUsername}` : null,
      })
    } finally {
      setBusyPlan(null)
    }
  }

  const check = async () => {
    if (checking || !onRefresh) return
    setChecking(true)
    try {
      await onRefresh()
    } finally {
      setChecking(false)
    }
  }

  if (list.length === 0) {
    return <Notice kind="warn">Тарифы не загрузились. Обновите экран «Подписка».</Notice>
  }

  return (
    <div className="billing-plans">
      <div className="billing-plans-grid">
        {list.map((plan) => {
          const isCurrent = currentPlan === plan.id
          const busy = busyPlan === plan.id
          return (
            <article
              key={plan.id}
              className="billing-plan"
              data-current={isCurrent ? 'true' : undefined}
              aria-label={`Тариф ${plan.title}`}
            >
              <header className="billing-plan-head">
                <h3 className="billing-plan-title">{plan.title}</h3>
                {isCurrent && <Tag kind="good">ваш тариф</Tag>}
              </header>

              <div className="billing-plan-price">
                <span className="billing-plan-rub">{fmtMoney(plan.price_rub, 0)}</span>
                <span className="billing-plan-per">/мес</span>
              </div>
              <div className="billing-plan-stars">
                <Icon as={Star} size="sm" />
                <span>{starsLabel(plan.stars)} в Telegram</span>
              </div>

              <ul className="billing-plan-feats">
                {planFeatures(plan).map((feature) => (
                  <li key={feature}>
                    <Icon as={Check} size="sm" />
                    <span>{feature}</span>
                  </li>
                ))}
              </ul>

              <button
                type="button"
                className="btn btn-primary billing-plan-cta"
                onClick={() => pay(plan)}
                disabled={Boolean(busyPlan)}
              >
                {busy ? 'Отправляем счёт…' : 'Оплатить звёздами'}
              </button>
            </article>
          )
        })}
      </div>

      {notice && (
        <Notice kind={notice.kind}>
          <span>
            {notice.text}
            {notice.link && (
              <>
                {' '}
                <a href={notice.link} target="_blank" rel="noreferrer">Открыть бота</a> — нажмите Start, затем повторите оплату.
              </>
            )}
          </span>
          {notice.kind === 'good' && (
            <div className="billing-notice-actions">
              {showCheckButton && onRefresh && (
                <button type="button" className="btn btn-sm" onClick={check} disabled={checking}>
                  {checking ? 'Проверяем…' : 'Проверить оплату'}
                </button>
              )}
              <span className="faint">Оплата прошла в боте — статус обновится и сам при возврате в окно.</span>
            </div>
          )}
        </Notice>
      )}
    </div>
  )
}
