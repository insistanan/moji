import type { Extension } from 'mdast-util-from-markdown';
import type { Construct, Extension as Syntax, State } from 'micromark-util-types';
import type { Processor } from 'unified';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    mojiFormula: 'mojiFormula';
    mojiFormulaLine: 'mojiFormulaLine';
    mojiFormulaBreak: 'mojiFormulaBreak';
  }
}

// 在 Markdown 把 \(、\[ 当作转义、把下划线当作强调之前识别公式。
// 仅注册在正文中，代码、链接目标和围栏仍由原解析器处理。
const dollar = 36;
const slash = 92;
const square = 91;
const endSquare = 93;
const formula: Construct = {
  name: 'mojiFormula',
  tokenize(effects, ok, nok) {
    const previous = this.previous;
    let open = 0;
    let close = 0;
    let double = false;
    let escaped = false;
    let value = '';
    const start: State = (code) => {
      if (code === null || (code === dollar && previous === dollar)) return nok(code);
      open = code;
      effects.enter('mojiFormula');
      effects.enter('mojiFormulaLine');
      effects.consume(code);
      return delimiter;
    };
    const delimiter: State = (code) => {
      if (open === dollar) {
        close = dollar;
        if (code !== dollar) return body(code);
        double = true;
      } else if (open === slash) {
        if (code === square) close = endSquare;
        else if (code === '('.charCodeAt(0)) close = ')'.charCodeAt(0);
        else return nok(code);
      } else {
        close = endSquare;
        return body(code);
      }
      effects.consume(code);
      return body;
    };
    // 换行和每行内容是同级标记。换行结束后必须先开启新标记才能继续 consume。
    const lineStart: State = (code) => {
      if (code === null) return nok(code);
      if (code < -2) return lineBreak(code);
      effects.enter('mojiFormulaLine');
      return body(code);
    };
    const lineBreak: State = (code) => {
      effects.enter('mojiFormulaBreak');
      effects.consume(code);
      effects.exit('mojiFormulaBreak');
      value += '\n';
      escaped = false;
      return lineStart;
    };
    const body: State = (code) => {
      if (code === null || value.length > 8192 || code === 96) return nok(code);
      if (code < -2) {
        if (!double && close !== endSquare) return nok(code);
        effects.exit('mojiFormulaLine');
        return lineBreak(code);
      }
      if (open === square && !escaped && (code === square || code === 124)) return nok(code);
      if (code === close && escaped === (open === slash)) {
        if (escaped) value = value.slice(0, -1);
        effects.consume(code);
        return double ? secondDollar : finish;
      }
      value += code < 0 ? ' ' : String.fromCharCode(code);
      escaped = !escaped && code === slash;
      effects.consume(code);
      return body;
    };
    const secondDollar: State = (code) => {
      if (code !== dollar) return nok(code);
      effects.consume(code);
      return finish;
    };
    const finish: State = (code) => {
      const tex = value.trim();
      if (!tex) return nok(code);
      if (open === dollar && !double) {
        // 不把「$20 到 $30」、纯金额或 shell 变量当作公式。
        if (tex !== value || code === dollar || (code !== null && code >= 48 && code <= 57) || /^\d[\d,.]*[\p{Script=Han}]/u.test(tex)) return nok(code);
        if (!/[a-zA-Z\\^_+*/=<>]|\p{Sm}/u.test(tex) || /^\d[\d,.]*\s+[\p{L}]/u.test(tex)) return nok(code);
      }
      if (open === square) {
        // 兼容丢了反斜线的独立 [ ... ]，不接管链接、引用或普通方括号。
        if (code === 40 || code === square || previous === 33 || previous === endSquare) return nok(code);
        if (!/\\(?:d?frac|sum|sqrt|int|prod|begin)\b|^[\w{}^_]+\s*=.*[_^]/u.test(tex)) return nok(code);
      }
      effects.exit('mojiFormulaLine');
      effects.exit('mojiFormula');
      return ok(code);
    };
    return start;
  },
};

const compile: Extension = {
  enter: {
    mojiFormula(token) {
      const raw = this.sliceSerialize(token);
      const display = raw.startsWith('$$') || raw.startsWith('\\[') || raw.startsWith('[');
      const size = raw.startsWith('\\') || raw.startsWith('$$') ? 2 : 1;
      const value = raw.slice(size, -size).trim();
      this.enter({ type: 'inlineCode', value, data: {
        hProperties: { dataFormula: display ? 'block' : 'inline' },
        hChildren: [{ type: 'text', value }],
      } }, token);
    },
  },
  exit: { mojiFormula(token) { this.exit(token); } },
};

export function mathSyntax(this: Processor) {
  const data = this.data() as { micromarkExtensions?: Syntax[]; fromMarkdownExtensions?: (Extension | Extension[])[] };
  (data.micromarkExtensions ??= []).push({ text: { [dollar]: formula, [slash]: formula, [square]: formula } });
  (data.fromMarkdownExtensions ??= []).push(compile);
}
