import { AbstractPaymentProvider, BigNumber, MedusaError, PaymentActions } from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  PaymentSessionStatus,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"
import {
  CheckoutPaymentIntent,
  Client,
  Environment,
  ItemCategory,
  OrderApplicationContextLandingPage,
  OrderApplicationContextShippingPreference,
  OrderApplicationContextUserAction,
  OrdersController,
  OrderStatus,
  PatchOp,
  PaymentsController,
  type Order,
  type OrderRequest,
  type PurchaseUnitRequest,
  type ShippingDetails,
} from "@paypal/paypal-server-sdk"
import { EXTERNAL_REFUND_KEY, captureOfRefund } from "../../lib/external-refund"
import type { PayPalOptions } from "../../lib/options"

export type { PayPalOptions } from "../../lib/options"


type InjectedDependencies = {
  logger: Logger
  /** The payment module's own session service: the module builds its providers in its container. */
  paymentSessionService: { list: (filters: { id: string }, config?: { select?: string[]; take?: number }) => Promise<{ id: string; data?: Record<string, unknown> | null }[]> }
}

/**
 * Session data written by this provider. Only these keys are trusted: the
 * storefront can send arbitrary `data` when it creates a payment session and
 * Medusa merges it into the session, so every method rebuilds the data from
 * what PayPal returned instead of spreading the input.
 */
type SessionData = {
  order_id: string
  intent: CheckoutPaymentIntent
  session_id?: string
  currency_code: string
  /** The amount the PayPal order was created for, as sent to PayPal ("12.50"); a capture for another amount is refused. */
  amount_value?: string
  status?: string
  approval_url?: string
  authorization_id?: string
  capture_id?: string
  refund_ids?: string[]
  voided?: boolean
  /** PayPal Seller Protection on the capture or authorization: ELIGIBLE, PARTIALLY_ELIGIBLE or NOT_ELIGIBLE, with the covered dispute categories. */
  seller_protection?: string
  seller_protection_categories?: string[]
  /** The address PayPal holds for the shipment, to compare with the order's address. */
  paypal_shipping?: { line1?: string; line2?: string; postal_code?: string; country_code?: string }
  /** The basket as sent to PayPal, kept so an amount change can recreate the order with the same details. */
  cart?: CartSnapshot
}

/**
 * What the storefront knows about the basket when it starts the payment.
 * Server code sends it in the session data, never the browser. Everything
 * here is optional for PayPal:
 * the address makes the payment eligible for Seller Protection, the items
 * and the breakdown document the sale for disputes.
 */
export type CartSnapshot = {
  id: string
  shipping_address?: {
    first_name?: string | null
    last_name?: string | null
    address_1?: string | null
    address_2?: string | null
    city?: string | null
    province?: string | null
    postal_code?: string | null
    country_code?: string | null
  } | null
  items: { title: string; sku?: string | null; description?: string | null; quantity: number; unit_price: number }[]
  totals: { shipping: number; tax: number; discount: number }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined)
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)

const cartSnapshot = (raw: unknown): CartSnapshot | undefined => {
  const c = raw as Partial<CartSnapshot> | undefined
  if (!c || typeof c !== "object" || typeof c.id !== "string" || !c.id) return undefined
  const a = c.shipping_address && typeof c.shipping_address === "object" ? c.shipping_address : null
  return {
    id: c.id,
    shipping_address: a
      ? {
          first_name: str(a.first_name),
          last_name: str(a.last_name),
          address_1: str(a.address_1),
          address_2: str(a.address_2),
          city: str(a.city),
          province: str(a.province),
          postal_code: str(a.postal_code),
          country_code: str(a.country_code),
        }
      : null,
    items: (Array.isArray(c.items) ? c.items : [])
      .filter((i) => i && typeof i === "object" && typeof i.title === "string")
      .map((i) => ({ title: i.title, sku: str(i.sku), description: str(i.description), quantity: Math.max(0, Math.round(num(i.quantity))), unit_price: num(i.unit_price) })),
    totals: { shipping: num(c.totals?.shipping), tax: num(c.totals?.tax), discount: num(c.totals?.discount) },
  }
}

/** Countries where PayPal wants the 2-letter state code in admin_area_1; a full name is left out. */
const STATE_CODE_COUNTRIES = new Set(["US", "CA"])

