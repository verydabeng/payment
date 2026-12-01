package payment.core

import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.shouldBe
import io.kotest.matchers.types.shouldBeInstanceOf
import org.junit.jupiter.api.Test
import payment.core.lifecycle.IllegalTransitionException
import payment.core.lifecycle.Payment
import payment.core.lifecycle.SnapshotResult
import payment.core.model.*
import java.time.Instant
import java.util.UUID

class PaymentTest {
    private val now = Instant.parse("2026-12-01T00:00:00Z")
    private val usd = CurrencyCode.of("USD")
    private val stripe = ProviderId("stripe")
    private val caps = ProviderCapabilities(currencies = setOf(usd), partialCapture = true)
    private val noPartial = caps.copy(partialCapture = false, multiplePartialRefunds = false)

    private fun newPayment(amount: Long = 1000) = Payment.create(
        PaymentId(UUID.randomUUID()), TenantId(UUID.randomUUID()), "order-1", Money(amount, usd), CaptureMode.MANUAL, now,
    ).pinTo(stripe, now)

    private fun authorized() = newPayment().authorized("pi_1", now = now)

    @Test
    fun `happy path authorise then full capture`() {
        val p = authorized()
        val amount = p.validateCapture(null, caps)
        val captured = p.captured(amount, now)
        captured.status shouldBe PaymentStatus.CAPTURED
        captured.capturedAmount shouldBe Money(1000, usd)
    }

    @Test
    fun `partial capture then remainder`() {
        val p = authorized().captured(Money(400, usd), now)
        p.status shouldBe PaymentStatus.PARTIALLY_CAPTURED
        val rest = p.validateCapture(null, caps)
        rest shouldBe Money(600, usd)
        p.captured(rest, now).status shouldBe PaymentStatus.CAPTURED
    }

    @Test
    fun `capture beyond authorized is rejected`() {
        shouldThrow<IllegalArgumentException> { authorized().validateCapture(Money(1001, usd), caps) }
    }

    @Test
    fun `partial capture refused when provider lacks capability (Square)`() {
        shouldThrow<IllegalArgumentException> { authorized().validateCapture(Money(500, usd), noPartial) }
        authorized().validateCapture(Money(1000, usd), noPartial) shouldBe Money(1000, usd)
    }

    @Test
    fun `async capture declined rolls back to AUTHORIZED`() {
        val pending = authorized().capturePending(now)
        pending.captureDeclined(now).status shouldBe PaymentStatus.AUTHORIZED
    }

    @Test
    fun `declined payment cannot be captured`() {
        val declined = newPayment().declined(DeclineReason.INSUFFICIENT_FUNDS, now)
        declined.declineReason?.iso8583 shouldBe "51"
        shouldThrow<IllegalStateException> { declined.validateCapture(null, caps) }
        shouldThrow<IllegalTransitionException> { declined.authorized("pi_1", now = now) }
    }

    @Test
    fun `refunds cannot exceed captured, pending refunds count`() {
        val p = authorized().captured(Money(1000, usd), now)
        val r1 = Refund(RefundId(UUID.randomUUID()), p.id, Money(700, usd), RefundStatus.PENDING, createdAt = now)
        val withR1 = p.withRefund(r1, now)
        withR1.refundableAmount shouldBe Money(300, usd)
        shouldThrow<IllegalArgumentException> { withR1.validateRefund(Money(301, usd), caps) }
        // a failed refund frees the balance again
        withR1.withRefund(r1.copy(status = RefundStatus.FAILED), now).refundableAmount shouldBe Money(1000, usd)
    }

    @Test
    fun `single-refund providers reject a second refund`() {
        val base = authorized().captured(Money(1000, usd), now)
        val first = base.withRefund(Refund(RefundId(UUID.randomUUID()), base.id, Money(100, usd), RefundStatus.SUCCEEDED, createdAt = now), now)
        first.validateRefund(Money(100, usd), caps) shouldBe Money(100, usd)
        shouldThrow<IllegalArgumentException> { first.validateRefund(Money(100, usd), noPartial) }
    }

    @Test
    fun `out-of-order webhook is ignored`() {
        val captured = authorized().captured(Money(1000, usd), now)
        val lateAuth = ProviderSnapshot("pi_1", PaymentStatus.AUTHORIZED, Money(1000, usd), null)
        captured.applySnapshot(lateAuth, now).shouldBeInstanceOf<SnapshotResult.Ignored>()
    }

    @Test
    fun `duplicate webhook is a no-op, newer one applies`() {
        val p = authorized()
        p.applySnapshot(ProviderSnapshot("pi_1", PaymentStatus.AUTHORIZED, Money(1000, usd), null), now)
            .shouldBeInstanceOf<SnapshotResult.Ignored>()
        val applied = p.applySnapshot(ProviderSnapshot("pi_1", PaymentStatus.CAPTURED, Money(1000, usd), Money(1000, usd)), now)
        applied.shouldBeInstanceOf<SnapshotResult.Applied>().payment.status shouldBe PaymentStatus.CAPTURED
    }

    @Test
    fun `stale provider version is ignored`() {
        val p = authorized().copy(lastProviderVersion = 5)
        p.applySnapshot(ProviderSnapshot("pi_1", PaymentStatus.CAPTURED, null, Money(1000, usd), providerVersion = 4), now)
            .shouldBeInstanceOf<SnapshotResult.Ignored>()
    }

    @Test
    fun `ambiguous create resolved by reconciliation`() {
        val unknown = newPayment().unknown(now)
        val resolved = unknown.applySnapshot(ProviderSnapshot("pi_9", PaymentStatus.AUTHORIZED, Money(1000, usd), null), now)
        resolved.shouldBeInstanceOf<SnapshotResult.Applied>().payment.providerRef shouldBe "pi_9"
    }

    @Test
    fun `failover only on definitely-not-executed outcomes`() {
        Outcome.Retryable(true, null, null).allowsFailover shouldBe true
        Outcome.Rejected(RejectionType.AUTHENTICATION, null, null).allowsFailover shouldBe true
        Outcome.Ambiguous("timeout").allowsFailover shouldBe false
        Outcome.Declined(DeclineReason.GENERIC, DeclineKind.SOFT, null).allowsFailover shouldBe false
        Outcome.Rejected(RejectionType.INVALID_REQUEST, null, null).allowsFailover shouldBe false
    }
}
