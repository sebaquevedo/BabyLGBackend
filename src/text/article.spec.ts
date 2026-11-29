import { describe, expect, it } from 'vitest';
import {
  ArticleValidationError,
  validateArticle,
  type ArticleDraft,
  type ArticleValidationOptions,
  type ArticleValidationReason,
} from './article.js';

/**
 * S5, one test per rule: correctness is checked in code, never trusted to the model. Every case
 * asserts the specific reason code, because that is what the `writing` job logs and the editor
 * reads — "invalid article" alone would send someone back to the model without a direction.
 */
const OPTIONS: ArticleValidationOptions = {
  targetKeyword: 'manchas solares',
  minWords: 50,
  maxWords: 120,
  language: 'es',
};

/** The valid fixture is 58 words of visible text: 5 + 9 + 5 + 9 + 30. */
const FILLER_WORDS = 30;

function filler(n: number): string {
  return Array.from({ length: n }, (_, index) => `palabra${index + 1}`).join(' ');
}

function validBody(): string {
  return [
    '<h2>Qué son las manchas solares</h2>',
    '<p>Las manchas solares aparecen cuando el pigmento se concentra.</p>',
    '<h2>Cómo quitar las manchas solares</h2>',
    `<p>Una rutina constante aclara la piel con el tiempo. ${filler(FILLER_WORDS)}</p>`,
  ].join('');
}

function validArticle(overrides: Partial<ArticleDraft> = {}): ArticleDraft {
  return {
    title: 'Cómo quitar las manchas solares',
    slug: 'como-quitar-las-manchas-solares',
    metaTitle: 'Cómo quitar las manchas solares paso a paso',
    metaDescription:
      'Una rutina realista para quitar las manchas solares: qué funciona, qué no y en cuánto tiempo se ven resultados.',
    headings: ['Qué son las manchas solares', 'Cómo quitar las manchas solares'],
    bodyHtml: validBody(),
    imageSpec: {
      prompt: 'Piel con manchas solares junto a una ventana',
      alt: 'Manchas solares en el brazo',
      aspect: '16:9',
    },
    ...overrides,
  };
}

/** Every reason the validator found; fails the test when the draft is accepted instead. */
function reasonsOf(raw: unknown, options: ArticleValidationOptions = OPTIONS): ArticleValidationReason[] {
  try {
    validateArticle(raw, options);
  } catch (error) {
    expect(error).toBeInstanceOf(ArticleValidationError);
    return (error as ArticleValidationError).reasons;
  }
  throw new Error('expected validateArticle to reject this article');
}

