import { ASPECT_SIZES } from '../media/image-provider.js';
import type { ArticleBrief } from './text-provider.js';

/**
 * The prompt contract (S5). It names every field the validation pass checks and asks for one JSON
 * object, so the model is told the rules it is about to be held to instead of discovering them as
 * rejections. The two can still disagree — that is exactly why validation exists, and why this
 * contract carries `PROMPT_VERSION` instead of being edited in place.
 *
 * The aspect list comes from `ASPECT_SIZES`, so a model can never be asked for a size the image
 * provider cannot render.
 */

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

const IMAGE_ASPECTS = Object.keys(ASPECT_SIZES).join(' | ');

const SYSTEM_PROMPT = `You write SEO articles in the language the brief asks for.

Answer with one JSON object and nothing else: no prose before or after it, no markdown fences, no
comments. The object has exactly these keys:

"title"           string, the article headline.
"slug"            string, lowercase kebab-case (a-z, 0-9 and single hyphens), derived from the title.
"metaTitle"       string, at most 60 characters.
"metaDescription" string, at most 160 characters.
"headings"        string array: the exact text of every <h2> in bodyHtml, in the same order. At
                  least two entries.
"bodyHtml"        string, the article as HTML using <p>, <h2>, <h3>, <ul>, <li>, <strong> and <a>.
                  No <html>, <head>, <body> or <h1>: the site supplies the page around it.
"imageSpec"       object with "prompt" (a sentence describing the hero image for an image model),
                  "alt" (the same scene described for a screen reader), "aspect" (one of
                  ${IMAGE_ASPECTS}) and an optional "style" (the brand look to append).

Every rule below is checked after you answer, and a draft that breaks one is rejected, so keep the
visible text of bodyHtml inside the requested word range, use the target keyword at least once,
repeat every <h2> text verbatim in "headings", and stay under both meta limits.`;

function briefPrompt(brief: ArticleBrief): string {
  const instructions = brief.instructions?.trim();
  return [
    `Target keyword: ${brief.targetKeyword.trim()}`,
    `Article type: ${brief.articleType}`,
    `Working title: ${brief.titleHint?.trim() || '(none, propose one)'}`,
    `Language: ${brief.language}`,
    `Word range: ${brief.minWords}-${brief.maxWords} words of visible text.`,
    `Editor instructions: ${instructions || 'none'}`,
    '',
    'Write the JSON object now.',
  ].join('\n');
}

/** The messages handed to the chat-completions API, in order. */
export function buildMessages(brief: ArticleBrief): ChatMessage[] {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: briefPrompt(brief) },
  ];
}
