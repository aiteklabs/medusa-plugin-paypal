import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { paypalCarrier } from "../lib/carriers"
import { createPaypalClient } from "../lib/client"
import { paypalSessionOfOrder } from "../lib/order-session"
import { paypalOptions } from "../lib/options"

type FulfillmentRow = { id: string; order?: { id: string } | null; labels?: ({ tracking_number?: string | null; tracking_url?: string | null } | null)[] | null }

/**
 * A shipment with tracking numbers is reported to PayPal (Orders v2 tracking):
 * PayPal shows the buyer the parcel, and an "item not received" dispute on a
 * tracked, delivered parcel is defended with that proof. The buyer is not
 * emailed by PayPal, the shop's own shipped email does that.
 */
export default async function paypalShipmentCreatedHandler({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const options = paypalOptions(container)
  if (!options) return
  try {
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const {
      data: [fulfillment],
    } = await query.graph({ entity: "fulfillment", fields: ["id", "order.id", "labels.tracking_number", "labels.tracking_url"], filters: { id: data.id } })
    const f = fulfillment as FulfillmentRow | undefined
    const orderId = f?.order?.id
    const labels = (f?.labels ?? []).filter((l): l is { tracking_number: string; tracking_url?: string | null } => !!l?.tracking_number)
    if (!orderId || !labels.length) return
    const { session } = await paypalSessionOfOrder(container, orderId)
    if (!session?.capture_id) return
    const { orders } = createPaypalClient(options)
    for (const label of labels) {
      const { carrier, carrierNameOther } = paypalCarrier(label.tracking_url)
      try {
        await orders.createOrderTracking({
          id: session.order_id,
          body: { captureId: session.capture_id, trackingNumber: label.tracking_number, carrier, carrierNameOther, notifyPayer: false },
        })
        logger.info(`paypal: tracking ${label.tracking_number} (${carrierNameOther ?? carrier}) added to PayPal order ${session.order_id}`)
      } catch (e) {
        const detail = (e as { result?: { message?: string }; message?: string }).result?.message ?? (e as Error).message
        logger.warn(`paypal: could not add tracking ${label.tracking_number} to PayPal order ${session.order_id}: ${detail}`)
      }
    }
  } catch (e) {
    logger.warn(`paypal: tracking for fulfillment ${data.id} not sent: ${(e as Error).message}`)
  }
}

export const config: SubscriberConfig = {
  event: "shipment.created",
}
