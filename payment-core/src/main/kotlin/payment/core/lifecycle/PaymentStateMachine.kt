package payment.core.lifecycle

import payment.core.model.PaymentStatus
import payment.core.model.PaymentStatus.*

/**
 * The single source of truth for which status changes are legal.
 *
 * Two kinds of transitions:
 *  - **Command outcomes** ([canTransition]): results of our own synchronous calls. May include
 *    "rollback" edges such as CAPTURE_PENDING -> AUTHORIZED when a capture is declined.
 *  - **Snapshots** ([acceptsSnapshot]): asynchronous provider state (webhooks / polling). These must
 *    be legal *and* never decrease rank, so a late "authorized" webhook can't undo a capture.
 */
object PaymentStateMachine {

    private val edges: Map<PaymentStatus, Set<PaymentStatus>> = mapOf(
        CREATED to setOf(REQUIRES_ACTION, AUTHORIZED, CAPTURED, DECLINED, FAILED, UNKNOWN),
        UNKNOWN to setOf(REQUIRES_ACTION, AUTHORIZED, CAPTURED, DECLINED, FAILED, VOIDED),
        REQUIRES_ACTION to setOf(AUTHORIZED, CAPTURED, DECLINED, FAILED, EXPIRED),
        AUTHORIZED to setOf(CAPTURE_PENDING, PARTIALLY_CAPTURED, CAPTURED, VOID_PENDING, VOIDED, EXPIRED),
        CAPTURE_PENDING to setOf(PARTIALLY_CAPTURED, CAPTURED, AUTHORIZED),
        VOID_PENDING to setOf(VOIDED, AUTHORIZED),
        PARTIALLY_CAPTURED to setOf(CAPTURE_PENDING, PARTIALLY_CAPTURED, CAPTURED),
        CAPTURED to emptySet(),
        VOIDED to emptySet(),
        EXPIRED to emptySet(),
        DECLINED to emptySet(),
        FAILED to emptySet(),
    )

    init {
        check(edges.keys == PaymentStatus.entries.toSet()) { "Every status needs an edge entry" }
    }

    fun allowedFrom(from: PaymentStatus): Set<PaymentStatus> = edges.getValue(from)

    fun canTransition(from: PaymentStatus, to: PaymentStatus): Boolean = to in edges.getValue(from)

    fun acceptsSnapshot(from: PaymentStatus, to: PaymentStatus): Boolean =
        canTransition(from, to) && to.rank >= from.rank
}

class IllegalTransitionException(val from: PaymentStatus, val to: PaymentStatus) :
    IllegalStateException("Illegal payment transition $from -> $to")
