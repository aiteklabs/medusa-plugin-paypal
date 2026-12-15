import type { MedusaContainer } from "@medusajs/framework/types"
import { ChangeActionType, ContainerRegistrationKeys, MedusaError, Modules, OrderChangeType, PaymentEvents } from "@medusajs/framework/utils"

type Input = { order_id: string; payment_id: string; amount: number; currency_code: string; idempotency_key: string; note: string }

/**
 * Records a refund on the payment of a cancelled order.
 *
 * Medusa's refund workflow refuses a cancelled order at its credit line step:
 * before 2.24 after the refund was on the payment (an error, no line on the
 * order, no refund email), from 2.24 before anything is written. A shop that
 * cancels an order first and refunds afterwards at the provider needs that
 * refund recorded, so this writes what the workflow writes, through the
 * modules: the refund on the payment, the credit line and the refund line on
 * the order, then the `payment.refunded` event.
 *
 * Each step looks for what an earlier try wrote, so a second run only adds
 * what is missing. The order is locked meanwhile, under the key Medusa's own
 * refund workflow uses.
 */
export async function recordRefundOnCancelledOrder(container: MedusaContainer, input: Input): Promise<void> {
  const payments = container.resolve(Modules.PAYMENT)
  const orders = container.resolve(Modules.ORDER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  await container.resolve(Modules.LOCKING).execute(
    input.order_id,
    async () => {
      const {
        data: [order],
      } = await query.graph({ entity: "order", fields: ["id", "summary.pending_difference", "credit_lines.reference", "credit_lines.reference_id"], filters: { id: input.order_id } })
      // What the order already owes the customer needs no credit line, as in the workflow.
      const owed = Math.max(-Number(order?.summary?.pending_difference ?? 0), 0)

      const payment = await payments.refundPayment({ payment_id: input.payment_id, amount: input.amount, idempotency_key: input.idempotency_key, note: input.note })
      const refund = (payment.refunds ?? []).find((r) => (r as { idempotency_key?: string | null }).idempotency_key === input.idempotency_key)
      if (!refund) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `Refund ${input.idempotency_key} is not on payment ${input.payment_id}`)

      const credited = (order?.credit_lines ?? []).some((l) => l?.reference === "refund" && l.reference_id === refund.id)
      const credit = Math.max(input.amount - owed, 0)
      if (!credited && credit > 0) {
        const change = await orders.createOrderChange({
          order_id: input.order_id,
          change_type: OrderChangeType.CREDIT_LINE,
          actions: [{ order_id: input.order_id, action: ChangeActionType.CREDIT_LINE_ADD, reference: "refund", reference_id: refund.id, amount: credit }],
        })
        await orders.confirmOrderChange(change.id)
      }

      // The refund line goes last: the webhook subscriber reads it as "this refund is fully recorded".
      const lines = await orders.listOrderTransactions({ order_id: input.order_id, reference: "refund", reference_id: refund.id }, { select: ["id"] })
      if (!lines.length) {
        await orders.addOrderTransactions({ order_id: input.order_id, amount: -input.amount, currency_code: input.currency_code, reference: "refund", reference_id: refund.id })
      }
    },
    { timeout: 30 }
  )

  await container.resolve(Modules.EVENT_BUS).emit({ name: PaymentEvents.REFUNDED, data: { id: input.payment_id } })
}
