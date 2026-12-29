-- Additive product classification. Existing rows stay NULL (unclassified).
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "product" TEXT;
ALTER TABLE "quote_requests" ADD COLUMN IF NOT EXISTS "product" TEXT;

CREATE INDEX IF NOT EXISTS "projects_product_idx" ON "projects"("product");
CREATE INDEX IF NOT EXISTS "quote_requests_product_idx" ON "quote_requests"("product");
