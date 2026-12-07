import { setTimeout as wait } from "node:timers/promises"
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import type { IOrderModuleService } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { paypalCarrier } from "../lib/carriers"
import { createPaypalClient } from "../lib/client"
import { paypalSessionOfOrder } from "../lib/order-session"
import { paypalOptions } from "../lib/options"

/** Waits before each try of one tracking number: a PayPal fault of a few seconds does not lose it. */
const TRIES_MS = [0, 5000, 30000]

type FulfillmentRow = { id: string; order?: { id: string } | null; labels?: ({ tracking_number?: string | null; tracking_url?: string | null } | null)[] | null }

/**
 * A shipment with tracking numbers is reported to PayPal (Orders v2 tracking):
 * PayPal shows the buyer the parcel, and an "item not received" dispute on a
 * tracked, delivered parcel is defended with that proof. The buyer is not
 * emailed by PayPal, the shop's own shipped email does that. A number PayPal
 * did not take after three tries is written on the order
 * (metadata.paypal_tracking_missing), so a dispute alert can say that the
 * proof has to be added by hand.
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
    const missing: string[] = []
    for (const label of labels) {
      const { carrier, carrierNameOther } = paypalCarrier(label.tracking_url)
      let failure = ""
      for (const delay of TRIES_MS) {
        if (delay) await wait(delay)
        try {
          await orders.createOrderTracking({
            id: session.order_id,
            body: { captureId: session.capture_id, trackingNumber: label.tracking_number, carrier, carrierNameOther, notifyPayer: false },
          })
          failure = ""
          logger.info(`paypal: tracking ${label.tracking_number} (${carrierNameOther ?? carrier}) added to PayPal order ${session.order_id}`)
          break
        } catch (e) {
          failure = (e as { result?: { message?: string }; message?: string }).result?.message ?? (e as Error).message
          // An answer from PayPal is final for this number (refused, already there): only a fault on the way is tried again.
          const status = (e as { statusCode?: number }).statusCode
          if (status && status < 500 && status !== 429) break
        }
      }
      if (failure) {
        missing.push(label.tracking_number)
        logger.error(`paypal: could not add tracking ${label.tracking_number} to PayPal order ${session.order_id}: ${failure}`)
      }
    }
    // Read again: the tries above can take half a minute, and the metadata is written back whole.
    const order = missing.length ? (await paypalSessionOfOrder(container, orderId)).order : null
    if (order) {
      const before = typeof order.metadata?.paypal_tracking_missing === "string" ? order.metadata.paypal_tracking_missing.split(", ") : []
      const orderModule: IOrderModuleService = container.resolve(Modules.ORDER)
      await orderModule.updateOrders([{ id: order.id, metadata: { ...(order.metadata ?? {}), paypal_tracking_missing: [...new Set([...before, ...missing])].join(", ") } }])
    }
  } catch (e) {
    logger.warn(`paypal: tracking for fulfillment ${data.id} not sent: ${(e as Error).message}`)
  }
}

export const config: SubscriberConfig = {
  event: "shipment.created",
}
