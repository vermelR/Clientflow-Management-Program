/* The payments seam.

   Payments are recorded by hand today. A processor would implement this
   and hand what it learns to `addPayment`, the same function the manual
   route uses, so an invoice looks identical however it was paid. */

export interface PaymentLinkRequest {
  invoiceId: string;
  invoiceNumber: string;
  amountCents: number;
  currency: string;
  /** Repeating a request with the same key must return the same link. */
  idempotencyKey: string;
}

export interface ReceivedPayment {
  /** The processor's own id: the idempotency key for recording it once. */
  externalRef: string;
  invoiceId: string;
  amountCents: number;
  receivedAt: string;
}

export interface PaymentProvider {
  name: string;
  createLink(req: PaymentLinkRequest): Promise<{ url: string; externalRef: string }>;
  /** Verifies the processor's signature. Null means "not a payment". */
  parseWebhook(rawBody: string, headers: Record<string, string | undefined>): Promise<ReceivedPayment | null>;
}

/** The `addPayment` body for a payment a processor has confirmed. */
export const asManualPayment = (p: ReceivedPayment, providerName: string) => ({
  amount: p.amountCents / 100,
  method: "card" as const,
  received_at: p.receivedAt.slice(0, 10),
  note: `${providerName} ${p.externalRef}`,
});
