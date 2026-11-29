import { TextProviderError, type TextProvider } from './text-provider.js';
import { FakeTextProvider } from './providers/fake.provider.js';
import { GlmTextProvider } from './providers/glm.provider.js';

type Env = Record<string, string | undefined>;

/**
 * `TEXT_PROVIDER` decides who writes the article: `glm` (production, the default) or `fake` (tests
 * and offline work). A misspelled value throws instead of falling back — a draft written by the
 * wrong provider is invisible in the output, while a boot that names the bad value is not.
 */
export function createTextProvider(env: Env = process.env): TextProvider {
  const configured = (env.TEXT_PROVIDER ?? 'glm').trim().toLowerCase();

  switch (configured) {
    case 'glm':
      return new GlmTextProvider({ env });
    case 'fake':
      return new FakeTextProvider();
    default:
      throw new TextProviderError(
        'text_provider_misconfigured',
        `TEXT_PROVIDER=${configured} is not a known provider (glm | fake)`,
      );
  }
}
