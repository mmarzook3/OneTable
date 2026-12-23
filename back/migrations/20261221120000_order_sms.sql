CREATE TABLE IF NOT EXISTS order_sms (
    tenant_id integer NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    order_id integer NOT NULL REFERENCES "order"(id) ON DELETE CASCADE,
    event varchar(8) NOT NULL CHECK (event IN ('paid','ready')),
    message_id uuid NOT NULL UNIQUE,
    phone_ciphertext text,
    consent_at timestamptz NOT NULL DEFAULT now(),
    state varchar(16) NOT NULL DEFAULT 'waiting',
    attempts integer NOT NULL DEFAULT 0,
    next_check timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, order_id, event)
);
CREATE INDEX IF NOT EXISTS order_sms_due ON order_sms(next_check)
    WHERE state IN ('waiting','sending');
