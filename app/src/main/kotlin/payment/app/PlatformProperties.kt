package payment.app

import org.springframework.boot.context.properties.ConfigurationProperties

/**
 * White-label surface (ADR 0002): everything brand-specific comes from config, never from code.
 */
@ConfigurationProperties(prefix = "platform")
data class PlatformProperties(
    /** Human-readable product name shown in API errors / docs. */
    val name: String = "Payment Platform",
    /** Prefix for issued API keys, e.g. "pk" -> pk_test_<id>_<secret>. */
    val apiKeyPrefix: String = "pk",
    /** Header name used when signing outbound merchant webhooks. */
    val webhookSignatureHeader: String = "Payment-Signature",
    /** Public base URL (used for provider webhook URLs, e.g. Square signature binding). */
    val publicBaseUrl: String = "http://localhost:8080",
)
