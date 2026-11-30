// ai-gw · tests/dom2md.test.mjs — tree → Markdown rules.
import { runSuite } from './lib/assert.mjs';
import { treeToMarkdown, textOf } from '../lib/dom2md.mjs';

const T = (v) => ({ t: '#text', v });

await runSuite('dom2md', async (t) => {
  t.eq(treeToMarkdown(null), '', 'empty: null tree');
  t.eq(treeToMarkdown({ t: 'div', c: [] }), '', 'empty: no content');

  t.eq(treeToMarkdown({ t: 'h2', c: [T('제목')] }), '## 제목\n', 'heading: h2');
  t.eq(treeToMarkdown({ t: 'h1', c: [T('A')] }), '# A\n', 'heading: h1');

  t.eq(
    treeToMarkdown({ t: 'p', c: [T('이 답변은 '), { t: 'strong', c: [T('굵게')] }, T(' 입니다.')] }),
    '이 답변은 **굵게** 입니다.\n',
    'inline: bold keeps spacing'
  );
  t.eq(treeToMarkdown({ t: 'p', c: [{ t: 'em', c: [T('기울임')] }] }), '*기울임*\n', 'inline: italic');
  t.eq(treeToMarkdown({ t: 'p', c: [{ t: 'code', c: [T('ls -al')] }] }), '`ls -al`\n', 'inline: code');
  t.eq(
    treeToMarkdown({ t: 'p', c: [{ t: 'a', a: { href: 'https://x.test/a' }, c: [T('링크')] }] }),
    '[링크](https://x.test/a)\n',
    'inline: link'
  );
  t.eq(
    treeToMarkdown({ t: 'p', c: [{ t: 'img', a: { src: 'https://x.test/i.png', alt: '그림' } }] }),
    '![그림](https://x.test/i.png)\n',
    'inline: image'
  );

  // impl / smart quotes are normalised, not preserved
  t.eq(treeToMarkdown({ t: 'p', c: [T('  여러   공백\u00a0테스트  ')] }), '여러 공백 테스트\n', 'text: whitespace collapsed');

  // hard break survives as backslash-newline (no trailing-space dependency)
  t.eq(treeToMarkdown({ t: 'p', c: [T('첫 줄'), { t: 'br' }, T('둘째 줄')] }), '첫 줄\\\n둘째 줄\n', 'text: br is a hard break');

  // code fence
  const fence = treeToMarkdown({
    t: 'pre',
    c: [{ t: 'code', a: { c: 'language-ts' }, c: [T('const a: number = 1;\n')] }],
  });
  t.eq(fence, '```ts\nconst a: number = 1;\n```\n', 'code: language from class');

  const plainFence = treeToMarkdown({ t: 'pre', c: [{ t: 'code', c: [T('echo hi\n')] }] });
  t.eq(plainFence, '```\necho hi\n```\n', 'code: no language');

  // code-block component (2026-11-30 defect): Gemini wraps a code answer in
  // <code-block><div.code-block><div.code-block-decoration><span>Python</span>
  // <pre><code class=code-container><span.hljs-*>…</code>. The old serializer
  // walked it inline, so the answer was stored as "Python" + `code` — the fence
  // and the language were lost. The tree below is the measured shape.
  const codeBlock = {
    t: 'div',
    a: { c: 'markdown' },
    c: [
      {
        t: 'response-element',
        c: [
          {
            t: 'code-block',
            c: [
              {
                t: 'div',
                a: { c: 'code-block' },
                c: [
                  {
                    t: 'div',
                    a: { c: 'formatted-code-block-internal-container' },
                    c: [
                      {
                        t: 'div',
                        a: { c: 'animated-opacity' },
                        c: [
                          { t: 'div', a: { c: 'code-block-decoration header-formatted' }, c: [{ t: 'span', c: [T('Python')] }, { t: 'div', a: { c: 'buttons' } }] },
                          {
                            t: 'pre',
                            c: [
                              {
                                t: 'code',
                                a: { c: 'code-container formatted' },
                                c: [
                                  { t: 'span', a: { c: 'hljs-built_in' }, c: [T('sum')] },
                                  T('('),
                                  { t: 'span', a: { c: 'hljs-built_in' }, c: [T('range')] },
                                  T('('),
                                  { t: 'span', a: { c: 'hljs-number' }, c: [T('1')] },
                                  T(', '),
                                  { t: 'span', a: { c: 'hljs-number' }, c: [T('11')] },
                                  T('))\n'),
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { t: 'p', c: [T('위 코드가 한 줄짜리 답니다.')] },
    ],
  };
  t.eq(
    treeToMarkdown(codeBlock),
    '```python\nsum(range(1, 11))\n```\n\n위 코드가 한 줄짜리 답니다.\n',
    'code: <code-block> component fenced, header label becomes the info string'
  );

  // A code-block without a header label still fences (language from the <code> class).
  const codeBlockNoHeader = {
    t: 'code-block',
    c: [{ t: 'div', c: [{ t: 'pre', c: [{ t: 'code', a: { c: 'language-js' }, c: [T('let a = 1;\n')] }] }] }],
  };
  t.eq(treeToMarkdown(codeBlockNoHeader), '```js\nlet a = 1;\n```\n', 'code: component language from class');

  // A header label is metadata, not body: it never survives as a paragraph of its own.
  t.ok(!/^Python$/m.test(treeToMarkdown(codeBlock)), 'code: header label is not a body line');

  // lists
  const ul = treeToMarkdown({
    t: 'ul',
    c: [
      { t: 'li', c: [T('하나')] },
      { t: 'li', c: [T('둘'), { t: 'ul', c: [{ t: 'li', c: [T('둘-1')] }] }] },
    ],
  });
  t.eq(ul, '- 하나\n- 둘\n  - 둘-1\n', 'list: nested unordered');

  const ol = treeToMarkdown({
    t: 'ol',
    c: [{ t: 'li', c: [T('첫째')] }, { t: 'li', c: [T('둘째')] }],
  });
  t.eq(ol, '1. 첫째\n2. 둘째\n', 'list: ordered numbering');

  const deep = treeToMarkdown({
    t: 'ol',
    c: [{ t: 'li', c: [T('a'), { t: 'ol', c: [{ t: 'li', c: [T('a.1')] }] }] }],
  });
  t.eq(deep, '1. a\n  1. a.1\n', 'list: nested ordered indent');

  // multi-line list item continuation
  const cont = treeToMarkdown({
    t: 'ul',
    c: [{ t: 'li', c: [{ t: 'p', c: [T('긴 항목')] }, { t: 'p', c: [T('이어지는 문단')] }] }],
  });
  t.eq(cont, '- 긴 항목\n  이어지는 문단\n', 'list: paragraph continuation indented');

  // quote
  t.eq(
    treeToMarkdown({ t: 'blockquote', c: [{ t: 'p', c: [T('인용')] }, { t: 'p', c: [T('둘째')] }] }),
    '> 인용\n>\n> 둘째\n',
    'quote: paragraphs join with >'
  );

  // table
  const table = treeToMarkdown({
    t: 'table',
    c: [
      { t: 'thead', c: [{ t: 'tr', c: [{ t: 'th', c: [T('항목')] }, { t: 'th', c: [T('값')] }] }] },
      { t: 'tbody', c: [{ t: 'tr', c: [{ t: 'td', c: [T('a | b')] }, { t: 'td', c: [T('1')] }] }] },
    ],
  });
  t.eq(table, '| 항목 | 값 |\n| --- | --- |\n| a \\| b | 1 |\n', 'table: header, separator, escaped pipe');

  // hr
  t.eq(treeToMarkdown({ t: 'div', c: [{ t: 'p', c: [T('위')] }, { t: 'hr' }, { t: 'p', c: [T('아래')] }] }),
    '위\n\n---\n\n아래\n', 'block: hr between paragraphs');

  // container divs don't add noise
  t.eq(treeToMarkdown({ t: 'div', c: [{ t: 'div', c: [{ t: 'p', c: [T('깊이')] }] }] }), '깊이\n', 'block: nested containers flatten');

  // textOf used by inline/extraction
  t.eq(textOf({ t: 'p', c: [T('a'), { t: 'b', c: [T('b')] }] }), 'ab', 'textOf: concatenates');
});
