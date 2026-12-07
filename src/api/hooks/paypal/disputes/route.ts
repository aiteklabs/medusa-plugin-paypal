import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { INotificationModuleService, IOrderModuleService, IEventBusModuleService } from "@medusajs/framework/types"
import { verifyWebhookSignature } from "../../../../lib/client"
import { PAYPAL_ORDER_FLAGGED, orderOfCapture, orderOfSession, type OrderRow } from "../../../../lib/order-session"
import { paypalOptions } from "../../../../lib/options"

type Dispute = {
  dispute_id?: string
  reason?: string
  status?: string
  dispute_life_cycle_stage?: string
  dispute_amount?: { currency_code?: string; value?: string }
  seller_response_due_date?: string
  disputed_transactions?: { seller_transaction_id?: string; custom?: string; invoice_number?: string; buyer?: { name?: string } }[]
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string)

/**
 * PayPal's second webhook (CUSTOMER.DISPUTE.CREATED, UPDATED, RESOLVED). The
 * dispute lands on the order's metadata and in the shop's inbox with what the
 * owner needs to answer in time: order number, reason, amount, deadline. When
 * a step fails the answer is 503 and PayPal delivers the event again; what
 * already worked is not done twice (the hold is asked for once per dispute,
 * the email carries a key per event and inbox).
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  const options = paypalOptions(req.scope)
  if (!options?.dispute_webhook_id) {
    logger.warn("paypal: dispute webhook received but dispute_webhook_id is not configured")
    return res.status(200).json({ received: false })
  }
  const event = (req.body ?? {}) as { id?: string; event_type?: string; resource?: Dispute }
  let verified = false
  try {
    verified = await verifyWebhookSignature(options, options.dispute_webhook_id, req.headers as Record<string, unknown>, event)
  } catch (e) {
    logger.warn(`paypal: dispute webhook verification unavailable: ${(e as Error).message}`)
    return res.status(503).json({ message: "verification unavailable" })
  }
  if (!verified) {
    logger.error("paypal: dispute webhook signature verification failed")
    return res.status(400).json({ message: "invalid signature" })
  }
  const type = event.event_type ?? ""
  if (!type.startsWith("CUSTOMER.DISPUTE.")) return res.status(200).json({ received: true, ignored: type })

  const dispute = event.resource ?? {}
  const tx = dispute.disputed_transactions?.[0]
  let order: OrderRow | null = null
  let failed = false
  try {
    if (tx?.custom) order = await orderOfSession(req.scope, tx.custom)
    // Card chargebacks often come without the custom field, the capture id is always there.
    if (!order && tx?.seller_transaction_id) order = await orderOfCapture(req.scope, tx.seller_transaction_id)
  } catch (e) {
    failed = true
    logger.warn(`paypal: dispute ${dispute.dispute_id}: order lookup failed: ${(e as Error).message}`)
  }
  const summary = {
    id: dispute.dispute_id ?? "",
    reason: dispute.reason ?? "",
    status: dispute.status ?? "",
    stage: dispute.dispute_life_cycle_stage ?? "",
    amount: dispute.dispute_amount?.value ?? "",
    currency: dispute.dispute_amount?.currency_code ?? "",
    due: dispute.seller_response_due_date ?? "",
    capture_id: tx?.seller_transaction_id ?? "",
    event: type,
    at: new Date().toISOString(),
  }
  logger.warn(`paypal: ${type} ${summary.id} (${summary.reason}, ${summary.amount} ${summary.currency}) on order ${order ? `#${order.display_id}` : "unknown"}`)

  // A CREATED event replayed or late, after the same dispute was resolved: the resolved summary stays and the order is not flagged again.
  const stored = order?.metadata?.paypal_dispute as { id?: unknown; status?: unknown; event?: unknown } | null | undefined
  const replayed =
    type === "CUSTOMER.DISPUTE.CREATED" && !!summary.id && stored?.id === summary.id && (stored.event === "CUSTOMER.DISPUTE.RESOLVED" || stored.status === "RESOLVED")

  if (order && !replayed) {
    // The hold first, the metadata after: a CREATED event stored on the order means its hold
    // was asked for, so the same event delivered again does not hold a card the owner released.
    const held = !!summary.id && stored?.id === summary.id && stored.event === "CUSTOMER.DISPUTE.CREATED"
    try {
      if (type === "CUSTOMER.DISPUTE.CREATED" && !held) {
        const bus: IEventBusModuleService = req.scope.resolve(Modules.EVENT_BUS)
        await bus.emit({ name: PAYPAL_ORDER_FLAGGED, data: { order_id: order.id, reason: `PayPal dispute ${summary.id} (${summary.reason || type}): do not ship before the owner has answered it` } })
      }
      const orders: IOrderModuleService = req.scope.resolve(Modules.ORDER)
      await orders.updateOrders([{ id: order.id, metadata: { ...(order.metadata ?? {}), paypal_dispute: summary } }])
    } catch (e) {
      failed = true
      logger.error(`paypal: dispute ${summary.id}: order #${order.display_id} not held or not updated: ${(e as Error).message}`)
    }
  }

  const to = (options.dispute_notify_to ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  if (to.length) {
    const orderLabel = order ? `#${order.display_id}` : `unknown order (PayPal transaction ${summary.capture_id || "?"})`
    const rows: [string, string][] = [
      ["Order", orderLabel],
      ["Dispute", summary.id],
      ["Reason", summary.reason],
      ["Status", `${summary.status} ${summary.stage}`.trim()],
      ["Amount", `${summary.amount} ${summary.currency}`.trim()],
      ["Respond by", summary.due],
      ["Buyer", tx?.buyer?.name ?? ""],
      ["Terms accepted", String(order?.metadata?.terms_accepted_at ?? "")],
      ["Terms shown", String(order?.metadata?.terms_url ?? "")],
      ["Customer note", String(order?.metadata?.customer_note ?? "")],
      ["Seller protection", String(order?.metadata?.paypal_seller_protection ?? "")],
      ["Tracking not on PayPal, add it by hand", String(order?.metadata?.paypal_tracking_missing ?? "")],
    ]
    const html = `<p>PayPal ${esc(type.replace("CUSTOMER.DISPUTE.", "dispute ").toLowerCase())} on ${esc(orderLabel)}.</p><table>${rows
      .filter(([, v]) => v)
      .map(([k, v]) => `<tr><td><strong>${esc(k)}</strong></td><td>${esc(v)}</td></tr>`)
      .join("")}</table><p>Answer in the <a href="https://www.paypal.com/resolutioncenter">PayPal Resolution Center</a> before the deadline: the tracking and the delivery proof are already on the PayPal order when the shipment was created with a tracking number.</p>`
    try {
      const notifications: INotificationModuleService = req.scope.resolve(Modules.NOTIFICATION)
      await notifications.createNotifications(
        to.map((address) => ({
          to: address,
          channel: "email",
          template: "paypal-dispute",
          content: { subject: `PayPal dispute on ${orderLabel}: ${summary.reason || type}`, html },
          data: { dispute_id: summary.id, order_id: order?.id ?? null },
          // An inbox that got this event's alert does not get it again when PayPal delivers the event a second time.
          idempotency_key: `paypal-dispute:${event.id ?? `${summary.id}:${type}:${summary.status}`}:${address}`,
        }))
      )
    } catch (e) {
      failed = true
      logger.error(`paypal: dispute ${summary.id}: alert email failed: ${(e as Error).message}`)
    }
  }
  if (failed) return res.status(503).json({ message: "not fully handled, deliver again" })
  return res.status(200).json({ received: true })
}