const paypalShipping = (cart: CartSnapshot): ShippingDetails | undefined => {
  const a = cart.shipping_address
  if (!a?.address_1 || !a.country_code || a.country_code.length !== 2) return undefined
  const countryCode = a.country_code.toUpperCase()
  const province = a.province?.trim() || undefined
  const adminArea1 = province && STATE_CODE_COUNTRIES.has(countryCode) ? (province.length === 2 ? province.toUpperCase() : undefined) : province
  const fullName = [a.first_name, a.last_name].filter(Boolean).join(" ").trim().slice(0, 300)
  return {
    name: fullName ? { fullName } : undefined,
    address: {
      addressLine1: a.address_1.slice(0, 300),
      addressLine2: a.address_2?.slice(0, 300) || undefined,
      adminArea2: a.city?.slice(0, 120) || undefined,
      adminArea1: adminArea1?.slice(0, 300),
      postalCode: a.postal_code?.slice(0, 60) || undefined,
      countryCode,
    },
  }
}

/**
 * Items and amount breakdown, only when they add up to the amount to the
 * cent: PayPal refuses an order whose breakdown does not match. Prices in the
 * UK and EU regions include tax, so the tax line is tried then left out.
 */
const paypalBreakdown = (cart: CartSnapshot, total: string, currency: string): Pick<PurchaseUnitRequest, "items"> & { breakdown: NonNullable<PurchaseUnitRequest["amount"]["breakdown"]> } | undefined => {
  const cur = currency.toUpperCase()
  const money = (n: number) => ({ currencyCode: cur, value: toPayPalAmount(n, currency) })
  const items = cart.items
    .filter((i) => i.quantity > 0)
    .map((i) => ({
      name: i.title.slice(0, 127),
      sku: i.sku?.slice(0, 127) || undefined,
      description: i.description?.slice(0, 127) || undefined,
      quantity: String(i.quantity),
      unitAmount: money(i.unit_price),
      category: ItemCategory.PhysicalGoods,
    }))
  if (!items.length) return undefined
  const itemTotal = items.reduce((sum, i) => sum + Number(i.unitAmount.value) * Number(i.quantity), 0)
  const shipping = Number(toPayPalAmount(cart.totals.shipping, currency))
  const tax = Number(toPayPalAmount(cart.totals.tax, currency))
  const discount = Number(toPayPalAmount(cart.totals.discount, currency))
  const adds = (withTax: boolean) => toPayPalAmount(itemTotal + shipping + (withTax ? tax : 0) - discount, currency) === total
  const withTax = adds(true) ? true : adds(false) ? false : undefined
  if (withTax === undefined) return undefined
  const breakdown: NonNullable<PurchaseUnitRequest["amount"]["breakdown"]> = { itemTotal: money(itemTotal) }
  if (shipping) breakdown.shipping = money(shipping)
  if (withTax && tax) breakdown.taxTotal = money(tax)
  if (discount) breakdown.discount = money(discount)
  return { items, breakdown }
}

const shippingOf = (order: Order | undefined): SessionData["paypal_shipping"] => {
  const a = order?.purchaseUnits?.[0]?.shipping?.address
  return a ? { line1: a.addressLine1 ?? undefined, line2: a.addressLine2 ?? undefined, postal_code: a.postalCode ?? undefined, country_code: a.countryCode ?? undefined } : undefined
}

const protectionOf = (payment: { sellerProtection?: { status?: unknown; disputeCategories?: unknown[] } } | undefined): Pick<SessionData, "seller_protection" | "seller_protection_categories"> => ({
  seller_protection: typeof payment?.sellerProtection?.status === "string" ? payment.sellerProtection.status : undefined,
  seller_protection_categories: Array.isArray(payment?.sellerProtection?.disputeCategories) ? payment.sellerProtection.disputeCategories.map(String) : undefined,
})

/** What PayPal said: HTTP status, message or OAuth error (an authentication failure has no message, only error_description), and the field issues. */
const detailOf = (error: unknown) => {
  const e = error as { statusCode?: number; result?: { message?: string; name?: string; error?: string; error_description?: string; details?: { issue?: string; description?: string }[] }; message?: string }
  const issues = e?.result?.details?.map((d) => [d.issue, d.description].filter(Boolean).join(" ")).join("; ")
  const text = e?.result?.message || e?.result?.error_description || e?.result?.error || e?.result?.name || e?.message || String(error)
  return [e?.statusCode ? `HTTP ${e.statusCode}` : "", text, issues].filter(Boolean).join(": ")
}

