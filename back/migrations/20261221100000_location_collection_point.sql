ALTER TABLE tenant_location ADD COLUMN IF NOT EXISTS collection_point VARCHAR(16)
    CHECK (collection_point IN ('reception', 'bar'));
