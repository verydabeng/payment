package payment.core.model

import java.math.BigDecimal
import java.util.Currency

/** ISO 4217 alphabetic currency code, always uppercase, with its minor-unit exponent. */
@JvmInline
value class CurrencyCode private constructor(val code: String) {
    /** ISO 4217 minor units (USD=2, JPY=0, KWD=3). */
    val minorUnits: Int get() = Currency.getInstance(code).defaultFractionDigits.coerceAtLeast(0)

    override fun toString(): String = code

    companion object {
        fun of(code: String): CurrencyCode {
            val upper = code.trim().uppercase()
            require(upper.length == 3) { "Currency must be a 3-letter ISO 4217 code: '$code'" }
            runCatching { Currency.getInstance(upper) }
                .getOrElse { throw IllegalArgumentException("Unknown ISO 4217 currency: '$code'") }
            return CurrencyCode(upper)
        }
    }
}

/**
 * Canonical money: integer amount in the currency's minor unit (ISO 4217 exponent).
 * Never floating point. Adapters translate to provider envelopes and casing.
 */
data class Money(val amountMinor: Long, val currency: CurrencyCode) : Comparable<Money> {
    init {
        require(amountMinor >= 0) { "Money cannot be negative: $amountMinor" }
    }

    operator fun plus(other: Money): Money = sameCurrency(other).let { copy(amountMinor = Math.addExact(amountMinor, other.amountMinor)) }

    operator fun minus(other: Money): Money = sameCurrency(other).let {
        require(amountMinor >= other.amountMinor) { "Result would be negative: $this - $other" }
        copy(amountMinor = amountMinor - other.amountMinor)
    }

    override fun compareTo(other: Money): Int = sameCurrency(other).let { amountMinor.compareTo(other.amountMinor) }

    val isZero: Boolean get() = amountMinor == 0L

    /** Major-unit decimal, for display only. */
    fun toDecimal(): BigDecimal = BigDecimal.valueOf(amountMinor, currency.minorUnits)

    override fun toString(): String = "${toDecimal().toPlainString()} $currency"

    private fun sameCurrency(other: Money) =
        require(currency == other.currency) { "Currency mismatch: $currency vs ${other.currency}" }

    companion object {
        fun of(amountMinor: Long, currency: String) = Money(amountMinor, CurrencyCode.of(currency))
        fun zero(currency: CurrencyCode) = Money(0, currency)

        /** Parse a major-unit decimal ("12.34") strictly: rejects more decimals than ISO 4217 allows. */
        fun ofMajor(amount: BigDecimal, currency: String): Money {
            val ccy = CurrencyCode.of(currency)
            require(amount.stripTrailingZeros().scale() <= ccy.minorUnits) {
                "$currency allows at most ${ccy.minorUnits} decimals: $amount"
            }
            return Money(amount.movePointRight(ccy.minorUnits).longValueExact(), ccy)
        }
    }
}
