import { Module } from '@nestjs/common';
import { TEXT_PROVIDER } from './text-provider.js';
import { createTextProvider } from './text-provider.factory.js';

/**
 * Exposes the selected article-text provider to the publisher. `process.env` is read inside the
 * factory, at instantiation time — reading it at module level runs before ConfigModule loads
 * `.env`, and a misspelled `TEXT_PROVIDER` has to fail here rather than write with a fallback.
 */
@Module({
  providers: [{ provide: TEXT_PROVIDER, useFactory: () => createTextProvider(process.env) }],
  exports: [TEXT_PROVIDER],
})
export class TextModule {}
