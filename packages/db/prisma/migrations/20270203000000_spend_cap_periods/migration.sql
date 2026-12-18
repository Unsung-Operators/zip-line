-- Running operator-funded speech spend per organization and billing period (D9 SpendCapStore).
-- charge() is one INSERT ... ON CONFLICT DO UPDATE ... WHERE spent + cost <= cap.
CREATE TABLE spend_cap_periods (
 "organizationId" TEXT NOT NULL,
 period TEXT NOT NULL,
 "spentMicros" BIGINT NOT NULL DEFAULT 0 CHECK ("spentMicros" >= 0),
 "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
 PRIMARY KEY ("organizationId", period)
);
ALTER TABLE spend_cap_periods ENABLE ROW LEVEL SECURITY;
CREATE POLICY spend_cap_periods_system ON spend_cap_periods USING ((SELECT app_rls_bypass()));
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON spend_cap_periods TO rakazo_app;
  END IF;
END $$;
