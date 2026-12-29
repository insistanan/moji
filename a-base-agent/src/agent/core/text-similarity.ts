/**
 * 零外部依赖的双语混合分词、多字段加权 BM25 与文本/向量相似度共用模块。
 * 用于治理编目检索（CatalogSearch）的词法评分与字符相似度。
 */

const STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'for',
  'on',
  'with',
  'by',
  'as',
  'is',
  'are',
  'be',
  'this',
  'that',
  'from',
  'at',
  'it',
  'can',
  'will',
  'use',
  'used',
  'using',
  'when',
  '的',
  '了',
  '和',
  '与',
  '或',
  '在',
  '是',
  '有',
  '被',
  '把',
  '将',
  '对',
  '为',
  '使用',
  '用于',
  '一个',
]);

/** 判断字符是否为 CJK 统一表意文字。 */
function isCjkChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
}

/** 双语混合分词：拆分英文驼峰与下划线，中文单字独立保留，连续中文片段抽取 2-gram / 3-gram。 */
export function tokenizeHybrid(text: string): string[] {
  if (!text) {
    return [];
  }
  const normalized = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();

  const tokens: string[] = [];
  const rawParts = normalized.split(/[^a-z0-9\u4e00-\u9fff]+/i).filter(Boolean);

  for (const part of rawParts) {
    let buf = '';
    let bufIsCjk = isCjkChar(part[0]!);
    const segments: Array<{ text: string; isCjk: boolean }> = [];

    for (const ch of part) {
      const cjk = isCjkChar(ch);
      if (cjk !== bufIsCjk && buf) {
        segments.push({ text: buf, isCjk: bufIsCjk });
        buf = ch;
        bufIsCjk = cjk;
      } else {
        buf += ch;
      }
    }
    if (buf) {
      segments.push({ text: buf, isCjk: bufIsCjk });
    }

    for (const seg of segments) {
      if (!seg.isCjk) {
        if (seg.text.length >= 2 && !STOPWORDS.has(seg.text)) {
          tokens.push(seg.text);
        }
      } else {
        const chars = Array.from(seg.text);
        if (chars.length === 1) {
          if (!STOPWORDS.has(chars[0]!)) {
            tokens.push(chars[0]!);
          }
        } else {
          for (let i = 0; i < chars.length; i++) {
            const bigram = i + 1 < chars.length ? chars[i]! + chars[i + 1]! : '';
            if (bigram && !STOPWORDS.has(bigram)) {
              tokens.push(bigram);
            }
            const trigram = i + 2 < chars.length ? chars[i]! + chars[i + 1]! + chars[i + 2]! : '';
            if (trigram) {
              tokens.push(trigram);
            }
          }
        }
      }
    }
  }
  return tokens;
}

/** 提取字符 2-gram 集合用于拼写容错与模糊相似度计算。 */
export function buildCharBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const grams = new Set<string>();
  if (clean.length <= 1) {
    if (clean) {
      grams.add(clean);
    }
    return grams;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    grams.add(clean.slice(i, i + 2));
  }
  return grams;
}

/** 集合 Jaccard 相似度（0~1）。 */
export function computeJaccard(a: Iterable<string>, b: Iterable<string>): number {
  const setA = new Set(Array.from(a, (s) => s.toLowerCase()));
  const setB = new Set(Array.from(b, (s) => s.toLowerCase()));
  if (setA.size === 0 && setB.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) {
      inter++;
    }
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 两个集合的 Dice 系数（对模糊 N-gram 匹配更平滑）。 */
export function computeDice(setA: Set<string>, setB: Set<string>): number {
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) {
      inter++;
    }
  }
  return (2 * inter) / (setA.size + setB.size);
}

/** 两段文本的混合相似度（Token Jaccard 与 Char Bigram Dice 加权），用于入库查重与冲突比对。 */
export function computeTextSimilarity(textA: string, textB: string): number {
  const tokSim = computeJaccard(tokenizeHybrid(textA), tokenizeHybrid(textB));
  const charSim = computeDice(buildCharBigrams(textA), buildCharBigrams(textB));
  return 0.65 * tokSim + 0.35 * charSim;
}

/** 多字段文档表示，用于加权 BM25 建索引与评分。 */
export interface WeightedFieldDoc {
  id: string;
  fields: Array<{ text: string; weight: number }>;
}

/** 轻量内存 BM25 索引器（多字段加权词频）。 */
export class WeightedBm25Index {
  private docCount = 0;
  private avgDocLen = 1;
  private df = new Map<string, number>();
  private docs = new Map<string, { tf: Map<string, number>; len: number }>();

  constructor(docs: WeightedFieldDoc[] = []) {
    this.rebuild(docs);
  }

  rebuild(docs: WeightedFieldDoc[]): void {
    this.df.clear();
    this.docs.clear();
    this.docCount = docs.length;
    if (docs.length === 0) {
      this.avgDocLen = 1;
      return;
    }

    let totalLen = 0;
    for (const doc of docs) {
      const tf = new Map<string, number>();
      let docLen = 0;
      const seenTerms = new Set<string>();

      for (const field of doc.fields) {
        const tokens = tokenizeHybrid(field.text);
        docLen += tokens.length * field.weight;
        for (const tok of tokens) {
          tf.set(tok, (tf.get(tok) ?? 0) + field.weight);
          seenTerms.add(tok);
        }
      }

      for (const term of seenTerms) {
        this.df.set(term, (this.df.get(term) ?? 0) + 1);
      }
      totalLen += Math.max(1, docLen);
      this.docs.set(doc.id, { tf, len: Math.max(1, docLen) });
    }
    this.avgDocLen = totalLen / Math.max(1, docs.length);
  }

  score(docId: string, queryTokens: ReadonlySet<string>, k1 = 1.4, b = 0.65): number {
    const entry = this.docs.get(docId);
    if (!entry || queryTokens.size === 0 || this.docCount === 0) {
      return 0;
    }

    let total = 0;
    for (const term of queryTokens) {
      const tf = entry.tf.get(term) ?? 0;
      if (tf <= 0) {
        continue;
      }
      const docFreq = this.df.get(term) ?? 0;
      const idf = Math.log(1 + (this.docCount - docFreq + 0.5) / (docFreq + 0.5));
      const norm = tf + k1 * (1 - b + (b * entry.len) / this.avgDocLen);
      total += idf * ((tf * (k1 + 1)) / norm);
    }
    return total;
  }
}
