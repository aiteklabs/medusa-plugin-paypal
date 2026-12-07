import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { IEventBusModuleService, IOrderModuleService } from "@medusajs/framework/types"
import { PAYPAL_ORDER_FLAGGED, paypalSessionOfOrder, sameAddress } from "../lib/order-session"

/**
 * What PayPal said at capture time lands on the order's metadata: Seller
 * Protection (ELIGIBLE, PARTIALLY_ELIGIBLE, NOT_ELIGIBLE) and whether the
 * address PayPal recorded is the one the order ships to. A buyer who changed
 * the basket address after starting PayPal would otherwise get a parcel at an
 * address PayPal does not cover: the order is flagged so the shop can hold it.
 */
export default async function paypalOrderPlacedHandler({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const { order, session } = await paypalSessionOfOrder(container, data.id)
    if (!order || !session) return
    const metadata: Record<string, unknown> = { ...(order.metadata ?? {}) }
    // The PayPal transaction id, as a dispute names it (seller_transaction_id), readable on the order.
    if (session.capture_id) metadata.paypal_capture_id = session.capture_id
    if (session.seller_protection) {
      metadata.paypal_seller_protection = session.seller_protection
      if (session.seller_protection_categories?.length) metadata.paypal_seller_protection_categories = session.seller_protection_categories.join(", ")
    }
    const same = sameAddress(session.paypal_shipping, order.shipping_address)
    if (same === false) metadata.paypal_address_mismatch = true
    const orders: IOrderModuleService = container.resolve(Modules.ORDER)
    await orders.updateOrders([{ id: order.id, metadata }])
    if (same === false) {
      logger.warn(`paypal: order #${order.display_id} ships to another address than the one PayPal holds (${session.paypal_shipping?.postal_code ?? "?"} ${session.paypal_shipping?.country_code ?? "?"})`)
      const bus: IEventBusModuleService = container.resolve(Modules.EVENT_BUS)
      await bus.emit({ name: PAYPAL_ORDER_FLAGGED, data: { order_id: order.id, reason: "PayPal holds another delivery address than this order: check with the customer before making the part" } })
    }
  } catch (e) {
    logger.warn(`paypal: could not record the PayPal details on order ${data.id}: ${(e as Error).message}`)
  }
}

export const config: SubscriberConfig = {
  event: "order.placed",
}
