-- Baseline: tenancy root (ADR 0002). Every tenant-owned table references tenants(id).
CREATE TABLE tenants (
    id          UUID PRIMARY KEY,
    slug        VARCHAR(64)  NOT NULL UNIQUE,
    name        VARCHAR(200) NOT NULL,
    status      VARCHAR(16)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Append-only audit trail for admin/security actions (ADR 0003). Never stores secret values.
CREATE TABLE audit_log (
    id          BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
    tenant_id   UUID         REFERENCES tenants(id),
    actor       VARCHAR(200) NOT NULL,
    action      VARCHAR(100) NOT NULL,
    target      VARCHAR(200) NOT NULL,
    details     JSONB        NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_tenant_time_idx ON audit_log (tenant_id, occurred_at DESC);
