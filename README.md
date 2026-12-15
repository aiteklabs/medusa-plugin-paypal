# @aiteklabs/medusa-plugin-paypal

PayPal payment provider for Medusa v2 on the official `@paypal/paypal-server-sdk`.
PayPal Orders v2, so it works with PayPal buttons, Pay Later and PayPal card
fields on the storefront. Authorize and capture later, or capture at checkout.
Refunds, voids and verified webhooks. Your credentials talk to PayPal only,
there is no partner server in the middle.

## Install

```
npm install https://github.com/aiteklabs/medusa-plugin-paypal/releases/download/v0.1.2/aiteklabs-medusa-plugin-paypal-0.1.2.tgz
```

```ts
// medusa-config.ts
module.exports = defineConfig({
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "@aiteklabs/medusa-plugin-paypal/providers/paypal",
            id: "paypal",
            options: {
              client_id: process.env.PAYPAL_CLIENT_ID,
              client_secret: process.env.PAYPAL_CLIENT_SECRET,
              environment: process.env.PAYPAL_ENVIRONMENT, // "sandbox" or "production"
              auto_capture: false,
              webhook_id: process.env.PAYPAL_WEBHOOK_ID,
              brand_name: "My Shop",
            },
          },
        ],
      },
    },
  ],
})
```

Provider id in Medusa: `pp_paypal_paypal`. Enable it on your regions.

## PayPal side

1. developer.paypal.com, create a REST app, copy client id and secret (sandbox
   and live are separate apps).
2. Add a webhook on the app pointing to
   `https://<backend>/hooks/payment/paypal_paypal` with these events:
   `CHECKOUT.ORDER.APPROVED`, `PAYMENT.AUTHORIZATION.CREATED`,
   `PAYMENT.AUTHORIZATION.VOIDED`, `PAYMENT.CAPTURE.COMPLETED`,
   `PAYMENT.CAPTURE.DENIED`, `PAYMENT.CAPTURE.REFUNDED`. Copy the webhook id
   into `webhook_id`. `CHECKOUT.ORDER.APPROVED` completes the cart when the
   buyer approved in PayPal and never came back to the checkout page (a bank
   method such as iDEAL that does not hand the window back).

## Seller protection and disputes

The order sent to PayPal carries what Seller Protection and a dispute review
need, when the storefront passes a cart snapshot in the payment session `data`
(`data.cart`: id, shipping address, items with SKU, shipping, tax and discount
totals; send it from server code, never from the browser):

- the delivery address with `SET_PROVIDED_ADDRESS`, so the buyer cannot change
  it and PayPal covers the parcel sent there;
- the items (name, SKU, variant, quantity, unit price, PHYSICAL_GOODS) and the
  amount breakdown, only when they add up to the amount to the cent (tax
  inclusive prices skip the tax line);
- `invoice_id` = cart id, `custom_id` = Medusa session id, `soft_descriptor`
  and `description` from the options.

PayPal refusing the order (422) drops the items, then the address, so the buyer
can always pay; each step down is logged as an error.

After capture the session data holds `seller_protection` (ELIGIBLE,
PARTIALLY_ELIGIBLE, NOT_ELIGIBLE), the covered dispute categories and the
address PayPal recorded. On `order.placed` the plugin copies them to the order
metadata (`paypal_seller_protection`, `paypal_seller_protection_categories`)
and flags `paypal_address_mismatch` when the order ships elsewhere than the
PayPal address, emitting the event `paypal.order.flagged` (`{ order_id, reason }`).

On `shipment.created` the tracking numbers of the fulfillment go to PayPal
(Orders v2 tracking, carrier read from the label's tracking URL, OTHER with the
host as name otherwise), the proof PayPal uses against "item not received".
A number PayPal did not take after three tries is written to the order
metadata (`paypal_tracking_missing`) and shown in the dispute email.

Disputes: add a second webhook on the PayPal app pointing to
`https://<backend>/hooks/paypal/disputes` with `CUSTOMER.DISPUTE.CREATED`,
`CUSTOMER.DISPUTE.UPDATED` and `CUSTOMER.DISPUTE.RESOLVED`, and put its id in
`dispute_webhook_id`. Each event is verified, written to the order metadata
(`paypal_dispute`), emailed to `dispute_notify_to` (template `paypal-dispute`:
order number, reason, amount, deadline, terms acceptance, customer note) and,
when created, emits `paypal.order.flagged`. If one of these steps fails the
route answers 503, so PayPal delivers the event again.

## Storefront

1. Create the payment session for `pp_paypal_paypal`. Its `data.order_id` is
   the PayPal order id.
2. Render `@paypal/react-paypal-js` buttons or card fields with
   `createOrder: () => session.data.order_id`.
3. In `onApprove`, complete the Medusa cart. Medusa calls `authorizePayment`,
   which authorizes (or captures with `auto_capture`) the PayPal order.

## Flow

| Medusa | PayPal |
|---|---|
| initiatePayment | create order, intent AUTHORIZE or CAPTURE, custom_id = session id |
| updatePayment | patch amount, or a new order if the old one was already approved |
| authorizePayment | authorize order, or capture when auto_capture |
| capturePayment | capture the authorization |
| refundPayment | refund the capture, partial amounts supported |
| cancelPayment | read the order, void its authorization; refused once a capture exists so the session stays for the webhook, unless the capture was refunded in full |
| webhook | signature verified through PayPal, maps to authorized, captured, failed, canceled |
| refund made in PayPal | `PAYMENT.CAPTURE.REFUNDED` records the refund on the Medusa payment through the refund workflow; the provider reads the PayPal refund back and sends nothing. Medusa's refund workflow refuses a cancelled order, so for one the subscriber writes the refund, a credit line and the order's refund line through the payment and order modules, then emits `payment.refunded` |

The refund subscriber needs the plugin in the `plugins` list of medusa-config
(`{ resolve: "@aiteklabs/medusa-plugin-paypal", options: {} }`), not only the
provider under the payment module.

## License

MIT
