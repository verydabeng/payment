package payment.core.model

import java.time.Instant

/** What a provider (or a specific provider account) can do. Routing and validation read this; nothing branches on provider name. */
data class ProviderCapabilities(
    val currencies: Set<CurrencyCode>,
    val partialCapture: Boolean,
    val multiplePartialRefunds: Boolean = true,
    /** Capture/void/refund answer "accepted" and finish via webhook (e.g. Checkout.com). */
    val asyncPostAuthOperations: Boolean = false,
    /** Can void a payment knowing only the idempotency key (e.g. Square) – resolves ambiguous creates. */
    val voidByIdempotencyKey: Boolean = false,
    val threeDs: Boolean = true,
)

/**
 * Provider's view of a payment, already translated into canonical terms by the adapter.
 * [providerVersion]/[providerUpdatedAt] are optional tie-breakers for out-of-order events.
 */
data class ProviderSnapshot(
    val providerRef: String,
    val status: PaymentStatus,
    val authorizedAmount: Money?,
    val capturedAmount: Money?,
    val refundedAmount: Money? = null,
    val providerVersion: Long? = null,
    val providerUpdatedAt: Instant? = null,
    val action: CustomerAction? = null,
    val raw: Map<String, String> = emptyMap(),
)

/** Something the customer must do (3DS redirect etc.). Opaque details stay in [data]. */
data class CustomerAction(val type: Type, val redirectUrl: String?, val data: Map<String, String> = emptyMap()) {
    enum class Type { REDIRECT, SDK_CHALLENGE }
}

/** Canonical webhook event: state-based, not name-based (see ADR 0001). */
data class CanonicalEvent(
    val provider: ProviderId,
    val providerEventId: String,
    val occurredAt: Instant?,
    val payment: ProviderSnapshot? = null,
    val refund: RefundSnapshot? = null,
)

data class RefundSnapshot(
    val providerRefundRef: String,
    val providerPaymentRef: String,
    val status: RefundStatus,
    val amount: Money,
)

/**
 * Classification of every provider call. The orchestrator's retry/failover rules depend only on this.
 */
sealed interface Outcome<out T> {
    /** Done; [value] is the resulting state. */
    data class Success<T>(val value: T) : Outcome<T>
    /** Accepted, final result will arrive asynchronously (webhook/poll). */
    data class Pending<T>(val value: T) : Outcome<T>
    /** Customer must act (3DS). */
    data class ActionRequired<T>(val value: T, val action: CustomerAction) : Outcome<T>
    /** Issuer/provider said no. Never fail over (would look like card testing / double attempt). */
    data class Declined(val reason: DeclineReason, val kind: DeclineKind, val providerCode: String?, val message: String? = null) : Outcome<Nothing>
    /** Our request was wrong or not allowed (validation, auth, config). Definitely no side effect. */
    data class Rejected(val type: RejectionType, val providerCode: String?, val message: String?) : Outcome<Nothing>
    /** Definitely not executed (429 / 503-before-processing / connect refused). Safe to retry, safe to fail over. */
    data class Retryable(val rateLimited: Boolean, val retryAfterMillis: Long?, val message: String?) : Outcome<Nothing>
    /** May or may not have happened (timeout after send, 5xx). Never fail over; reconcile. */
    data class Ambiguous(val message: String?, val cause: Throwable? = null) : Outcome<Nothing>
}

enum class RejectionType { INVALID_REQUEST, AUTHENTICATION, PERMISSION, CONFIGURATION, NOT_FOUND, CONFLICT }

/** True when it is provably safe to try a *different* provider for the same payment. */
val Outcome<*>.allowsFailover: Boolean
    get() = this is Outcome.Retryable ||
        (this is Outcome.Rejected && type in setOf(RejectionType.AUTHENTICATION, RejectionType.PERMISSION, RejectionType.CONFIGURATION))
