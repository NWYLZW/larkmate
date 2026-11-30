import { FeishuError, requireInt64Id, requireText } from './errors.js';
import { shortId } from './gateway.js';

const ownKeys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => allowed.includes(key));

export function requireEmojiKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_+.-]{1,128}$/.test(key)) throw new FeishuError('INVALID_ARGUMENT', 'emoji key must be a Feishu emoji name.');
  return key;
}

// RichText can contain nested paragraphs, and innerText can be empty even when
// the element dictionary contains readable text, mentions, or links.
export function readRichText(gateway, richText, fallback = null) {
  const ids = richText?.elementIds || [];
  const dictionary = richText?.elements?.dictionary || {};
  const segments = [];
  let incomplete = false, visited = 0;
  const active = new Set();
  function visit(id) {
    if (++visited > 10000 || active.has(id)) { incomplete = true; return; }
    const element = dictionary[id];
    if (!element) { incomplete = true; return; }
    active.add(id);
    try {
      if (element.tag === 3) {
        const start = segments.length;
        for (const child of element.childIds || []) visit(child);
        if (segments.length > start && !segments.at(-1).text?.endsWith('\n')) segments.push({ type: 'text', text: '\n' });
      } else if (element.tag === 10) {
        const property = gateway.decode('EmotionProperty', element.property || new Uint8Array());
        if (!Object.hasOwn(property, 'key') || !property.key) { incomplete = true; return; }
        segments.push({ type: 'emoji', key: property.key, text: `:${property.key}:` });
      } else if ([1, 5, 6].includes(element.tag)) {
        const type = element.tag === 1 ? 'TextProperty' : element.tag === 5 ? 'AtProperty' : 'AnchorProperty';
        const property = gateway.decode(type, element.property || new Uint8Array());
        if (element.tag !== 6 && !Object.hasOwn(property, 'content')) { incomplete = true; return; }
        if (element.tag === 6 && !property.href) incomplete = true;
        const text = element.tag === 6 ? (property.textContent || property.content || property.href) : property.content;
        if (typeof text !== 'string') { incomplete = true; return; }
        if (element.tag === 1) segments.push({ type: 'text', text });
        else if (element.tag === 5) segments.push({ type: 'mention', text, userId: property.userId || null });
        else segments.push({ type: 'link', text, url: property.href || null });
      } else {
        incomplete = true;
        for (const child of element.childIds || []) visit(child);
      }
    } catch { incomplete = true; }
    finally { active.delete(id); }
  }
  for (const id of ids) visit(id);
  let text = segments.map(s => s.text).join('');
  if (text.endsWith('\n') && ids.length && dictionary[ids.at(-1)]?.tag === 3) text = text.slice(0, -1);
  const original = richText?.innerText || fallback || null;
  if (!ids.length) return { text: original, segments: [], textIncomplete: original == null };
  // Preserve server text when unsupported elements are present, but never
  // claim it is complete; filters use this flag to avoid unsafe decisions.
  if (incomplete && original) text = original;
  return { text: text || original, segments, textIncomplete: incomplete };
}

export function buildRichText(gateway, parts) {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > 1000) throw new FeishuError('INVALID_ARGUMENT', 'segments must contain 1 to 1000 items.');
  const elementIds = [], atIds = [], anchorIds = [], dictionary = {}, texts = [];
  for (const part of parts) {
    if (!ownKeys(part, ['type', 'text', 'userId', 'url', 'key'])) throw new FeishuError('INVALID_ARGUMENT', 'Invalid rich text segment.');
    const text = part.type === 'emoji' ? `:${requireEmojiKey(part.key)}:` : part.text;
    if (typeof text !== 'string' || text.length === 0) throw new FeishuError('INVALID_ARGUMENT', 'segment text must not be empty.');
    const id = shortId();
    let tag, property;
    if (part.type === 'text' && ownKeys(part, ['type', 'text'])) {
      tag = 1; property = gateway.encode('TextProperty', { content: text });
    } else if (part.type === 'mention' && ownKeys(part, ['type', 'text', 'userId'])) {
      requireText(text, 'mention text');
      if (part.userId !== 'all') requireInt64Id(part.userId, 'mention user ID');
      tag = 5; property = gateway.encode('AtProperty', { userId: part.userId, content: text }); atIds.push(id);
    } else if (part.type === 'link' && ownKeys(part, ['type', 'text', 'url'])) {
      requireText(text, 'link text');
      let url; try { url = new URL(part.url); } catch { throw new FeishuError('INVALID_ARGUMENT', 'A link must have an HTTP or HTTPS URL.'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new FeishuError('INVALID_ARGUMENT', 'A link must have an HTTP or HTTPS URL without credentials.');
      tag = 6; property = gateway.encode('AnchorProperty', { href: part.url, content: text, textContent: text }); anchorIds.push(id);
    } else if (part.type === 'emoji' && ownKeys(part, ['type', 'key'])) {
      tag = 10; property = gateway.encode('EmotionProperty', { key: part.key });
    } else throw new FeishuError('INVALID_ARGUMENT', 'Unsupported rich text segment.');
    elementIds.push(id); dictionary[id] = { tag, property }; texts.push(text);
  }
  return { elementIds, innerText: texts.join(''), elements: { dictionary }, atIds, anchorIds };
}
