-- 006_business_license_id.sql
-- Store the Medkit-signed licensing business_id on businesses so authorized
-- secondary PCs resolve the shop's licensing identity upon Cloud authentication.

ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS license_business_id TEXT;
