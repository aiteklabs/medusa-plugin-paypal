import { Client, Environment, OrdersController, PaymentsController } from "@paypal/paypal-server-sdk"
import type { PayPalOptions } from "./options"

export const HTTP_TIMEOUT_MS = 15000

export const apiBase = (options: PayPalOptions): string => (options.environment === "production" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com")

/** The SDK controllers for these credentials. */
export const createPaypalClient = (options: PayPalOptions) => {
  const client = new Client({
    environment: options.environment === "production" ? Environment.Production : Environment.Sandbox,
    timeout: HTTP_TIMEOUT_MS,
    clientCredentialsAuthCredentials: {
      oAuthClientId: options.client_id,
      oAuthClientSecret: options.client_secret,
    },
  })
  return { orders: new OrdersController(client), payments: new PaymentsController(client) }
}

/** Bearer tokens per client id and environment, reused until a minute before they expire. */
const tokens = new Map<string, { value: string; expires_at: number }>()

/** A bearer token for the REST calls the SDK does not cover, cached so a burst of requests to the public webhook routes does not cost one token request each. */
export const accessToken = async (options: PayPalOptions): Promise<string> => {
  const key = `${options.environment ?? "sandbox"}:${options.client_id}`
  const cached = tokens.get(key)
  if (cached && cached.expires_at > Date.now() + 60000) return cached.value
  const res = await fetch(`${apiBase(options)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${options.client_id}:${options.client_secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number }
  if (!res.ok || !body.access_token) throw new Error(`PayPal token request failed with ${res.status}`)
  tokens.set(key, { value: body.access_token, expires_at: Date.now() + (body.expires_in ?? 300) * 1000 })
  return body.access_token
}

/**
 * Asks PayPal whether a webhook delivery is genuine. True when confirmed,
 * false when rejected or when a header is missing, throws when PayPal could
 * not be reached (the caller answers 5xx so PayPal delivers again).
 */
export const verifyWebhookSignature = async (options: PayPalOptions, webhookId: string, headers: Record<string, unknown>, event: unknown): Promise<boolean> => {
  const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
  const payload = {
    transmission_id: h("paypal-transmission-id"),
    transmission_time: h("paypal-transmission-time"),
    cert_url: h("paypal-cert-url"),
    auth_algo: h("paypal-auth-algo"),
    transmission_sig: h("paypal-transmission-sig"),
    webhook_id: webhookId,
    webhook_event: event,
  }
  if (Object.values(payload).some((v) => !v)) return false
  const res = await fetch(`${apiBase(options)}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await accessToken(options)}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  // Only PayPal's own answer decides. Anything else (5xx, 429, a stale token, a non-JSON
  // body) throws so the caller answers 5xx and PayPal delivers the event again.
  if (!res.ok) throw new Error(`PayPal webhook verification unavailable (${res.status})`)
  const data = (await res.json().catch(() => ({}))) as { verification_status?: string }
  if (data.verification_status !== "SUCCESS" && data.verification_status !== "FAILURE") {
    throw new Error("PayPal webhook verification returned no status")
  }
  return data.verification_status === "SUCCESS"
}
