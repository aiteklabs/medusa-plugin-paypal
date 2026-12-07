import type { ShipmentCarrier } from "@paypal/paypal-server-sdk"

/**
 * PayPal's carrier code for a tracking page URL (a fulfillment label carries
 * the carrier's own tracking URL). Unknown carriers go
 * as OTHER with the host as the name, PayPal still records the number.
 */
const BY_HOST: [RegExp, string][] = [
  [/dpd\.co\.uk$/, "DPD_UK"],
  [/dpd\./, "DPD"],
  [/royalmail\.com$/, "ROYAL_MAIL"],
  [/parcelforce\.com$/, "PARCELFORCE"],
  [/evri\.com$|hermes/, "HERMESWORLD_UK"],
  [/yodel\.co\.uk$/, "YODEL"],
  [/dhlparcel\.co\.uk$/, "DHLPARCEL_UK"],
  [/dhl\./, "DHL"],
  [/ups\.com$/, "UPS"],
  [/fedex\.com$/, "FEDEX"],
  [/tnt\.com$/, "TNT"],
  [/gls-group\./, "GLS"],
  [/post\.lt$/, "LTU_LIETUVOS"],
  [/omniva\./, "OMNIVA"],
  [/venipak\.com$/, "VENIPAK"],
  [/usps\.com$/, "USPS"],
]

export const paypalCarrier = (trackingUrl: string | null | undefined): { carrier: ShipmentCarrier; carrierNameOther?: string } => {
  let host = ""
  try {
    host = new URL(trackingUrl ?? "").hostname.replace(/^www\./, "")
  } catch {
    /* no usable URL */
  }
  const match = BY_HOST.find(([re]) => re.test(host))
  if (match) return { carrier: match[1] as ShipmentCarrier }
  return { carrier: "OTHER" as ShipmentCarrier, carrierNameOther: host || "Carrier" }
}