/** Currencies PayPal accepts without decimals. */
const ZERO_DECIMAL = new Set(["HUF", "JPY", "TWD"])

const HTTP_TIMEOUT_MS = 15000

const toPayPalAmount = (amount: unknown, currency: string): string =>
  new BigNumber(amount as number).numeric.toFixed(ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2)

const sessionData = (data: Record<string, unknown> | undefined): SessionData => {
  const d = (data ?? {}) as Partial<SessionData>
  if (!d.order_id || typeof d.order_id !== "string") {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "paypal: order id missing in session data")
  }
  return {
    order_id: d.order_id,
    intent: d.intent === CheckoutPaymentIntent.Capture ? CheckoutPaymentIntent.Capture : CheckoutPaymentIntent.Authorize,
    session_id: typeof d.session_id === "string" ? d.session_id : undefined,
    currency_code: typeof d.currency_code === "string" ? d.currency_code : "",
    amount_value: typeof d.amount_value === "string" ? d.amount_value : undefined,
    status: typeof d.status === "string" ? d.status : undefined,
    approval_url: typeof d.approval_url === "string" ? d.approval_url : undefined,
    authorization_id: typeof d.authorization_id === "string" ? d.authorization_id : undefined,
    capture_id: typeof d.capture_id === "string" ? d.capture_id : undefined,
    refund_ids: Array.isArray(d.refund_ids) ? d.refund_ids.filter((r): r is string => typeof r === "string") : [],
    voided: d.voided === true,
    seller_protection: typeof d.seller_protection === "string" ? d.seller_protection : undefined,
    seller_protection_categories: Array.isArray(d.seller_protection_categories) ? d.seller_protection_categories.filter((c): c is string => typeof c === "string") : undefined,
    paypal_shipping: d.paypal_shipping && typeof d.paypal_shipping === "object" ? d.paypal_shipping : undefined,
    cart: cartSnapshot(d.cart),
  }
}

const firstAuthorization = (order: Order | undefined) => order?.purchaseUnits?.[0]?.payments?.authorizations?.[0]
const firstCapture = (order: Order | undefined) => order?.purchaseUnits?.[0]?.payments?.captures?.[0]

/**
 * PayPal payment provider using PayPal Orders v2 through the official server
 * SDK. The storefront renders PayPal buttons or card fields with the order id
 * returned in the session data, the buyer approves, Medusa then authorizes or
 * captures the order when the cart is completed. Every PayPal mutation sends
 * an idempotency key derived from the order so a retry after a lost response
 * never charges or refunds twice, and PayPal is read back before any stored
 * id is trusted.
 */
class PayPalPaymentProviderService extends AbstractPaymentProvider<PayPalOptions> {
  static identifier = "paypal"

  protected logger_: Logger
  protected container_: InjectedDependencies
  protected options_: PayPalOptions
  protected orders_: OrdersController
  protected payments_: PaymentsController
  protected token_?: { value: string; expires_at: number }

  static validateOptions(options: Record<string, unknown>): void {
    for (const key of ["client_id", "client_secret"]) {
      if (!options[key]) {
        throw new MedusaError(MedusaError.Types.INVALID_DATA, `paypal: option "${key}" is required`)
      }
    }
  }

  constructor(container: InjectedDependencies, options: PayPalOptions) {
    super(container as unknown as Record<string, unknown>, options)
    this.logger_ = container.logger
    this.container_ = container
    this.options_ = { environment: "sandbox", auto_capture: false, ...options }

    const client = new Client({
      environment: this.options_.environment === "production" ? Environment.Production : Environment.Sandbox,
      timeout: HTTP_TIMEOUT_MS,
      clientCredentialsAuthCredentials: {
        oAuthClientId: this.options_.client_id,
        oAuthClientSecret: this.options_.client_secret,
      },
    })
    this.orders_ = new OrdersController(client)
    this.payments_ = new PaymentsController(client)
  }

  protected get apiBase(): string {
    return this.options_.environment === "production" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com"
  }

