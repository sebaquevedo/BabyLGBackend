-- AlterTable
ALTER TABLE "articles" ADD COLUMN     "heroMediaAssetId" TEXT,
ADD COLUMN     "heroMediaId" INTEGER;

-- AlterTable
ALTER TABLE "assets" ADD COLUMN     "storageKey" TEXT;
