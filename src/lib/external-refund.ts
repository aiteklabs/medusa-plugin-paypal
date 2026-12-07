/**
 * Idempotency key prefix of a refund that already exists at PayPal (made in
 * the PayPal dashboard), followed by the PayPal refund id. The provider reads
 * such a refund back and records it: that path never sends money.
 */
export const EXTERNAL_REFUND_KEY = "paypal-external-refund:"

/** The capture a PayPal refund belongs to, from its "up" link (.../v2/payments/captures/{id}). */
export const captureOfRefund = (links: { href?: string; rel?: string }[] | undefined): string | undefined =>
  links?.find((l) => l.rel === "up")?.href?.match(/\/captures\/([^/?]+)/)?.[1]
