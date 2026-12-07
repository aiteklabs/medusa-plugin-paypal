import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { PAYPAL_PROVIDER_ID } from "./options"

/** Emitted with `{ order_id, reason }` when PayPal gives a reason to look at an order before fulfilling it (dispute, address mismatch). */
export const PAYPAL_ORDER_FLAGGED = "paypal.order.flagged"

export type PaypalSession = {
  session_id: string
  /** PayPal order id. */
  order_id: string
  capture_id?: string
  seller_protection?: string
  seller_protection_categories?: string[]
  paypal_shipping?: { line1?: string; line2?: string; postal_code?: string; country_code?: string }
}

export type OrderRow = {
  id: string
  display_id?: number | null
  metadata?: Record<string, unknown> | null
  shipping_address?: { address_1?: string | null; address_2?: string | null; postal_code?: string | null; country_code?: string | null } | null
}

type SessionRow = { id: string; provider_id: string; data?: Record<string, unknown> | null }

const toSession = (s: SessionRow): PaypalSession | null => {
  const d = s.data ?? {}
  if (typeof d.order_id !== "string") return null
  return {
    session_id: s.id,
    order_id: d.order_id,
    capture_id: typeof d.capture_id === "string" ? d.capture_id : undefined,
    seller_protection: typeof d.seller_protection === "string" ? d.seller_protection : undefined,
    seller_protection_categories: Array.isArray(d.seller_protection_categories) ? d.seller_protection_categories.map(String) : undefined,
    paypal_shipping: d.paypal_shipping && typeof d.paypal_shipping === "object" ? (d.paypal_shipping as PaypalSession["paypal_shipping"]) : undefined,
  }
}

const toOrder = (o: OrderRow): OrderRow => ({ id: o.id, display_id: o.display_id, metadata: o.metadata, shipping_address: o.shipping_address })

/** The order and its PayPal payment session, null session when the order was not paid with PayPal. */
export const paypalSessionOfOrder = async (container: MedusaContainer, orderId: string): Promise<{ order: OrderRow | null; session: PaypalSession | null }> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const {
    data: [order],
  } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "display_id",
      "metadata",
      "shipping_address.address_1",
      "shipping_address.address_2",
      "shipping_address.postal_code",
      "shipping_address.country_code",
      "payment_collections.payment_sessions.id",
      "payment_collections.payment_sessions.provider_id",
      "payment_collections.payment_sessions.data",
    ],
    filters: { id: orderId },
  })
  if (!order) return { order: null, session: null }
  const sessions = ((order as { payment_collections?: ({ payment_sessions?: (SessionRow | null)[] | null } | null)[] | null }).payment_collections ?? [])
    .flatMap((c) => c?.payment_sessions ?? [])
    .filter((s): s is SessionRow => !!s && s.provider_id === PAYPAL_PROVIDER_ID)
  const session = sessions.map(toSession).find((s) => s) ?? null
  return { order: toOrder(order as OrderRow), session }
}

/** The order paid through a given PayPal payment session (the dispute's `custom` field). */
export const orderOfSession = async (container: MedusaContainer, sessionId: string): Promise<OrderRow | null> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const {
    data: [session],
  } = await query.graph({ entity: "payment_session", fields: ["id", "payment_collection_id"], filters: { id: sessionId } })
  if (!session?.payment_collection_id) return null
  const {
    data: [collection],
  } = await query.graph({ entity: "payment_collection", fields: ["id", "order.id", "order.display_id", "order.metadata"], filters: { id: session.payment_collection_id } })
  const order = (collection as { order?: OrderRow | null } | undefined)?.order
  return order ? toOrder(order) : null
}

/**
 * The order paid by a given PayPal capture (a dispute's seller_transaction_id),
 * found among the PayPal sessions, newest first. Every click on the PayPal
 * button leaves a session and a card chargeback can arrive six months later,
 * so the search goes on page by page until the capture is found.
 */
export const orderOfCapture = async (container: MedusaContainer, captureId: string): Promise<OrderRow | null> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const take = 1000
  for (let skip = 0; skip < 50 * take; skip += take) {
    const { data: sessions } = await query.graph({
      entity: "payment_session",
      fields: ["id", "data"],
      filters: { provider_id: PAYPAL_PROVIDER_ID },
      pagination: { take, skip, order: { created_at: "DESC" } },
    })
    const hit = (sessions as SessionRow[]).find((s) => s.data?.capture_id === captureId)
    if (hit) return orderOfSession(container, hit.id)
    if (sessions.length < take) break
  }
  return null
}

/**
 * PayPal records the address the order was started with
 * (SET_PROVIDED_ADDRESS), so any difference means the basket address changed
 * after the payment started. Punctuation, case and accents are ignored, and
 * the two street lines are read as one: PayPal hands back "14" + "Example Rd"
 * as the single line "14 EXAMPLE RD". Letters of every alphabet count: a
 * street written in Greek or Japanese is compared by its name, not only by
 * its numbers.
 */
export const sameAddress = (paypal: PaypalSession["paypal_shipping"], order: OrderRow["shipping_address"]): boolean | null => {
  if (!paypal?.country_code || !order?.country_code) return null
  const norm = (...parts: (string | null | undefined)[]) =>
    parts
      .map((v) => v ?? "")
      .join("")
      // NFKD splits an accented letter into the letter and its accent, which the last step drops.
      .normalize("NFKD")
      .toLowerCase()
      .replace(/ß/g, "ss")
      .replace(/[^\p{L}\p{N}]/gu, "")
  if (norm(paypal.country_code) !== norm(order.country_code)) return false
  if (norm(paypal.postal_code) !== norm(order.postal_code)) return false
  // Street, flat or unit number: PayPal only covers the address it recorded, down to the last character of both lines.
  return norm(paypal.line1, paypal.line2) === norm(order.address_1, order.address_2)
}
