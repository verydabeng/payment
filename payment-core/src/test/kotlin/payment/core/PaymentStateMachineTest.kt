package payment.core

import io.kotest.matchers.shouldBe
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource
import org.junit.jupiter.params.provider.EnumSource
import payment.core.lifecycle.PaymentStateMachine
import payment.core.model.PaymentStatus

class PaymentStateMachineTest {

    @ParameterizedTest
    @EnumSource(PaymentStatus::class)
    fun `terminal states have no exits and non-terminal states do`(status: PaymentStatus) {
        PaymentStateMachine.allowedFrom(status).isEmpty() shouldBe status.terminal
    }

    @ParameterizedTest(name = "{0} -> {1}: command={2}, snapshot={3}")
    @CsvSource(
        "CREATED, AUTHORIZED, true, true",
        "CREATED, CAPTURED, true, true",
        "UNKNOWN, CAPTURED, true, true",
        "UNKNOWN, VOIDED, true, true",
        "AUTHORIZED, CAPTURED, true, true",
        // capture declined: allowed as a command outcome, but a late AUTHORIZED webhook must not roll back
        "CAPTURE_PENDING, AUTHORIZED, true, false",
        "VOID_PENDING, AUTHORIZED, true, false",
        // out-of-order webhook after capture
        "CAPTURED, AUTHORIZED, false, false",
        "DECLINED, AUTHORIZED, false, false",
        "AUTHORIZED, DECLINED, false, false",
        "PARTIALLY_CAPTURED, CAPTURED, true, true",
    )
    fun `transition table`(from: PaymentStatus, to: PaymentStatus, command: Boolean, snapshot: Boolean) {
        PaymentStateMachine.canTransition(from, to) shouldBe command
        PaymentStateMachine.acceptsSnapshot(from, to) shouldBe snapshot
    }

    @ParameterizedTest
    @CsvSource("CREATED, RCVD", "AUTHORIZED, ACCP", "CAPTURED, ACSC", "DECLINED, RJCT", "VOIDED, CANC", "UNKNOWN, PDNG")
    fun `ISO 20022 status mapping`(status: PaymentStatus, iso: String) {
        status.iso20022.name shouldBe iso
    }
}