describe('validateArticle — the draft the model returned', () => {
  it('accepts a valid article and reports the word count of its visible text', () => {
    const article = validArticle({ title: '  Cómo quitar las manchas solares  ' });

    const result = validateArticle(article, OPTIONS);

    // Tags, entities and template whitespace never reach the count: the words above are 58.
    expect(result.wordCount).toBe(58);
    expect(result.title).toBe('Cómo quitar las manchas solares');
    expect(result.headings).toEqual(['Qué son las manchas solares', 'Cómo quitar las manchas solares']);
    expect(result.imageSpec).toEqual({
      prompt: 'Piel con manchas solares junto a una ventana',
      alt: 'Manchas solares en el brazo',
      aspect: '16:9',
    });
  });

  it('rejects a missing or blank required field and names it', () => {
    const reasons = reasonsOf(validArticle({ title: '   ' }));

    expect(reasons).toContainEqual({
      code: 'article_field_missing',
      field: 'title',
      message: expect.any(String),
    });
  });

  it('rejects a body whose visible word count is outside the brief range', () => {
    const tooShort = reasonsOf(validArticle({ bodyHtml: '<h2>Uno</h2><h2>Dos</h2><p>texto</p>', headings: ['Uno', 'Dos'] }), {
      ...OPTIONS,
      minWords: 50,
    });
    expect(tooShort).toContainEqual({
      code: 'article_word_count',
      field: 'bodyHtml',
      message: expect.stringContaining('3'),
    });

    const tooLong = reasonsOf(validArticle(), { ...OPTIONS, maxWords: 40 });
    expect(tooLong).toContainEqual({
      code: 'article_word_count',
      field: 'bodyHtml',
      message: expect.stringContaining('58'),
    });
  });

  it('rejects a metaTitle over 60 characters and a metaDescription over 160', () => {
    const longTitle = reasonsOf(validArticle({ metaTitle: 'x'.repeat(61) }));
    expect(longTitle).toContainEqual({
      code: 'article_meta_too_long',
      field: 'metaTitle',
      message: expect.any(String),
    });

    const longDescription = reasonsOf(validArticle({ metaDescription: 'x'.repeat(161) }));
    expect(longDescription).toContainEqual({
      code: 'article_meta_too_long',
      field: 'metaDescription',
      message: expect.any(String),
    });
  });

  it('rejects a slug that is not lowercase kebab-case', () => {
    for (const slug of ['Como-quitar-manchas', 'como_quitar_manchas', 'como quitar manchas', '-manchas-']) {
      expect(reasonsOf(validArticle({ slug }))).toContainEqual({
        code: 'article_slug_invalid',
        field: 'slug',
        message: expect.any(String),
      });
    }
  });

  it('rejects a body with fewer than two h2', () => {
    const bodyHtml = '<h2>Qué son las manchas solares</h2><p>Las manchas solares aparecen cuando el pigmento se concentra. Una rutina constante aclara la piel con el tiempo.</p>';
    const reasons = reasonsOf(validArticle({ bodyHtml, headings: ['Qué son las manchas solares'] }));

    expect(reasons).toContainEqual({
      code: 'article_headings_invalid',
      field: 'headings',
      message: expect.stringContaining('h2'),
    });
  });

  it('rejects declared headings that do not match the h2 in the body', () => {
    const reasons = reasonsOf(validArticle({ headings: ['Qué son las manchas solares', 'Cómo evitarlas'] }));

    expect(reasons).toContainEqual({
      code: 'article_headings_invalid',
      field: 'headings',
      message: expect.stringContaining('Cómo evitarlas'),
    });
  });

  it('rejects an image spec without a prompt or alt text', () => {
    const noPrompt = reasonsOf(
      validArticle({ imageSpec: { prompt: '  ', alt: 'Manchas solares en el brazo', aspect: '16:9' } }),
    );
    expect(noPrompt).toContainEqual({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.prompt',
      message: expect.any(String),
    });

    const noAlt = reasonsOf(
      validArticle({ imageSpec: { prompt: 'Piel junto a una ventana', alt: '', aspect: '16:9' } }),
    );
    expect(noAlt).toContainEqual({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.alt',
      message: expect.any(String),
    });
  });

  it('rejects an aspect the image provider cannot render', () => {
    const reasons = reasonsOf(
      validArticle({
        imageSpec: { prompt: 'Piel junto a una ventana', alt: 'Manchas solares', aspect: 'wide' as never },
      }),
    );

    expect(reasons).toContainEqual({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.aspect',
      message: expect.stringContaining('wide'),
    });
  });

  it('rejects a body that never mentions the target keyword', () => {
    const bodyHtml = validBody().replaceAll('manchas solares', 'arrugas finas');
    const reasons = reasonsOf(validArticle({ bodyHtml, headings: ['Qué son las arrugas finas', 'Cómo quitar las arrugas finas'] }));

    expect(reasons).toContainEqual({
      code: 'article_keyword_missing',
      field: 'bodyHtml',
      message: expect.stringContaining('manchas solares'),
    });
  });

  it('accepts the target keyword in any letter case', () => {
    const bodyHtml = validBody().replaceAll('manchas solares', 'Manchas Solares');
    const headings = ['Qué son las Manchas Solares', 'Cómo quitar las Manchas Solares'];

    expect(validateArticle(validArticle({ bodyHtml, headings }), OPTIONS).wordCount).toBe(58);
  });

  it('lists every reason of a draft that breaks several rules at once', () => {
    const reasons = reasonsOf({
      title: '',
      slug: 'Mal Slug',
      metaTitle: 'x'.repeat(61),
      metaDescription: 'x'.repeat(161),
      headings: ['Uno'],
      bodyHtml: '<h2>Uno</h2><p>texto</p>',
      imageSpec: { prompt: '', alt: '', aspect: 'wide' },
    });

    expect(new Set(reasons.map((reason) => reason.code))).toEqual(
      new Set([
        'article_field_missing',
        'article_slug_invalid',
        'article_meta_too_long',
        'article_headings_invalid',
        'article_word_count',
        'article_image_spec_invalid',
        'article_keyword_missing',
      ]),
    );
  });

  it('rejects output that is not a JSON object', () => {
    expect(reasonsOf('{"title":"not parsed far enough"}')).toEqual([
      {
        code: 'article_not_object',
        field: 'article',
        message: expect.any(String),
      },
    ]);
  });
});
