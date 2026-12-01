package payment.core.model

import java.time.Instant

enum class RefundStatus(val terminal: Boolean) { PENDING(false), SUCCEEDED(true), FAILED(true) }

data class Refund(
    val id: RefundId,
    val paymentId: PaymentId,
    val amount: Money,
    val status: RefundStatus,
    val providerRefundRef: String? = null,
    val reason: String? = null,
    val createdAt: Instant,
)
