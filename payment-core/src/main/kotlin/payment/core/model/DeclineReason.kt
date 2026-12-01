package payment.core.model

/**
 * Canonical decline reasons, each anchored to an ISO 8583 response code so that every provider's
 * vocabulary (Stripe decline_code, Checkout.com 2xxxx/3xxxx, Square error code) maps onto one standard.
 */
enum class DeclineReason(val iso8583: String, val description: String) {
    DO_NOT_HONOR("05", "Do not honour"),
    INSUFFICIENT_FUNDS("51", "Insufficient funds"),
    EXPIRED_CARD("54", "Expired card"),
    INCORRECT_CVC("N7", "CVV2 failure"),
    INCORRECT_ADDRESS("05", "Address verification failed"),
    CARD_NOT_SUPPORTED("57", "Transaction not permitted to cardholder"),
    FRAUD_SUSPECTED("59", "Suspected fraud"),
    LIMIT_EXCEEDED("61", "Exceeds withdrawal amount limit"),
    AUTHENTICATION_REQUIRED("1A", "Additional customer authentication required"),
    ISSUER_UNAVAILABLE("91", "Issuer or switch inoperative"),
    GENERIC("05", "Declined"),
}

/** Soft declines may succeed on a later customer retry; hard declines will not without a change. */
enum class DeclineKind { SOFT, HARD }
