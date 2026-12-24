-- 006: подписки и платежи Telegram Stars.
--
-- Служебные таблицы биллинга (как login_codes и _migrations): они не входят
-- в 14 доменных таблиц ТЗ, но хранят состояние доступа и оплат.
--
-- Тарифы (фиксированы): trial — 3 дня с регистрации, 1 канал, 20 AI-действий
-- всего; starter («Старт») — 1 канал, 150 AI-действий в месяц; pro («Про») —
-- 3 канала, 500 AI-действий в месяц. AI-действие = строка generation_runs.
--
-- Доступ вычисляется динамически по датам (trial_ends_at / period_end), поэтому
-- status в строке — только подсказка/аудит; актуальный статус отдаёт сервис.

CREATE TABLE IF NOT EXISTS subscriptions (
  user_id          integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan             text NOT NULL DEFAULT 'trial'
                   CHECK (plan IN ('trial', 'starter', 'pro')),
  status           text NOT NULL DEFAULT 'trial'
                   CHECK (status IN ('trial', 'active', 'expired')),
  trial_started_at timestamptz NOT NULL DEFAULT now(),
  trial_ends_at    timestamptz,
  period_start     timestamptz,
  period_end       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE subscriptions IS 'Подписка пользователя: триал и платные тарифы (служебная таблица биллинга)';
COMMENT ON COLUMN subscriptions.plan IS 'trial | starter | pro';
COMMENT ON COLUMN subscriptions.status IS 'Подсказка: trial | active | expired; фактический статус считается по датам';
COMMENT ON COLUMN subscriptions.period_start IS 'Начало оплаченного периода и окна подсчёта AI-действий';
COMMENT ON COLUMN subscriptions.period_end IS 'Конец оплаченного периода; продление: greatest(now(), period_end) + 30 дней';

CREATE OR REPLACE TRIGGER subscriptions_touch_updated_at
  BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION blogos_touch_updated_at();

CREATE TABLE IF NOT EXISTS payments (
  id                           bigserial PRIMARY KEY,
  user_id                      integer REFERENCES users(id) ON DELETE SET NULL,
  plan                         text NOT NULL CHECK (plan IN ('starter', 'pro')),
  stars                        integer NOT NULL CHECK (stars > 0),
  currency                     text NOT NULL DEFAULT 'XTR',
  payload                      text NOT NULL UNIQUE,
  status                       text NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'paid', 'failed')),
  telegram_payment_charge_id   text,
  provider_payment_charge_id   text,
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE payments IS 'Счета Telegram Stars: pending → paid/failed (служебная таблица биллинга)';
COMMENT ON COLUMN payments.payload IS 'invoice_payload из Telegram; уникален, связывает счёт с оплатой';
COMMENT ON COLUMN payments.status IS 'pending | paid | failed';

CREATE OR REPLACE TRIGGER payments_touch_updated_at
  BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION blogos_touch_updated_at();

CREATE INDEX IF NOT EXISTS payments_user_created_idx ON payments (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_status_idx ON payments (status);

-- Бэкфилл: пользователи, созданные до появления биллинга, получают триал
-- с текущего момента (повторный запуск миграции ничего не меняет).
INSERT INTO subscriptions (user_id, plan, status, trial_ends_at)
SELECT id, 'trial', 'trial', now() + interval '3 days' FROM users
ON CONFLICT (user_id) DO NOTHING;
