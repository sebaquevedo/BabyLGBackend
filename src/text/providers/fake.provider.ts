import { articleWordCount, type ArticleDraft } from '../article.js';
import {
  PROMPT_VERSION,
  type ArticleBrief,
  type GeneratedText,
  type TextProvider,
  type TextProviderName,
} from '../text-provider.js';

/**
 * Deterministic drafts for tests and offline development (`TEXT_PROVIDER=fake`). The draft is
 * built from the brief and padded to the bottom of the requested word range, so the validation pass
 * runs for real: a fake that skipped the rules would hide exactly the bugs the rules exist for.
 *
 * No randomness, no clock, no network — two calls with the same brief are byte-identical.
 */

/** Neutral filler, cycled to reach the requested length. */
const FILLER_WORDS =
  'cada sección añade un criterio que el lector puede repetir en casa y comprobar con ejemplos verificables la guía avanza paso a paso y sin promesas exageradas'.split(
    ' ',
  );

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max).trimEnd();
}

/** ASCII kebab-case, the shape the slug rule accepts; `articulo` when nothing usable is left. */
function slugify(value: string): string {
  const slug = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'articulo';
}

function draftOf(brief: ArticleBrief): ArticleDraft {
  const keyword = brief.targetKeyword.trim() || 'el tema';
  const headings = [`Qué son ${keyword}`, `Cómo aprovechar ${keyword}`];
  const paragraphs = [
    `Esta guía responde qué son ${keyword} y cómo abordarlas sin promesas exageradas.`,
    `Antes de decidir conviene entender qué problema resuelve ${keyword}.`,
    `Con estas ideas, ${keyword} deja de ser una incógnita y se vuelve un plan de trabajo.`,
  ];

  const body = (filler: string[]): string =>
    [
      `<p>${paragraphs[0]}</p>`,
      `<h2>${headings[0]}</h2>`,
      `<p>${paragraphs[1]}</p>`,
      `<h2>${headings[1]}</h2>`,
      `<p>${[paragraphs[2], ...filler].join(' ')}</p>`,
    ].join('');

  // The word count comes from the same function the validator uses, so the two cannot drift.
  const fixedWords = articleWordCount(body([]));
  const needed = Math.max(0, brief.minWords - fixedWords);
  const filler = Array.from({ length: needed }, (_, index) => FILLER_WORDS[index % FILLER_WORDS.length]);

  return {
    title: brief.titleHint?.trim() || `Guía práctica: ${keyword}`,
    slug: slugify(keyword),
    metaTitle: truncate(`Guía práctica: ${keyword}`, 60),
    metaDescription: truncate(
      `Todo sobre ${keyword}: criterios, ejemplos y errores frecuentes en una guía práctica.`,
      160,
    ),
    headings,
    bodyHtml: body(filler),
    imageSpec: {
      prompt: `Escena editorial sobre ${keyword}, luz natural y sin texto`,
      alt: `Ilustración sobre ${keyword}`,
      aspect: '16:9',
    },
  };
}

export class FakeTextProvider implements TextProvider {
  readonly name: TextProviderName = 'fake';

  generate(brief: ArticleBrief): Promise<GeneratedText> {
    return Promise.resolve({
      raw: draftOf(brief),
      model: 'fake-deterministic',
      promptVersion: PROMPT_VERSION,
    });
  }
}
