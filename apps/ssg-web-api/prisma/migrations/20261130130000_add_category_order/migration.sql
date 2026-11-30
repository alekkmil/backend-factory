CREATE TABLE "CategoryOrder" (
  "category" VARCHAR(80) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "CategoryOrder_pkey" PRIMARY KEY ("category"),
  CONSTRAINT "CategoryOrder_version_check" CHECK ("version" >= 0)
);

CREATE TABLE "CategoryOrderItem" (
  "category" VARCHAR(80) NOT NULL,
  "productId" UUID NOT NULL,
  "sortOrder" INTEGER NOT NULL,
  CONSTRAINT "CategoryOrderItem_pkey" PRIMARY KEY ("category", "productId"),
  CONSTRAINT "CategoryOrderItem_sort_check" CHECK ("sortOrder" >= 0),
  CONSTRAINT "CategoryOrderItem_category_fkey" FOREIGN KEY ("category")
    REFERENCES "CategoryOrder"("category") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CategoryOrderItem_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CategoryOrderItem_category_sortOrder_key" ON "CategoryOrderItem"("category", "sortOrder");
CREATE INDEX "CategoryOrderItem_productId_idx" ON "CategoryOrderItem"("productId");
