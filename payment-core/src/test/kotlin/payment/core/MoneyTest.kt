package payment.core

import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import payment.core.model.CurrencyCode
import payment.core.model.Money
import java.math.BigDecimal

class MoneyTest {
    @Test
    fun `ISO 4217 minor units`() {
        CurrencyCode.of("usd").minorUnits shouldBe 2
        CurrencyCode.of("JPY").minorUnits shouldBe 0
        CurrencyCode.of("KWD").minorUnits shouldBe 3
    }

    @Test
    fun `currency is normalised to uppercase and validated`() {
        CurrencyCode.of(" sgd ").code shouldBe "SGD"
        shouldThrow<IllegalArgumentException> { CurrencyCode.of("XYZ") }
        shouldThrow<IllegalArgumentException> { CurrencyCode.of("US") }
    }

    @Test
    fun `major unit parsing respects exponent`() {
        Money.ofMajor(BigDecimal("12.34"), "USD").amountMinor shouldBe 1234
        Money.ofMajor(BigDecimal("500"), "JPY").amountMinor shouldBe 500
        shouldThrow<IllegalArgumentException> { Money.ofMajor(BigDecimal("1.5"), "JPY") }
        shouldThrow<IllegalArgumentException> { Money.ofMajor(BigDecimal("1.234"), "USD") }
    }

    @Test
    fun `arithmetic refuses mixed currencies and negatives`() {
        (Money.of(100, "USD") + Money.of(50, "USD")).amountMinor shouldBe 150
        shouldThrow<IllegalArgumentException> { Money.of(100, "USD") + Money.of(1, "EUR") }
        shouldThrow<IllegalArgumentException> { Money.of(1, "USD") - Money.of(2, "USD") }
        shouldThrow<IllegalArgumentException> { Money.of(-1, "USD") }
    }

    @Test
    fun `display uses major units`() {
        Money.of(1234, "USD").toString() shouldBe "12.34 USD"
        Money.of(1234, "KWD").toString() shouldBe "1.234 KWD"
    }
}