  protected fail(what: string, error: unknown): never {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `paypal: ${what}: ${detailOf(error)}`)
  }

  protected isUnprocessable(error: unknown): boolean {
    return (error as { statusCode?: number }).statusCode === 422
  }

  /** One purchase unit; `level` 2 adds the address, the items and the breakdown, 1 the address only, 0 the amount only. */
  protected purchaseUnit(amount: unknown, currencyCode: string, sessionId: string | undefined, cart: CartSnapshot | undefined, level: 0 | 1 | 2): PurchaseUnitRequest {
    const value = toPayPalAmount(amount, currencyCode)
    const unit: PurchaseUnitRequest = {
      referenceId: "default",
      amount: { currencyCode: currencyCode.toUpperCase(), value },
      customId: sessionId,
      softDescriptor: this.options_.soft_descriptor?.slice(0, 22) || undefined,
      description: this.options_.description?.slice(0, 127) || undefined,
    }
    if (!cart || level === 0) return unit
    // Unique per attempt: PayPal refuses a second order with the invoice id of one already captured.
    unit.invoiceId = (sessionId ?? cart.id).slice(0, 127)
    unit.shipping = paypalShipping(cart)
    if (level === 2) {
      const detail = paypalBreakdown(cart, value, currencyCode)
      if (detail) {
        unit.items = detail.items
        unit.amount.breakdown = detail.breakdown
      }
    }
    return unit
  }

  /**
   * Creates the PayPal order with everything the snapshot allows. When PayPal
   * refuses the order (422) the items are dropped, then the address, so the
   * buyer can always pay; each step down is an error in the log because it
   * costs Seller Protection or dispute evidence.
   */
  protected async createOrder(amount: unknown, currencyCode: string, sessionId?: string, cart?: CartSnapshot): Promise<SessionData> {
    const intent = this.options_.auto_capture ? CheckoutPaymentIntent.Capture : CheckoutPaymentIntent.Authorize
    const levels: (0 | 1 | 2)[] = cart ? [2, 1, 0] : [0]
    let refused: unknown
    for (const level of levels) {
      const unit = this.purchaseUnit(amount, currencyCode, sessionId, cart, level)
      const body: OrderRequest = {
        intent,
        purchaseUnits: [unit],
        applicationContext: {
          brandName: this.options_.brand_name ?? "Store",
          landingPage: OrderApplicationContextLandingPage.NoPreference,
          userAction: OrderApplicationContextUserAction.PayNow,
          // The buyer cannot change the address PayPal records: Seller Protection covers the address on the transaction.
          shippingPreference: unit.shipping ? OrderApplicationContextShippingPreference.SetProvidedAddress : OrderApplicationContextShippingPreference.GetFromFile,
        },
      }
      let order: Order | undefined
      try {
        order = (await this.orders_.createOrder({ body, prefer: "return=representation" })).result
      } catch (e) {
        if (level === 0 || !this.isUnprocessable(e)) throw e
        refused = e
        continue
      }
      if (!order?.id) this.fail("create order", new Error("no order id returned"))
      if (refused) {
        this.logger_.error(`paypal: order ${order.id} created without ${level === 1 ? "items" : "shipping address and items"}, PayPal refused them: ${detailOf(refused)}`)
      }
      return {
        order_id: order.id,
        intent,
        status: order.status,
        approval_url: order.links?.find((l) => l.rel === "approve")?.href,
        session_id: sessionId,
        currency_code: currencyCode,
        amount_value: unit.amount.value,
        refund_ids: [],
        cart,
      }
    }
    throw refused
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    // Medusa passes the session id in data, the storefront cannot override it
    // because the module sets it after merging the client data.
    const sessionId = (input.data?.session_id as string | undefined) ?? (input.context as { session_id?: string } | undefined)?.session_id
    try {
      const data = await this.createOrder(input.amount, input.currency_code, sessionId, cartSnapshot(input.data?.cart))
      return { id: data.order_id, data }
    } catch (e) {
      this.fail("create order", e)
    }
  }

  /**
   * Map a PayPal order that already carries an authorization or a capture to
   * the matching Medusa status. Undefined when nothing happened yet.
   */
  protected settled(order: Order | undefined, data: SessionData): AuthorizePaymentOutput | undefined {
    // The order must be the one this provider created for this session, for the amount it asked for.
    // A capture or authorize response carries the purchase unit without its amount or custom id
    // (only a GET of the order has them), so those are checked when present; the capture's own
    // amount, always present, is checked below.
    const unit = order?.purchaseUnits?.[0]
    const amountOk = (money: { value?: string; currencyCode?: string } | undefined) =>
      !data.amount_value || (money?.value === data.amount_value && (money?.currencyCode ?? "").toLowerCase() === data.currency_code.toLowerCase())
    if ((data.session_id && unit?.customId && unit.customId !== data.session_id) || (unit?.amount && !amountOk(unit.amount))) {
      this.logger_.error(`paypal: order ${order?.id} does not match payment session ${data.session_id}`)
      return { status: "error" as PaymentSessionStatus, data: { ...data, status: order?.status } }
    }
    const capture = firstCapture(order)
    if (capture?.id) {
      const seen = { ...data, capture_id: capture.id, status: order?.status, ...protectionOf(capture), paypal_shipping: shippingOf(order) }
      // A refunded capture is money given back, not a payment: only a completed capture pays the cart.
      if (capture.status === "COMPLETED" && amountOk(capture.amount)) {
        return { status: "captured" as PaymentSessionStatus, data: seen }
      }
      if (capture.status === "PENDING") {
        return { status: "pending" as PaymentSessionStatus, data: seen }
      }
      return { status: "error" as PaymentSessionStatus, data: { ...data, status: order?.status } }
    }
    const auth = firstAuthorization(order)
    if (auth?.id) {
      const seen = { ...data, authorization_id: auth.id, status: order?.status, ...protectionOf(auth), paypal_shipping: shippingOf(order) }
      if (auth.status === "CREATED" || auth.status === "CAPTURED" || auth.status === "PARTIALLY_CAPTURED") {
        return { status: "authorized" as PaymentSessionStatus, data: seen }
      }
      if (auth.status === "PENDING") {
        return { status: "pending" as PaymentSessionStatus, data: seen }
      }
      return { status: "error" as PaymentSessionStatus, data: { ...data, status: order?.status } }
    }
    return undefined
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = sessionData(input.data)
    // Drop anything a client could have injected, PayPal is the source of truth.
    data.authorization_id = undefined
    data.capture_id = undefined

    try {
      const { result } = this.options_.auto_capture
        ? await this.orders_.captureOrder({ id: data.order_id, paypalRequestId: `${data.order_id}-capture`, prefer: "return=representation" })
        : await this.orders_.authorizeOrder({ id: data.order_id, paypalRequestId: `${data.order_id}-authorize`, prefer: "return=representation" })
      const out = this.settled(result, data)
      if (!out) this.fail("authorize", new Error("PayPal returned no authorization or capture"))
      return out
    } catch (e) {
      if (!this.isUnprocessable(e)) this.fail("authorize", e)
      // 422: either the buyer has not approved yet, or the order was already
      // authorized or captured by an earlier call whose response was lost.
      try {
        const { result } = await this.orders_.getOrder({ id: data.order_id })
        const out = this.settled(result, data)
        if (out) return out
      } catch (lookup) {
        this.logger_.warn(`paypal: cannot read order ${data.order_id} after 422: ${(lookup as Error).message}`)
      }
      return { status: "pending" as PaymentSessionStatus, data: { ...data } }
    }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const data = sessionData(input.data)
    // Read PayPal first: a capture made outside Medusa (dashboard, webhook
    // race) or a stored id a client injected are both resolved here.
    const { result: order } = await this.orders_.getOrder({ id: data.order_id })
    const existing = firstCapture(order)
    if (existing?.id && existing.status !== "DECLINED" && existing.status !== "FAILED") {
      return { data: { ...data, capture_id: existing.id, status: order.status } }
    }
    const auth = firstAuthorization(order)
    if (!auth?.id) throw new MedusaError(MedusaError.Types.INVALID_DATA, "paypal: nothing authorized on this order, cannot capture")
    try {
      const { result } = await this.payments_.captureAuthorizedPayment({
        authorizationId: auth.id,
        paypalRequestId: `${auth.id}-capture`,
        prefer: "return=representation",
      })
      if (!result?.id) this.fail("capture", new Error("no capture returned"))
      if (result.status === "DECLINED" || result.status === "FAILED") {
        this.fail("capture", new Error(`capture ${result.id} is ${result.status}`))
      }
      if (result.status === "PENDING") {
        this.logger_.warn(`paypal: capture ${result.id} is pending review, the PAYMENT.CAPTURE.COMPLETED webhook will confirm it`)
      }
      return { data: { ...data, authorization_id: auth.id, capture_id: result.id } }
    } catch (e) {
      this.fail("capture", e)
    }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const data = sessionData(input.data)
    if (!data.capture_id) throw new MedusaError(MedusaError.Types.INVALID_DATA, "paypal: capture id missing, nothing to refund")
    const refunds = data.refund_ids ?? []
    const value = toPayPalAmount(input.amount, data.currency_code)
    const key = input.context?.idempotency_key
    if (key?.startsWith(EXTERNAL_REFUND_KEY)) return this.adoptRefund(data, key.slice(EXTERNAL_REFUND_KEY.length), value)
    try {
      const { result } = await this.payments_.refundCapturedPayment({
        captureId: data.capture_id,
        // Medusa's key when it gives one (stable across retries of the same refund); else the refund count and amount.
        paypalRequestId: input.context?.idempotency_key ? `${data.capture_id}-refund-${input.context.idempotency_key}` : `${data.capture_id}-refund-${refunds.length}-${value}`,
        body: { amount: { currencyCode: data.currency_code.toUpperCase(), value } },
        prefer: "return=representation",
      })
      if (!result?.id) this.fail("refund", new Error("no refund returned"))
      if (result.status === "CANCELLED" || result.status === "FAILED") {
        this.fail("refund", new Error(`refund ${result.id} is ${result.status}`))
      }
      // PENDING (bank-funded refunds) is kept as a success: a failure here would let a
      // retry send a second refund with a new key while PayPal finishes the first.
      if (result.status === "PENDING") {
        this.logger_.warn(`paypal: refund ${result.id} of ${value} ${data.currency_code.toUpperCase()} is pending at PayPal, check it in the PayPal activity`)
      }
      return { data: { ...data, refund_ids: [...refunds, result.id] } }
    } catch (e) {
      this.fail("refund", e)
    }
  }

  /**
   * Records a refund that already exists at PayPal (made in the PayPal
   * dashboard and reported by the PAYMENT.CAPTURE.REFUNDED webhook). PayPal is
   * read back and nothing is sent: this path never moves money, it refuses
   * anything that is not a completed refund of this capture for this amount.
   */
  protected async adoptRefund(data: SessionData, refundId: string, value: string): Promise<RefundPaymentOutput> {
    const refunds = data.refund_ids ?? []
    if (refunds.includes(refundId)) {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `paypal: refund ${refundId} is already recorded on this payment`)
    }
    let refund: Awaited<ReturnType<PaymentsController["getRefund"]>>["result"]
    try {
      refund = (await this.payments_.getRefund({ refundId })).result
    } catch (e) {
      this.fail("read refund", e)
    }
    if (
      refund?.id !== refundId ||
      refund.status !== "COMPLETED" ||
      captureOfRefund(refund.links) !== data.capture_id ||
      refund.amount?.currencyCode !== data.currency_code.toUpperCase() ||
      Number(refund.amount?.value) !== Number(value)
    ) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `paypal: refund ${refundId} is not a completed refund of ${value} ${data.currency_code.toUpperCase()} on capture ${data.capture_id}`)
    }
    return { data: { ...data, refund_ids: [...refunds, refundId] } }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const data = sessionData(input.data)
    if (data.voided) return { data: { ...data } }
    // PayPal is read first: a capture whose response was lost is not in the stored
    // data, and a stored authorization id is only trusted when PayPal shows it.
    let order: Order | undefined
    try {
      order = (await this.orders_.getOrder({ id: data.order_id })).result
    } catch (e) {
      // PayPal does not know the order any more and nothing was captured on it: nothing to
      // cancel. A refusal here would keep the session, and the basket could never start
      // another payment.
      if ((e as { statusCode?: number }).statusCode === 404 && !data.capture_id) return { data: { ...data } }
      this.fail("read order", e)
    }
    const capture = firstCapture(order)
    // REFUNDED is a capture given back in full (Medusa refunds a capture whose cart completion
    // failed): PayPal holds nothing any more, so the session can go and the buyer can pay again.
    if (capture?.id && capture.status !== "DECLINED" && capture.status !== "FAILED" && capture.status !== "REFUNDED") {
      // Money taken: refusing keeps the Medusa session, so the webhook can still
      // complete the cart instead of leaving a charge with no order behind it.
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `paypal: order ${data.order_id} is captured (${capture.id}), it cannot be cancelled`)
    }
    const auth = firstAuthorization(order)
    if (!auth?.id || auth.status === "VOIDED") {
      // Nothing authorized: PayPal orders cannot be deleted, they expire.
      return { data: { ...data } }
    }
    try {
      await this.payments_.voidPayment({ authorizationId: auth.id, paypalRequestId: `${auth.id}-void` })
      return { data: { ...data, authorization_id: auth.id, voided: true } }
    } catch (e) {
      this.fail("void authorization", e)
    }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    if (!input.data?.order_id) return { data: input.data }
    return this.cancelPayment(input)
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const data = sessionData(input.data)
    // An order with items and a breakdown cannot take a bare amount patch; a
    // fresh order with the same basket details keeps the address and the items.
    if (data.cart) {
      try {
        return { data: await this.createOrder(input.amount, input.currency_code, data.session_id, data.cart) }
      } catch (create) {
        this.fail("update order", create)
      }
    }
    try {
      await this.orders_.patchOrder({
        id: data.order_id,
        body: [
          {
            op: PatchOp.Replace,
            path: "/purchase_units/@reference_id=='default'/amount",
            value: { currency_code: input.currency_code.toUpperCase(), value: toPayPalAmount(input.amount, input.currency_code) },
          },
        ],
      })
      return { data: { ...data, currency_code: input.currency_code, amount_value: toPayPalAmount(input.amount, input.currency_code) } }
    } catch (e) {
      if (!this.isUnprocessable(e)) this.fail("update order", e)
      // An approved or completed order cannot be patched, start a fresh one.
      // The old order is never authorized and expires on PayPal's side.
      try {
        const fresh = await this.createOrder(input.amount, input.currency_code, data.session_id)
        return { data: fresh }
      } catch (create) {
        this.fail("update order", create)
      }
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const data = sessionData(input.data)
    try {
      const { result } = await this.orders_.getOrder({ id: data.order_id })
      return { data: { ...data, status: result.status, intent: result.intent ?? data.intent } }
    } catch (e) {
      this.fail("retrieve order", e)
    }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const orderId = input.data?.order_id as string | undefined
    if (!orderId) return { status: "pending" as PaymentSessionStatus }
    try {
      const { result } = await this.orders_.getOrder({ id: orderId })
      const settled = this.settled(result, sessionData(input.data))
      if (settled) return { status: settled.status }
      // Approved means the buyer accepted, nothing is authorized until Medusa calls authorizePayment.
      return { status: (result?.status === OrderStatus.Voided ? "canceled" : "pending") as PaymentSessionStatus }
    } catch {
      return { status: "pending" as PaymentSessionStatus }
    }
  }

  protected async accessToken(): Promise<string> {
    if (this.token_ && this.token_.expires_at > Date.now() + 60000) return this.token_.value
    const res = await fetch(`${this.apiBase}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${this.options_.client_id}:${this.options_.client_secret}`).toString("base64")}`,
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number }
    if (!res.ok || !body.access_token) throw new Error(`PayPal token request failed with ${res.status}`)
    this.token_ = { value: body.access_token, expires_at: Date.now() + (body.expires_in ?? 300) * 1000 }
    return body.access_token
  }

  /**
   * Returns true when PayPal confirms the signature, false when it rejects
   * it, and throws when PayPal could not be reached so Medusa retries the
   * webhook instead of dropping it.
   */
  protected async verifyWebhook(headers: Record<string, unknown>, event: unknown): Promise<boolean> {
    if (!this.options_.webhook_id) {
      this.logger_.warn("paypal: webhook_id not configured, refusing unverified webhook")
      return false
    }
    const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
    const payload = {
      transmission_id: h("paypal-transmission-id"),
      transmission_time: h("paypal-transmission-time"),
      cert_url: h("paypal-cert-url"),
      auth_algo: h("paypal-auth-algo"),
      transmission_sig: h("paypal-transmission-sig"),
      webhook_id: this.options_.webhook_id,
      webhook_event: event,
    }
    if (Object.values(payload).some((v) => !v)) return false

    const res = await fetch(`${this.apiBase}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await this.accessToken()}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    // Only PayPal's own answer decides. Anything else (5xx, 429, a stale token, a non-JSON
    // body) throws so Medusa retries the event instead of dropping it as "invalid".
    if (!res.ok) throw new Error(`PayPal webhook verification unavailable (${res.status})`)
    const data = (await res.json().catch(() => ({}))) as { verification_status?: string }
    if (data.verification_status !== "SUCCESS" && data.verification_status !== "FAILURE") {
      throw new Error("PayPal webhook verification returned no status")
    }
    return data.verification_status === "SUCCESS"
  }

  /**
   * True when the payment session still exists and still holds this PayPal order. Medusa deletes a session when the
   * buyer starts another payment (a second click, the card field loading on a reload) or the basket total changes.
   * Its webhook workflow, given a session that is gone, looks up the cart with an undefined filter, which matches
   * every cart: it would then complete a basket that has nothing to do with this payment.
   */
  protected async sessionHolds(sessionId: string, orderId: unknown): Promise<boolean> {
    const [session] = await this.container_.paymentSessionService.list({ id: sessionId }, { select: ["id", "data"], take: 1 })
    return !!session && session.data?.order_id === orderId
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    const empty = { session_id: "", amount: new BigNumber(0) }
    const { data, rawData, headers } = payload
    let event: Record<string, unknown> = data as Record<string, unknown>
    if (rawData) {
      try {
        event = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8"))
      } catch {
        /* keep parsed body */
      }
    }
    // A transport failure throws on purpose: Medusa retries the webhook event.
    if (!(await this.verifyWebhook((headers ?? {}) as Record<string, unknown>, event))) {
      this.logger_.error("paypal: webhook signature verification failed")
      return { action: PaymentActions.NOT_SUPPORTED, data: empty }
    }
    // The resource is a capture, an authorization or the order itself, custom_id is copied
    // from the purchase unit and holds the Medusa payment session id.
    const resource = (event.resource ?? {}) as Record<string, any>
    let sessionId: string | undefined = resource.custom_id ?? resource.purchase_units?.[0]?.custom_id
    // An approved order whose event does not carry the custom id is read back: a failed read throws, Medusa retries the event.
    if (!sessionId && event.event_type === "CHECKOUT.ORDER.APPROVED" && typeof resource.id === "string") {
      const read = await this.orders_.getOrder({ id: resource.id }).catch((e) => {
        // PayPal does not know this order for this app: nothing a new try would change.
        if ((e as { statusCode?: number }).statusCode === 404) return undefined
        throw e
      })
      sessionId = read?.result?.purchaseUnits?.[0]?.customId ?? undefined
    }
    if (!sessionId) return { action: PaymentActions.NOT_SUPPORTED, data: empty }
    const amountValue =
      resource.amount?.value ??
      resource.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value ??
      resource.purchase_units?.[0]?.payments?.authorizations?.[0]?.amount?.value ??
      resource.purchase_units?.[0]?.amount?.value ??
      0
    const out = { session_id: sessionId, amount: new BigNumber(amountValue) }
    switch (event.event_type) {
      // The buyer approved in the PayPal window. Medusa completes the cart, which captures (or authorizes) the
      // order: the payment is taken also when the buyer never comes back to the checkout page, as with a bank
      // method (iDEAL and the like) that does not hand the window back. The checkout page completes the same
      // cart when the buyer does come back; the cart lock and the capture key make the two one payment, one order.
      // An approval whose session was replaced meanwhile is dropped: nothing is captured, PayPal gives it back.
      case "CHECKOUT.ORDER.APPROVED":
        if (!(await this.sessionHolds(sessionId, resource.id))) {
          this.logger_.warn(`paypal: order ${resource.id} was approved but payment session ${sessionId} no longer holds it, nothing captured`)
          return { action: PaymentActions.NOT_SUPPORTED, data: empty }
        }
        return { action: PaymentActions.AUTHORIZED, data: out }
      case "PAYMENT.AUTHORIZATION.CREATED":
        return { action: PaymentActions.AUTHORIZED, data: out }
      case "PAYMENT.CAPTURE.COMPLETED":
        return { action: PaymentActions.SUCCESSFUL, data: out }
      case "PAYMENT.CAPTURE.DENIED":
      case "PAYMENT.CAPTURE.DECLINED":
        return { action: PaymentActions.FAILED, data: out }
      case "PAYMENT.AUTHORIZATION.VOIDED":
        return { action: PaymentActions.CANCELED, data: out }
      default:
        return { action: PaymentActions.NOT_SUPPORTED, data: out }
    }
  }
}

export default PayPalPaymentProviderService
