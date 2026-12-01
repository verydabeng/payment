package payment.core.model

/**
 * How the customer pays. We never handle raw PANs (keeps the skeleton out of PCI SAQ D scope);
 * instruments are tokens produced client-side by a provider SDK, or test tokens in sandbox.
 */
sealed interface PaymentInstrument {
    /** Token bound to one provider (Stripe pm_…, Checkout.com tok_…, Square cnon:…). Pins routing to that provider. */
    data class ProviderToken(val provider: ProviderId, val token: String) : PaymentInstrument {
        override fun toString() = "ProviderToken($provider, ${token.take(8)}…)"
    }

    /** Network token / vault reference usable across providers (future: card vault, network tokens). */
    data class VaultedCard(val vaultRef: String) : PaymentInstrument
}

enum class CaptureMode {
    /** Authorise only; capture later (ISO 20022 Authorisation then Completion). */
    MANUAL,
    /** Authorise and capture in one step (sale). */
    AUTOMATIC,
}
