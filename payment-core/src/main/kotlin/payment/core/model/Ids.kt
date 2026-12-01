package payment.core.model

import java.util.UUID

@JvmInline value class TenantId(val value: UUID) { override fun toString() = value.toString() }
@JvmInline value class PaymentId(val value: UUID) { override fun toString() = value.toString() }
@JvmInline value class RefundId(val value: UUID) { override fun toString() = value.toString() }

/**
 * One try against one provider. Its string form is also used as the provider idempotency key
 * (36 chars: fits Square's 45-char limit), so retries of the same attempt are always safe.
 */
@JvmInline value class AttemptId(val value: UUID) {
    val idempotencyKey: String get() = value.toString()
    override fun toString() = value.toString()
}

/** Provider identifier, e.g. "stripe". Open set: new adapters add new ids without touching core. */
@JvmInline value class ProviderId(val value: String) {
    init { require(value.matches(Regex("[a-z][a-z0-9_-]{1,31}"))) { "Invalid provider id: '$value'" } }
    override fun toString() = value
}

/** Generates ids. Default is time-ordered UUIDv7; tests inject deterministic fakes. */
fun interface IdGenerator {
    fun next(): UUID
}
