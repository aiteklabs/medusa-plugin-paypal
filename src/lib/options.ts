import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

export type PayPalOptions = {
  client_id: string
  client_secret: string
  /** "sandbox" (default) or "production". */
  environment?: "sandbox" | "production"
  /** Capture at checkout (true) or authorize now and capture from the admin (false, default). */
  auto_capture?: boolean
  /** Webhook id from the PayPal developer dashboard, needed to verify payment webhooks. */
  webhook_id?: string
  /** Name shown on the PayPal approval page. */
  brand_name?: string
  /** Up to 22 characters shown on the buyer's card or PayPal statement, so the charge is recognised. */
  soft_descriptor?: string
  /** Up to 127 characters describing the purchase on the PayPal order (shown in disputes). */
  description?: string
  /** Webhook id of the second PayPal webhook, the one subscribed to CUSTOMER.DISPUTE.* and pointing to /hooks/paypal/disputes. */
  dispute_webhook_id?: string
  /** Comma separated inboxes that get the dispute alerts. */
  dispute_notify_to?: string
}

type ProviderEntry = { resolve?: string; id?: string; options?: Record<string, unknown> }

/**
 * The PayPal provider options as written in medusa-config (payment module,
 * providers list), for the subscribers and the dispute webhook that run
 * outside the payment module. Null when the provider is not configured.
 */
export const paypalOptions = (container: MedusaContainer): PayPalOptions | null => {
  const config = container.resolve(ContainerRegistrationKeys.CONFIG_MODULE) as { modules?: Record<string, { options?: { providers?: ProviderEntry[] } }> }
  const providers = config.modules?.payment?.options?.providers ?? []
  const entry = providers.find((p) => p.id === "paypal" || /medusa-plugin-paypal\/providers\/paypal/.test(p.resolve ?? ""))
  return entry?.options?.client_id ? (entry.options as PayPalOptions) : null
}

/** Medusa's id of this provider: `pp_<provider identifier>_<id in medusa-config>`. */
export const PAYPAL_PROVIDER_ID = "pp_paypal_paypal"
