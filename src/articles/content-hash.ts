import { createHash } from 'node:crypto';

/**
 * The `<hash>` of the contract's `publishing:<articleId>:<hash>` key: a digest of exactly what the
 * site receives, so "the same post" is a property of the text and not of the row's timestamps.
 *
 * `truncated` to 16 hex characters because the key is a `@unique` string column read by humans in
 * job listings; 64 bits is far past what collision risk matters for one article's revisions.
 */
export function articleContentHash(article: {
  slug: string;
  title: string;
  bodyHtml: string;
}): string {
  return createHash('sha256')
    .update(`${article.slug}\n${article.title}\n${article.bodyHtml}`)
    .digest('hex')
    .slice(0, 16);
}
