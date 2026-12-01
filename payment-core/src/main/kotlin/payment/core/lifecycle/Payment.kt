package payment.core.lifecycle

import payment.core.model.*
import java.time.Instant

/**
 * Payment aggregate: canonical state + invariants. Pure and immutable; every operation returns a new
 * instance. Persistence and provider calls live outside (app / adapters).
 *
 * Invariants:
 *  - captured <= authorized, refunded(succeeded+pending) <= captured
 *  - status changes only through [PaymentStateMachine]
 *  - the payment is pinned to one provider once an attempt may have reached it
 */
data class Payment(
    val id: PaymentId,
    val tenantId: TenantId,
    val merchantReference: String,
    val amount: Money,
    val captureMode: CaptureMode,
    val status: PaymentStatus,
    val provider: ProviderId? = null,
    val providerRef: String? = null,
    val authorizedAmount: Money,
    val capturedAmount: Money,
    val refunds: List<Refund> = emptyList(),
    val declineReason: DeclineReason? = null,
    val pendingAction: CustomerAction? = null,
    val lastProviderVersion: Long? = null,
    val createdAt: Instant,
    val updatedAt: Instant,
) {
    val currency: CurrencyCode get() = amount.currency

    /** Succeeded + in-flight refunds both count against the refundable balance (prevents over-refund races). */
    val refundedAmount: Money
        get() = refunds.filter { it.status != RefundStatus.FAILED }
            .fold(Money.zero(currency)) { acc, r -> acc + r.amount }

    val refundableAmount: Money get() = capturedAmount - refundedAmount

    // ---- command-side transitions -------------------------------------------------------------

    fun pinTo(provider: ProviderId, now: Instant): Payment {
        check(this.provider == null || this.provider == provider) { "Payment $id already pinned to ${this.provider}" }
        return copy(provider = provider, updatedAt = now)
    }

    fun authorized(providerRef: String, amount: Money = this.amount, now: Instant): Payment =
        moveTo(PaymentStatus.AUTHORIZED, now).copy(providerRef = providerRef, authorizedAmount = amount, pendingAction = null)

    fun capturedOnAuth(providerRef: String, now: Instant): Payment =
        moveTo(PaymentStatus.CAPTURED, now).copy(providerRef = providerRef, authorizedAmount = amount, capturedAmount = amount, pendingAction = null)

    fun requiresAction(providerRef: String, action: CustomerAction, now: Instant): Payment =
        moveTo(PaymentStatus.REQUIRES_ACTION, now).copy(providerRef = providerRef, pendingAction = action)

    fun declined(reason: DeclineReason, now: Instant): Payment =
        moveTo(PaymentStatus.DECLINED, now).copy(declineReason = reason, pendingAction = null)

    fun failed(now: Instant): Payment = moveTo(PaymentStatus.FAILED, now)

    fun unknown(now: Instant): Payment = moveTo(PaymentStatus.UNKNOWN, now)

    /** Validates a capture request against invariants and capabilities before calling the provider. */
    fun validateCapture(requested: Money?, capabilities: ProviderCapabilities): Money {
        check(status == PaymentStatus.AUTHORIZED || status == PaymentStatus.PARTIALLY_CAPTURED) { "Cannot capture in status $status" }
        val toCapture = requested ?: (authorizedAmount - capturedAmount)
        require(!toCapture.isZero) { "Capture amount must be positive" }
        require(capturedAmount + toCapture <= authorizedAmount) { "Capture $toCapture exceeds remaining authorized ${authorizedAmount - capturedAmount}" }
        val isPartial = capturedAmount + toCapture < authorizedAmount
        require(!isPartial || capabilities.partialCapture) { "Provider $provider does not support partial capture" }
        return toCapture
    }

    fun capturePending(now: Instant): Payment = moveTo(PaymentStatus.CAPTURE_PENDING, now)

    fun captured(amount: Money, now: Instant): Payment {
        val total = capturedAmount + amount
        require(total <= authorizedAmount) { "Captured $total exceeds authorized $authorizedAmount" }
        val next = if (total == authorizedAmount) PaymentStatus.CAPTURED else PaymentStatus.PARTIALLY_CAPTURED
        return moveTo(next, now).copy(capturedAmount = total)
    }

    /** Capture was declined by the provider: back to AUTHORIZED (command-only rollback edge). */
    fun captureDeclined(now: Instant): Payment =
        moveTo(if (capturedAmount.isZero) PaymentStatus.AUTHORIZED else PaymentStatus.PARTIALLY_CAPTURED, now)

    fun validateVoid() = check(status == PaymentStatus.AUTHORIZED) { "Cannot void in status $status" }

    fun voidPending(now: Instant): Payment = moveTo(PaymentStatus.VOID_PENDING, now)

    fun voided(now: Instant): Payment = moveTo(PaymentStatus.VOIDED, now)

    fun voidDeclined(now: Instant): Payment = moveTo(PaymentStatus.AUTHORIZED, now)

    // ---- refunds ---------------------------------------------------------------------------------

    fun validateRefund(requested: Money?, capabilities: ProviderCapabilities): Money {
        check(status.isCaptured) { "Cannot refund in status $status" }
        val amount = requested ?: refundableAmount
        require(!amount.isZero) { "Nothing to refund" }
        require(amount <= refundableAmount) { "Refund $amount exceeds refundable $refundableAmount" }
        require(capabilities.multiplePartialRefunds || refunds.none { it.status != RefundStatus.FAILED }) {
            "Provider $provider supports only one refund per payment"
        }
        return amount
    }

    fun withRefund(refund: Refund, now: Instant): Payment {
        require(refund.paymentId == id)
        val others = refunds.filterNot { it.id == refund.id }
        return copy(refunds = others + refund, updatedAt = now)
    }

    // ---- async reconciliation --------------------------------------------------------------------

    /**
     * Apply a provider snapshot (webhook or poll). Returns [SnapshotResult.Applied] with the new payment,
     * or [SnapshotResult.Ignored] when the snapshot is stale / duplicate / out of order.
     */
    fun applySnapshot(snapshot: ProviderSnapshot, now: Instant): SnapshotResult {
        if (providerRef != null && snapshot.providerRef != providerRef) return SnapshotResult.Ignored("different providerRef")
        if (lastProviderVersion != null && snapshot.providerVersion != null && snapshot.providerVersion <= lastProviderVersion) {
            return SnapshotResult.Ignored("stale version ${snapshot.providerVersion} <= $lastProviderVersion")
        }
        val sameStatus = snapshot.status == status
        if (!sameStatus && !PaymentStateMachine.acceptsSnapshot(status, snapshot.status)) {
            return SnapshotResult.Ignored("out-of-order $status -> ${snapshot.status}")
        }
        val captured = maxOf(capturedAmount, snapshot.capturedAmount ?: capturedAmount)
        val authorized = maxOf(authorizedAmount, snapshot.authorizedAmount ?: authorizedAmount)
        if (sameStatus && captured == capturedAmount && authorized == authorizedAmount) {
            return SnapshotResult.Ignored("no change")
        }
        return SnapshotResult.Applied(
            copy(
                status = snapshot.status,
                providerRef = snapshot.providerRef,
                authorizedAmount = authorized,
                capturedAmount = captured,
                pendingAction = if (snapshot.status == PaymentStatus.REQUIRES_ACTION) snapshot.action ?: pendingAction else null,
                lastProviderVersion = snapshot.providerVersion ?: lastProviderVersion,
                updatedAt = now,
            ),
        )
    }

    private fun moveTo(next: PaymentStatus, now: Instant): Payment {
        if (!PaymentStateMachine.canTransition(status, next)) throw IllegalTransitionException(status, next)
        return copy(status = next, updatedAt = now)
    }

    companion object {
        fun create(
            id: PaymentId,
            tenantId: TenantId,
            merchantReference: String,
            amount: Money,
            captureMode: CaptureMode,
            now: Instant,
        ): Payment {
            require(merchantReference.isNotBlank() && merchantReference.length <= 64) { "merchantReference must be 1-64 chars" }
            require(!amount.isZero) { "Amount must be positive" }
            return Payment(
                id = id, tenantId = tenantId, merchantReference = merchantReference, amount = amount,
                captureMode = captureMode, status = PaymentStatus.CREATED,
                authorizedAmount = Money.zero(amount.currency), capturedAmount = Money.zero(amount.currency),
                createdAt = now, updatedAt = now,
            )
        }
    }
}

sealed interface SnapshotResult {
    data class Applied(val payment: Payment) : SnapshotResult
    data class Ignored(val reason: String) : SnapshotResult
}
