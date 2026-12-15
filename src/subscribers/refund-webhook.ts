import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { recordRefundOnCancelledOrder } from "../lib/cancelled-order-refund"
import { createPaypalClient, verifyWebhookSignature } from "../lib/client"
import { EXTERNAL_REFUND_KEY, captureOfRefund } from "../lib/external-refund"
import { PAYPAL_PROVIDER_ID, paypalOptions } from "../lib/options"

type WebhookEvent = { provider?: string; payload?: { data?: unknown; rawData?: unknown; headers?: Record<string, unknown> } }

type RefundEvent = {
  event_type?: string
  resource?: {
    id?: string
    status?: string
    amount?: { value?: string; currency_code?: string }
    custom_id?: string
    links?: { href?: string; rel?: string }[]
  }
}

type PaymentRow = {
  id: string
  provider_id: string
  currency_code: string
  data?: { capture_id?: unknown; refund_ids?: unknown } | null
  amount: number
  refunds?: ({ id: string; amount: number; status?: string; idempotency_key?: string | null; created_at?: string | Date | null; updated_at?: string | Date | null } | null)[] | null
  payment_collection?: { order?: { id: string; status: string } | null } | null
}

/** As long as Medusa itself treats a pending refund as live (PENDING_REFUND_RECOVERY_MS in its payment module). */
const PENDING_REFUND_LIVE_MS = 15 * 60 * 1000

/** The webhook body as PayPal sent it: a Buffer in process, { type: "Buffer", data } once a Redis event bus has serialized it. */
const eventOf = (payload: WebhookEvent["payload"]): RefundEvent => {
  const raw = payload?.rawData as { type?: string; data?: number[] } | Buffer | string | undefined
  const text =
    typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : raw?.type === "Buffer" && Array.isArray(raw.data) ? Buffer.from(raw.data).toString("utf8") : undefined
  if (text) {
    try {
      return JSON.parse(text) as RefundEvent
    } catch {
      /* keep the parsed body */
    }
  }
  return (payload?.data ?? {}) as RefundEvent
}

/**
 * A refund made in the PayPal dashboard (PAYMENT.CAPTURE.REFUNDED) lands on
 * the Medusa payment: Medusa's own refund workflow records it, so the order
 * totals, the refund list and the customer's refund email are the same as for
 * a refund made from the order page. The workflow runs with a key that makes
 * the provider read the PayPal refund back instead of sending one. A refund
 * Medusa made itself comes back through the same event and is left alone: its
 * id is already on the payment.
 */
export default async function paypalRefundWebhookHandler({ event: { data }, container }: SubscriberArgs<WebhookEvent>) {
  const provider = data.provider ?? ""
  if ((provider.startsWith("pp_") ? provider : `pp_${provider}`) !== PAYPAL_PROVIDER_ID) return
  const event = eventOf(data.payload)
  if (event.event_type !== "PAYMENT.CAPTURE.REFUNDED") return

  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const options = paypalOptions(container)
  if (!options?.webhook_id) return
  // Throws when PayPal cannot be reached: the event bus delivers the event again.
  if (!(await verifyWebhookSignature(options, options.webhook_id, data.payload?.headers ?? {}, event))) return

  const refund = event.resource ?? {}
  const captureId = captureOfRefund(refund.links)
  const amount = Number(refund.amount?.value)
  if (!refund.id || !captureId || !(amount > 0)) {
    logger.warn(`paypal: refund event without a refund id, a capture or an amount, ignored`)
    return
  }
  if (refund.status && refund.status !== "COMPLETED") return

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const paymentOfSession = async (sessionId: string | undefined): Promise<PaymentRow | undefined> => {
    if (!sessionId) return undefined
    const { data: rows } = await query.graph({
      entity: "payment",
      fields: ["id", "provider_id", "currency_code", "amount", "data", "refunds.id", "refunds.amount", "refunds.status", "refunds.idempotency_key", "refunds.created_at", "refunds.updated_at", "payment_collection.order.id", "payment_collection.order.status"],
      filters: { payment_session_id: sessionId },
    })
    return (rows as PaymentRow[]).find((p) => p.provider_id === PAYPAL_PROVIDER_ID && p.data?.capture_id === captureId)
  }
  // The refund carries the capture's custom id (the Medusa payment session) when PayPal copies it; the capture always has it.
  let payment = await paymentOfSession(refund.custom_id)
  if (!payment) {
    const { result: capture } = await createPaypalClient(options).payments.getCapturedPayment({ captureId })
    payment = await paymentOfSession(capture?.customId)
  }
  if (!payment) {
    logger.warn(`paypal: refund ${refund.id} on capture ${captureId}: no Medusa payment found, not recorded`)
    return
  }

  const key = `${EXTERNAL_REFUND_KEY}${refund.id}`
  const known = Array.isArray(payment.data?.refund_ids) ? payment.data.refund_ids : []
  // The id reaches the payment before the order gets its refund line. An earlier try that
  // stopped in between left a recorded refund with no line on the order: that one is run
  // again, Medusa finds the refund by its key and writes only what is missing.
  const recorded = (payment.refunds ?? []).find((r) => r?.idempotency_key === key && r.status === "succeeded")
  let unfinished = false
  if (known.includes(refund.id)) {
    if (!recorded) return
    const { data: lines } = await query.graph({ entity: "order_transaction", fields: ["id"], filters: { reference: "refund", reference_id: recorded.id } })
    if (lines.length) return
    unfinished = true
  }
  if ((refund.amount?.currency_code ?? "").toLowerCase() !== payment.currency_code.toLowerCase()) {
    logger.warn(`paypal: refund ${refund.id} is in ${refund.amount?.currency_code}, payment ${payment.id} in ${payment.currency_code}, not recorded`)
    return
  }
  // A refund Medusa is sending right now: its PayPal id reaches the payment a moment after PayPal's event.
  // An older pending row was left by a crash: it must not hide a refund made in PayPal for ever.
  const now = Date.now()
  if ((payment.refunds ?? []).some((r) => r?.status === "pending" && Number(r.amount) === amount && !(now - new Date(r.updated_at ?? r.created_at ?? "").getTime() > PENDING_REFUND_LIVE_MS))) {
    logger.warn(`paypal: refund ${refund.id} on payment ${payment.id}: a Medusa refund of the same amount is in progress, not recorded`)
    return
  }

  const note = `Refunded in PayPal (refund ${refund.id}), recorded from the PayPal webhook`
  const order = payment.payment_collection?.order
  if (order?.status === "canceled") {
    // Medusa's refund workflow refuses a cancelled order: see lib/cancelled-order-refund.ts.
    await recordRefundOnCancelledOrder(container, { order_id: order.id, payment_id: payment.id, amount, currency_code: payment.currency_code, idempotency_key: key, note })
  } else {
    await refundPaymentWorkflow(container).run({
      input: {
        payment_id: payment.id,
        // Medusa checks an amount against what is left to refund, and on a second run the refund
        // is already counted: a full refund is run again without its amount, which means the same.
        amount: unfinished && amount === Number(payment.amount) ? undefined : amount,
        idempotency_key: key,
        note,
      },
    })
  }
  logger.info(`paypal: refund ${refund.id} of ${refund.amount?.value} ${refund.amount?.currency_code} made in PayPal recorded on payment ${payment.id}`)
}

export const config: SubscriberConfig = {
  event: PaymentWebhookEvents.WebhookReceived,
  context: { subscriberId: "paypal-refund-webhook" },
}
