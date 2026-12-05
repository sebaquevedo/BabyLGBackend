-- AddForeignKey
ALTER TABLE "articles" ADD CONSTRAINT "articles_heroAssetId_fkey" FOREIGN KEY ("heroAssetId") REFERENCES "assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
