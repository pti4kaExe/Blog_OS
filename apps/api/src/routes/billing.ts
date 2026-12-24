/** Группа 12. Биллинг — 2 метода: статус тарифа и счёт Telegram Stars. */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireUser } from '../auth.ts'
import { parseBody } from '../lib/query.ts'
import { checkout, getBillingStatus } from '../services/billing.ts'

const checkoutSchema = z.object({
  plan: z.enum(['starter', 'pro']),
})

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  // GET /billing/status — тариф, лимиты, использование AI и каналов, цены.
  app.get('/billing/status', { preHandler: requireUser }, async (request, reply) => {
    const status = await getBillingStatus(request.user!.id)
    return reply.status(200).send(status)
  })

  // POST /billing/checkout — выставить счёт Stars за тариф «Старт» или «Про».
  app.post('/billing/checkout', { preHandler: requireUser }, async (request, reply) => {
    const body = parseBody(checkoutSchema, request.body)
    const result = await checkout(request.user!.id, body.plan)
    return reply.status(200).send(result)
  })
}
