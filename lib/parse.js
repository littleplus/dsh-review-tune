/**
 * 命令解析核心（纯 ES module、零外部依赖）
 *
 * 流程：输入预检 -> 单遍 Lexer（重定向原地校验并消费）-> 按分隔符切段 -> 分段解析 env / argv。
 * 仅支持 posix（bash/sh/zsh/shell）与 powershell（pwsh/powershell）两类 shell。
 */

const OK = { ok: true };

/** 统一构造失败结果 */
function fail(reason) {
  return { ok: false, reason };
}

/** shell 名称归一：返回 posix / powershell / undefined */
export function shellKindOf(name) {
  switch (name) {
    case 'bash':
    case 'sh':
    case 'zsh':
    case 'shell':
      return 'posix';
    case 'pwsh':
    case 'powershell':
      return 'powershell';
    default:
      return undefined;
  }
}

// ---------- 词法层公共部分 ----------

const WS = /\s/;
// 词边界：空白、操作符、重定向符、块括号
const WORD_STOP = /[\s&|;<>(){}\[\]]/;
// posix：$ 之后出现这些字符视为变量展开
const POSIX_VAR_NEXT = /[A-Za-z_@*#?$!0-9({]/;
// powershell：$ 之后出现这些字符视为变量展开
const PS_VAR_NEXT = /[A-Za-z_?^$({]/;

/** 新建词 token（附带若干内部标记用于后续 env 判定） */
function makeWord() {
  return {
    kind: 'word',
    value: '', // 去引号、解转义后的最终字符串
    quoted: false, // 是否出现过引号或转义
    hasDollarVar: false, // powershell 引号外的未转义 $（后跟变量首字符）
    hasUnquotedEq: false, // 是否出现过引号外未转义 '='
    eqIndex: -1, // 首个未转义 '=' 在 value 中的下标
    eqLeftQuoted: false, // 该 '=' 之前是否已有引号或转义
    hasDollarVarAfterEq: false, // '=' 之后是否出现变量展开（powershell 赋值判定）
  };
}

/** 普通（引号外、未转义）字符入词，同时记录首个未引号 '=' */
function pushPlain(w, ch) {
  if (ch === '=' && !w.hasUnquotedEq) {
    w.hasUnquotedEq = true;
    w.eqIndex = w.value.length;
    w.eqLeftQuoted = w.quoted;
  }
  w.value += ch;
}

/** 引号内 / 转义后的字符入词，只影响最终值 */
function pushQuoted(w, ch) {
  w.value += ch;
}

// ---------- 步骤 B：单遍 Lexer ----------

/**
 * 把文本切成 token 流。
 * 返回 { ok: true, tokens } 或 { ok: false, reason }。
 * 合法重定向在此处被直接消费，不产出 token。
 */
function tokenize(text, shellKind) {
  const posix = shellKind === 'posix';
  const tokens = [];
  let pos = 0;
  let word = null;
  let sawRedirect = false;

  const flushWord = () => {
    if (word) {
      tokens.push(word);
      word = null;
    }
  };

  /** 通用读词：从 start 起读一个词（含引号/转义）。 */
  function parseWord(start) {
    const w = makeWord();
    let i = start;

    while (i < text.length && !WORD_STOP.test(text[i])) {
      const c = text[i];

      if (posix) {
        // posix：反斜杠转义下一字符
        if (c === '\\') {
          if (i + 1 >= text.length) return fail('dangling-escape');
          w.quoted = true;
          pushQuoted(w, text[i + 1]);
          i += 2;
          continue;
        }
        // posix：单引号内为纯字面量
        if (c === "'") {
          w.quoted = true;
          i++;
          let closed = false;
          while (i < text.length) {
            if (text[i] === "'") {
              closed = true;
              i++;
              break;
            }
            pushQuoted(w, text[i]);
            i++;
          }
          if (!closed) return fail('unclosed-quote');
          continue;
        }
        // posix：双引号内只解 \\ \" \$ \`
        if (c === '"') {
          w.quoted = true;
          i++;
          let closed = false;
          while (i < text.length) {
            const d = text[i];
            if (d === '"') {
              closed = true;
              i++;
              break;
            }
            if (d === '\\') {
              const nx = text[i + 1];
              if (nx === undefined) return fail('dangling-escape');
              if (nx === '"' || nx === '\\' || nx === '$' || nx === '`') {
                pushQuoted(w, nx);
                i += 2;
              } else {
                // 保留两字符：先落下反斜杠，下一轮按普通字符处理
                pushQuoted(w, '\\');
                i += 1;
              }
              continue;
            }
            if (d === '`') return fail('substitution');
            if (d === '$') {
              const nx = text[i + 1];
              if (nx === '(') return fail('substitution');
              if (nx !== undefined && POSIX_VAR_NEXT.test(nx)) return fail('variable-expansion');
              pushQuoted(w, '$');
              i++;
              continue;
            }
            pushQuoted(w, d);
            i++;
          }
          if (!closed) return fail('unclosed-quote');
          continue;
        }
        // posix：反引号命令替换
        if (c === '`') return fail('substitution');
        // posix：$ 变量 / 命令替换 / ANSI-C ($'...') 与本地化 ($"...") 引用
        if (c === '$') {
          const nx = text[i + 1];
          if (nx === '(') return fail('substitution');
          if (nx === "'" || nx === '"') return fail('variable-expansion');
          if (nx !== undefined && POSIX_VAR_NEXT.test(nx)) return fail('variable-expansion');
          pushPlain(w, '$');
          i++;
          continue;
        }
        pushPlain(w, c);
        i++;
        continue;
      }

      // ---- powershell ----
      // 反引号转义下一字符，反斜杠是普通字符
      if (c === '`') {
        if (i + 1 >= text.length) return fail('dangling-escape');
        w.quoted = true;
        pushQuoted(w, text[i + 1]);
        i += 2;
        continue;
      }
      // 单引号：'' 表示字面量单引号
      if (c === "'") {
        w.quoted = true;
        i++;
        let closed = false;
        while (i < text.length) {
          if (text[i] === "'") {
            if (text[i + 1] === "'") {
              pushQuoted(w, "'");
              i += 2;
              continue;
            }
            closed = true;
            i++;
            break;
          }
          pushQuoted(w, text[i]);
          i++;
        }
        if (!closed) return fail('unclosed-quote');
        continue;
      }
      // 双引号：反引号转义，$ 变量 / $() 替换
      if (c === '"') {
        w.quoted = true;
        i++;
        let closed = false;
        while (i < text.length) {
          const d = text[i];
          if (d === '"') {
            closed = true;
            i++;
            break;
          }
          if (d === '`') {
            if (i + 1 >= text.length) return fail('dangling-escape');
            pushQuoted(w, text[i + 1]);
            i += 2;
            continue;
          }
          if (d === '$') {
            const nx = text[i + 1];
            if (nx === '(') return fail('substitution');
            if (nx !== undefined && PS_VAR_NEXT.test(nx)) return fail('variable-expansion');
            pushQuoted(w, '$');
            i++;
            continue;
          }
          pushQuoted(w, d);
          i++;
        }
        if (!closed) return fail('unclosed-quote');
        continue;
      }
      // powershell here-string
      if (c === '@' && (text[i + 1] === '"' || text[i + 1] === "'")) {
        return fail('here-string');
      }
      // powershell：非独立词边界时仍拦截未转义的 `$(` 与变量；此处记录 `$` 变量标记
      if (c === '$') {
        const nx = text[i + 1];
        if (nx === '(') return fail('substitution');
        if (nx !== undefined && PS_VAR_NEXT.test(nx)) {
          w.hasDollarVar = true;
          if (w.hasUnquotedEq && w.value.length > w.eqIndex) w.hasDollarVarAfterEq = true;
        }
        pushPlain(w, '$');
        i++;
        continue;
      }
      pushPlain(w, c);
      i++;
    }

    if (i === start) return { ok: true, word: null, next: i };
    return { ok: true, word: w, next: i };
  }

  const skipSpaces = () => {
    while (pos < text.length && WS.test(text[pos])) pos++;
  };

  /** 读 1 个重定向目标词，accept 判定其是否属于无害白名单；目标内若含变量展开按非法重定向拦截 */
  const readTarget = (accept) => {
    skipSpaces();
    const r = parseWord(pos);
    if (!r.ok) {
      if (r.reason === 'variable-expansion') return fail('redirect-output');
      return r;
    }
    if (!r.word || !accept(r.word)) return fail('redirect-output');
    pos = r.next;
    return OK;
  };

  /** posix：>、>>、>|、>& 重定向 */
  const readPosixGt = () => {
    if (word) {
      // 紧贴 '>' 的数字词按 fd 消费掉，否则作为普通词落下
      if (!word.quoted && /^[0-9]+$/.test(word.value)) word = null;
      else flushWord();
    }
    const j = pos + 1;
    if (text[j] === '&') {
      // >&N / >&-：目标必须紧跟、无空白，且为数字或 -
      let k = j + 1;
      let run = '';
      while (k < text.length && !/[\s&|;<>(){}\[\]'"`\\]/.test(text[k])) {
        run += text[k];
        k++;
      }
      if (!/^(?:[0-9]+|-)$/.test(run)) return fail('redirect-output');
      const next = k < text.length ? text[k] : '';
      if (next !== '' && !/[\s&|;<>]/.test(next)) return fail('redirect-output');
      pos = k;
      return OK;
    }
    let after = pos + 1;
    if (text[after] === '>') after++; // >>
    else if (text[after] === '|') after++; // >|
    pos = after;
    // [fd]> / [fd]>> / [fd]>|：只放行 /dev/null
    return readTarget((w) => w.value === '/dev/null');
  };

  /** posix：&> / &>> 重定向（fd 必须为空，拒绝 2&>/dev/null 这类歧义写法） */
  const readPosixAmpGt = () => {
    if (word && !word.quoted && /^[0-9]+$/.test(word.value)) {
      return fail('redirect-output');
    }
    flushWord();
    let j = pos + 2;
    if (text[j] === '>') j++; // &>>
    pos = j;
    return readTarget((w) => w.value === '/dev/null');
  };

  /** powershell：>、>>、>& 重定向 */
  const readPsGt = () => {
    let stream = '';
    if (word) {
      if (!word.quoted && /^[1-6*]$/.test(word.value)) {
        stream = word.value;
        word = null;
      } else {
        flushWord();
      }
    }
    const j = pos + 1;
    if (text[j] === '&') {
      // >&1：仅允许 2-6/* 合并到 1
      if (!/^[2-6*]$/.test(stream)) return fail('redirect-output');
      if (text[j + 1] !== '1') return fail('redirect-output');
      const next = j + 2 < text.length ? text[j + 2] : '';
      if (next !== '' && !/[\s&|;<>]/.test(next)) return fail('redirect-output');
      pos = j + 2;
      return OK;
    }
    // 2. 紧跟重定向目标若出现合法的 $env: 以外符号由 readTarget 拦截；此处仅检查 $null
    pos = text[j] === '>' ? pos + 2 : pos + 1; // >> / >
    // [stream]> / [stream]>>：只放行未引号的 $null
    return readTarget((w) => !w.quoted && w.value.toLowerCase() === '$null');
  };

  while (pos < text.length) {
    const c = text[pos];

    if (WS.test(c)) {
      flushWord();
      pos++;
      continue;
    }
    // 词首 # 截断到行尾
    if (c === '#' && !word) break;
    // 重定向：输入重定向一律禁止
    if (c === '<') return fail('redirect-not-allowed');
    // posix 的 &> / &>> 先于 & 操作符处理
    if (posix && c === '&' && text[pos + 1] === '>') {
      sawRedirect = true;
      const r = readPosixAmpGt();
      if (!r.ok) return r;
      tokens.push({ kind: 'redir' });
      continue;
    }
    if (c === '>') {
      sawRedirect = true;
      const r = posix ? readPosixGt() : readPsGt();
      if (!r.ok) return r;
      tokens.push({ kind: 'redir' });
      continue;
    }
    if (c === '&') {
      if (text[pos + 1] === '&') {
        flushWord();
        tokens.push({ kind: 'op', value: '&&' });
        pos += 2;
        continue;
      }
      flushWord();
      return fail('background');
    }
    if (c === '|') {
      if (text[pos + 1] === '|') {
        flushWord();
        tokens.push({ kind: 'op', value: '||' });
        pos += 2;
        continue;
      }
      if (text[pos + 1] === '&') {
        if (!posix) return fail('invalid-operator');
        flushWord();
        tokens.push({ kind: 'op', value: '|&' });
        pos += 2;
        continue;
      }
      flushWord();
      tokens.push({ kind: 'op', value: '|' });
      pos++;
      continue;
    }
    if (c === ';') {
      flushWord();
      tokens.push({ kind: 'op', value: ';' });
      pos++;
      continue;
    }
    if ('(){}[]'.indexOf(c) >= 0) return fail('block');
    // powershell 停止解析符（必须在独立词边界）
    if (
      !posix &&
      !word &&
      text.startsWith('--%', pos) &&
      (pos + 3 >= text.length || WORD_STOP.test(text[pos + 3]))
    ) {
      return fail('stop-parsing');
    }

    const r = parseWord(pos);
    if (!r.ok) return r;
    if (!r.word) {
      pos++; // 兜底，避免死循环
      continue;
    }
    word = r.word;
    pos = r.next;
  }

  flushWord();
  return { ok: true, tokens, sawRedirect };
}

// ---------- 步骤 C：切段与段解析 ----------

/** 按 op token 切段，并记录每段前后的分隔符与是否出现过无害重定向 */
function splitSegments(tokens) {
  const segs = [];
  let words = [];
  let hasRedirect = false;
  let before = null;
  for (const tk of tokens) {
    if (tk.kind === 'word') {
      words.push(tk);
      continue;
    }
    if (tk.kind === 'redir') {
      hasRedirect = true;
      continue;
    }
    segs.push({ words, hasRedirect, before, after: tk.value });
    words = [];
    hasRedirect = false;
    before = tk.value;
  }
  segs.push({ words, hasRedirect, before, after: null });
  return segs;
}

/** posix：前缀连续赋值词进 env，其余进 argv */
function parsePosixSegments(segs) {
  const commands = [];
  for (const seg of segs) {
    const env = {};
    let i = 0;
    for (; i < seg.words.length; i++) {
      const w = seg.words[i];
      if (!w.hasUnquotedEq || w.eqLeftQuoted) break;
      const left = w.value.slice(0, w.eqIndex);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(left)) break;
      env[left] = w.value.slice(w.eqIndex + 1);
    }
    const argv = seg.words.slice(i).map((w) => w.value);
    if (argv.length === 0) return fail('assignment-only');
    commands.push({ env, argv });
  }
  return { ok: true, commands };
}

/** powershell：识别独立 $env:NAME=VALUE 赋值段 */
function psEnvAssignOf(words) {
  const nameRe = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i;

  // 1 词：$env:NAME=VALUE（值内不得含未转义变量；仅要求 '=' 左边非引号且合法）
  if (words.length === 1) {
    const w = words[0];
    if (!w.hasUnquotedEq || w.eqLeftQuoted) return null;
    const m = nameRe.exec(w.value.slice(0, w.eqIndex));
    if (!m) return null;
    if (w.hasDollarVarAfterEq) return null;
    return { name: m[1], value: w.value.slice(w.eqIndex + 1) };
  }

  // 3 词：$env:NAME = VALUE
  if (words.length === 3) {
    const [w0, w1, w2] = words;
    if (w0.quoted || w1.quoted || w1.value !== '=') return null;
    const m = nameRe.exec(w0.value);
    if (!m) return null;
    if (w2.hasDollarVar) return null;
    return { name: m[1], value: w2.value };
  }

  // 2 词：$env:NAME= VALUE 或 $env:NAME =VALUE
  if (words.length === 2) {
    const [w0, w1] = words;
    if (w0.quoted) return null;
    const m1 = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=$/i.exec(w0.value);
    if (m1) {
      if (w1.hasDollarVar) return null;
      return { name: m1[1], value: w1.value };
    }
    const m2 = nameRe.exec(w0.value);
    if (m2) {
      if (!w1.hasUnquotedEq || w1.eqIndex !== 0 || w1.eqLeftQuoted) return null;
      if (w1.hasDollarVarAfterEq) return null;
      return { name: m2[1], value: w1.value.slice(1) };
    }
    return null;
  }

  return null;
}

/** powershell：赋值段累积 inheritedEnv，普通命令段展开 env 并检查变量 */
function parsePsSegments(segs) {
  const commands = [];
  const inherited = new Map(); // key 为小写名，保证 env 大小写不敏感
  let lastWasAssign = false;

  for (const seg of segs) {
    const assign = psEnvAssignOf(seg.words);
    if (assign) {
      // 赋值段不能在管道一端，也不能携带重定向（如 `$env:A=1 2>&1` 不做白名单放宽）。
      if (seg.before === '|' || seg.after === '|' || seg.hasRedirect) return fail('invalid-env-assign');
      inherited.set(assign.name.toLowerCase(), { name: assign.name, value: assign.value });
      lastWasAssign = true;
      continue;
    }

    lastWasAssign = false;
    // 普通命令中出现变量展开即拒绝
    for (const w of seg.words) {
      if (w.hasDollarVar) return fail('variable-expansion');
    }
    const env = {};
    for (const item of inherited.values()) env[item.name] = item.value;
    commands.push({ env, argv: seg.words.map((w) => w.value) });
  }

  if (commands.length === 0 || lastWasAssign) return fail('assignment-only');
  return { ok: true, commands };
}

// ---------- 入口 ----------

/**
 * 解析单行命令。
 * @param {string} command 原始命令文本
 * @param {'posix'|'powershell'} shellKind shellKindOf 的结果
 * @returns {{ok: true, commands: Array<{env: Record<string,string>, argv: string[]}>} | {ok: false, reason: string}}
 */
export function parseCommand(command, shellKind) {
  // 步骤 A：输入预检
  if (typeof command !== 'string') return fail('not-a-string');
  if (shellKind !== 'posix' && shellKind !== 'powershell') return fail('unknown-shell');
  const text = command.replace(/[\r\n]+$/, '').trim();
  if (text === '') return fail('empty');
  if (/[\r\n]/.test(text)) return fail('multiline');

  // 步骤 B：单遍 Lexer
  const lexed = tokenize(text, shellKind);
  if (!lexed.ok) return lexed;
  if (lexed.tokens.length === 0) return fail(lexed.sawRedirect ? 'empty-segment' : 'empty');

  // 步骤 C：切段并做空段校验
  const segs = splitSegments(lexed.tokens);
  const lastSeg = segs[segs.length - 1];
  if (lastSeg.after === null && lastSeg.before !== null && lastSeg.words.length === 0 && !lastSeg.hasRedirect) {
    if (lastSeg.before === ';') {
      segs.pop(); // 行尾单个 ; 允许
    } else {
      return fail('empty-segment'); // 行尾 | / |& / && / ||
    }
  }
  for (const seg of segs) {
    if (seg.words.length === 0) return fail('empty-segment');
  }

  return shellKind === 'posix' ? parsePosixSegments(segs) : parsePsSegments(segs);
}
