# Перенос API на Vercel (бесплатно, без сна)

## Зачем

Render free засыпает после ~15 минут без запросов: первый посетитель ждёт 30–60 секунд.
Планировщик GitHub, который должен был греть сервер, на практике не запускается
(проверено: 0 запусков по расписанию за 4,5 часа, ручной запуск проходит).
Vercel держит API как serverless-функции: холодный старт — доли секунды, сна нет.

Клиент остаётся на GitHub Pages. Меняется только адрес API в переменной
`VITE_API_URL`; Render можно оставить как запасной стенд.

## 1. Создать проект в Vercel

1. https://vercel.com/new → **Import Git Repository** → выберите `PTI4KAEXE/Blog_OS`.
2. Framework Preset: **Other** (конфиг берётся из `vercel.json`).
3. Root Directory: **./** (корень репозитория, не apps/api).
4. Build Command / Install Command / Output — не трогать: они в `vercel.json`.
5. Deploy.

## 2. Переменные окружения (Settings → Environment Variables)

Обязательные:

| Переменная | Значение |
|---|---|
| `DATABASE_URL` | та же строка Neon, что у Render (`postgresql://…?sslmode=require`) |
| `JWT_SECRET` | тот же секрет, что у Render (≥32 символов) |
| `DEV_AUTH` | `0` |
| `NODE_ENV` | `production` |
| `CORS_ORIGIN` | `https://pti4kaexe.github.io` |
| `LLM_PROVIDER` | `openai` |
| `OPENAI_API_KEY` | ключ OpenRouter |
| `OPENAI_BASE_URL` | `https://openrouter.ai/api/v1` |
| `OPENAI_MODEL` | `dots-studio/dots-3-note-preview:free` |
| `LLM_TIMEOUT_MS` | `45000` (предел функции Hobby — 60 с) |
| `LLM_MAX_TOKENS_FLOOR` | `8192` |
| `EMBEDDINGS_PROVIDER` | `mock` |
| `EMBEDDING_MODEL` | `text-embedding-3-small` |
| `EMBEDDING_DIM` | `1536` |
| `TELEGRAM_BOT_TOKEN` | токен @blogos_login_bot |
| `TELEGRAM_BOT_USERNAME` | `blogos_login_bot` |
| `TELEGRAM_WEBHOOK_SECRET` | тот же секрет, что у Render |
| `PUBLIC_API_URL` | адрес Vercel после первого деплоя, например `https://blogos-api.vercel.app` |
| `PUBLIC_WEB_URL` | `https://pti4kaexe.github.io/Blog_OS/` |
| `MIGRATE_TOKEN` | `06fec7d5413442999fef762b399f570d6c33db80` — временный секрет для миграций и webhook |
| `RUN_MIGRATIONS_ON_START` | `0` (миграции запускаем отдельным запросом) |
| `DEFAULT_MONTHLY_COST_LIMIT` | `100` |
| `AI_CALLS_PER_MINUTE` | `10` |
| `LOG_LEVEL` | `info` |

После добавления переменных нажмите **Redeploy** (Deployments → ⋯ → Redeploy),
чтобы они попали в сборку.

## 3. Один раз применить миграции и перевесить webhook

Нужен URL проекта (например `https://blogos-api.vercel.app`). Выполнить один раз:

```bash
API=https://blogos-api.vercel.app
TOKEN=06fec7d5413442999fef762b399f570d6c33db80

curl -s -X POST "$API/internal/migrate" -H "x-internal-token: $TOKEN"
# ожидание: {"applied":["004_login_codes_used.sql","005_cost_limit_backfill.sql"],...}
# если "applied":[] — миграции уже применены, это нормально

curl -s -X POST "$API/internal/register-webhook" -H "x-internal-token: $TOKEN"
# ожидание: {"ok":true}
```

Проверить, что webhook указывает на Vercel:

```bash
curl -s "https://api.telegram.org/bot<ТОКЕН_БОТА>/getWebhookInfo" | grep -o '"url":"[^"]*"'
```

## 4. Переключить клиент на новый API

1. GitHub → Settings → Secrets and variables → Actions → Variables → `VITE_API_URL`
   = адрес Vercel.
2. Пересобрать клиент: push в `main` или Actions → Deploy web client → Run workflow.
3. Открыть сайт с Ctrl+F5 и проверить: вход через бота, «Разобрать стиль».

Откат за минуту: вернуть `VITE_API_URL` на адрес Render и пересобрать клиент.

## 5. Что учесть на Vercel

- **Лимит функции 60 секунд** (Hobby). Поэтому `LLM_TIMEOUT_MS=45000`: при
  долгом ответе модели сработает откат на правила, а не таймаут платформы.
- **Лимиты в памяти живут на инстанс**: это не отключает их, но при нескольких
  параллельных инстансах счётчик у каждого свой. Для бесплатного проекта приемлемо.
- **Neon** работает как раньше; пул соединений на serverless лучше держать
  маленьким — `pg` создаёт одно соединение на инстанс, этого достаточно.
- **Миграции** применяются один раз через `/internal/migrate`; после этого
  `RUN_MIGRATIONS_ON_START` можно оставить `0`.
- **MIGRATE_TOKEN** после настройки можно удалить из переменных: эндпоинты без
  него отвечают 404.

## 6. Проверка, что сна больше нет

```bash
# Первый запрос после долгой паузы должен отвечать быстро (доли секунды—секунды)
curl -s -o /dev/null -w '%{time_total}\n' "https://blogos-api.vercel.app/health?light=1"
```

Сравнение: Render после простоя отвечал 30–60 секунд, Vercel — обычно < 2 секунд
даже «холодным».


## Фактическое состояние (11 ноября 2026)

| Параметр | Значение |
|---|---|
| Проект Vercel | `blog-os` (team Elizabeth Ozerova, Hobby) |
| Прод-адрес API | https://blog-os-gules.vercel.app |
| Клиент | https://pti4kaexe.github.io/Blog_OS/ (переменная `VITE_API_URL` = прод-адрес API) |
| Webhook бота | https://blog-os-gules.vercel.app/telegram/webhook (`getWebhookInfo`: ошибок нет) |
| Миграции | применены все 5 файлов; `/internal/migrate` → `{"applied":[],"skipped":5,"tables":15}` |
| Скорость | 0,68 с первый запрос, 0,21–0,22 с повторные |
| Проверки безопасности | `scripts/security-check.mjs`: 13/13 |
| Запасной стенд | Render `blogos-api` — **выведен из работы 24.12.2026** (перехватывал вебхук бота; остался только Vercel) |

Что сделано при переезде:

1. `api/index.js` — serverless-вход Fastify (`app.server.emit('request', req, res)`).
2. `vercel.json` — сборка API, `installCommand: npm install --include=dev` (иначе
   `tsc` не ставится), `outputDirectory: public` (Vercel требует статический выход),
   `includeFiles: "db/sql/**"` (SQL нужен миграциям).
3. `public/index.html` — служебная заглушка для статического выхода.
4. Внутренние операции `/internal/migrate` и `/internal/register-webhook` под
   секретом `MIGRATE_TOKEN`; адрес для вебхука можно передать параметром
   `?url=…` (переменная с префиксом `PUBLIC_` в Vercel не может быть секретной).
5. `POST /internal/migrate` и `/internal/register-webhook` после настройки можно
   отключить, удалив `MIGRATE_TOKEN` из переменных.


## Версии промта генерации и стенд качества

| Переменная | По умолчанию | Что делает |
|---|---|---|
| `NARRATIVE_PROMPT` | `v2` | Версия промта: `v2` — структура по арке, анти-клише, примеры голоса; `v1` — прежний (откат одной переменной) |
| `LLM_TEMPERATURE` | `0.6` | Температура сэмплирования (0–2): ниже — стабильнее, выше — живее |
| `LLM_TOP_P` | `0.9` | Nucleus sampling; провайдер может игнорировать |

Проверка качества на одних и тех же заметках — внутренний маршрут
`POST /internal/eval` (заголовок `x-internal-token` = `MIGRATE_TOKEN`,
в публичный `/api/v1` не входит):

```bash
MIGRATE_TOKEN=… node scripts/eval-quality.mjs "заметка 1\nзаметка 2" --variants v1,v2
MIGRATE_TOKEN=… node scripts/eval-quality.mjs --file notes.txt --runs 2
```

Стенд печатает вариант, число знаков, оценку правил, найденные клише, запрещённые
фразы и первые 300 знаков текста. Ограничения: не больше двух вызовов модели за
запрос, таймаут 45 секунд на вызов. Если модель не вернула JSON, в ответе будет
`ai_skipped_reason` — значит сработал откат на правила.


## Самовосстановление вебхука (24.12.2026)

`POST /auth/telegram/start` перед выдачей кода проверяет `getWebhookInfo` и, если
Telegram смотрит не на `PUBLIC_API_URL` (или на хост запроса), перерегистрирует
вебхук через `registerWebhook`. Так устаревший стенд больше не может сломать вход.
