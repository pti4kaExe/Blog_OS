import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { paywallCopy, paywallResolved } from '../../lib/billing.js'
import { InlineError, Modal, Notice } from '../ui.jsx'
import BillingPlans from './BillingPlans.jsx'

/**
 * Пейволл при 402 от AI-эндпоинтов.
 *
 * Появляется из CloudApp по событию PAYWALL_EVENT (client.js), поэтому
 * срабатывает из любого шага конвейера, радара и настроек — независимо от
 * того, как экран показал бы ошибку сам. Тарифы берём из billing.status,
 * а если он ещё не загружен — из details.plans ответа 402.
 */
export default function PaywallModal({
  open, paywall, billing, onClose, onRefresh,
}) {
  const [checking, setChecking] = useState(false)
  const [checkNote, setCheckNote] = useState(null)

  const copy = paywallCopy(paywall, billing)
  const plans = (Array.isArray(billing?.plans) && billing.plans.length > 0)
    ? billing.plans
    : (Array.isArray(paywall?.details?.plans) ? paywall.details.plans : [])
  const botUsername = billing?.bot_username || paywall?.details?.bot_username || ''

  const checkPayment = async () => {
    if (checking || !onRefresh) return
    setChecking(true)
    setCheckNote(null)
    try {
      const fresh = await onRefresh()
      if (fresh && paywallResolved(paywall, fresh)) {
        onClose?.()
        return
      }
      setCheckNote('Оплата пока не поступила. Если только что оплатили — подождите минуту и нажмите ещё раз.')
    } catch (error) {
      setCheckNote(error?.message || 'Не удалось проверить оплату. Попробуйте ещё раз.')
    } finally {
      setChecking(false)
    }
  }

  return (
    <Modal
      open={open}
      title={copy.title}
      onClose={onClose}
      wide
      footer={(
        <div className="btn-row">
          <button type="button" className="btn btn-sm" onClick={checkPayment} disabled={checking}>
            {checking ? 'Проверяем…' : 'Проверить оплату'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Позже
          </button>
        </div>
      )}
    >
      <div className="paywall-body">
        <Notice kind="warn">
          <div>{copy.text}</div>
          <div className="paywall-hint faint">
            3 дня бесплатно, потом 490 ₽/мес; звёзды покупаются в Telegram (Профиль → Звёзды)
            {botUsername ? `, счёт приходит в бота @${botUsername}` : ''}.
          </div>
        </Notice>

        <BillingPlans
          plans={plans}
          currentPlan={billing?.plan || null}
          botUsername={botUsername}
          onRefresh={onRefresh}
          showCheckButton={false}
        />

        {checkNote && <InlineError error={{ message: checkNote, code: 'validation_error' }} />}

        <p className="paywall-foot faint mb-0">
          <ShieldCheck size={14} aria-hidden="true" /> Оплата проходит в Telegram-боте; после неё
          доступ вернётся автоматически при возврате в это окно.
        </p>
      </div>
    </Modal>
  )
}
