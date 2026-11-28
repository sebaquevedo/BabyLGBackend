import { Module } from '@nestjs/common';
import { IMAGE_PROVIDER } from './image-provider.js';
import { createImageProvider } from './image-provider.factory.js';

/**
 * Exposes the selected image provider to whoever generates content (the publisher slice next).
 * `process.env` is read inside the factory, at instantiation time — reading it at module level
 * runs before ConfigModule loads `.env` and would silently use the defaults.
 */
@Module({
  providers: [{ provide: IMAGE_PROVIDER, useFactory: () => createImageProvider(process.env) }],
  exports: [IMAGE_PROVIDER],
})
export class MediaModule {}
