package payment.core.model

/** ISO 20022 transaction status codes (ExternalPaymentTransactionStatus1Code subset) for external reporting. */
enum class Iso20022Status(val description: String) {
    RCVD("Received"),
    PDNG("Pending"),
    ACCP("AcceptedCustomerProfile"),
    ACSC("AcceptedSettlementCompleted"),
    RJCT("Rejected"),
    CANC("Cancelled"),
}

/**
 * Canonical payment status. Refunds are tracked as separate entities, not as payment states.
 *
 * [rank] orders states along the lifecycle; asynchronous snapshots (webhooks, polling) may only move a
 * payment forward in rank, which makes out-of-order delivery harmless.
 */
enum class PaymentStatus(val iso20022: Iso20022Status, val rank: Int, val terminal: Boolean) {
    CREATED(Iso20022Status.RCVD, 0, false),
    /** Outcome unknown (timeout / 5xx after send). Resolved only by reconciliation. */
    UNKNOWN(Iso20022Status.PDNG, 0, false),
    REQUIRES_ACTION(Iso20022Status.PDNG, 1, false),
    AUTHORIZED(Iso20022Status.ACCP, 2, false),
    CAPTURE_PENDING(Iso20022Status.PDNG, 3, false),
    VOID_PENDING(Iso20022Status.PDNG, 3, false),
    PARTIALLY_CAPTURED(Iso20022Status.ACSC, 4, false),
    CAPTURED(Iso20022Status.ACSC, 5, true),
    VOIDED(Iso20022Status.CANC, 5, true),
    EXPIRED(Iso20022Status.CANC, 5, true),
    DECLINED(Iso20022Status.RJCT, 5, true),
    FAILED(Iso20022Status.RJCT, 5, true),
    ;

    val isCaptured: Boolean get() = this == CAPTURED || this == PARTIALLY_CAPTURED
}
