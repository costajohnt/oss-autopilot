import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { DEFAULT_CLAIM_MESSAGE } from '../commands/comments.js';
import {
  describeMismatch,
  docScripts,
  proseLines,
  readRepoScripts,
  scriptMismatch,
  titleMismatch,
} from './prose-script.js';

// eslint-disable-next-line unicorn/prefer-uint8array-base64 -- Uint8Array#toBase64 is not in Node 22, which CI runs
const base64 = (text: string) => Buffer.from(text).toString('base64');

const ENGLISH_README =
  '# Parser\n\nA small parser for configuration files. It reads YAML and TOML and reports errors with line numbers.\n';
const CHINESE_README =
  '# 解析器\n\n一个用于配置文件的小型解析器。它读取配置并在出错时报告行号。欢迎提交问题和合并请求。\n';
const JAPANESE_README =
  '# パーサー\n\nこのライブラリは設定ファイルを読み込むための小さなパーサーです。問題の報告を歓迎します。\n';
const KOREAN_README =
  '# 파서\n\n이 라이브러리는 설정 파일을 읽는 작은 파서입니다. 문제 보고와 풀 리퀘스트를 환영합니다.\n';
const RUSSIAN_README =
  '# Парсер\n\nНебольшой парсер для конфигурационных файлов. Он читает YAML и TOML и сообщает об ошибках с номерами строк.\n';
// A Chinese README that writes code names straight into its sentences, with no spaces around them.
const CHINESE_README_WITH_CODE =
  '# 解析器\n\n基于Node.js的配置解析器，读取config.yaml并报告错误。贡献前请阅读CONTRIBUTING.md，入口在src/index.ts，调用parse()即可。\n';
const ENGLISH_REPLY = 'Thanks for the review! I moved the check into the loader and added a test for the empty file.';

describe('proseLines', () => {
  it('drops fenced code, blockquotes, inline code, URLs, tags, comments and identifiers', () => {
    const text = [
      'Fixed the crash.',
      '```',
      '错误代码',
      '```',
      '> 引用的维护者原话',
      'See `解析器.parse()` at https://example.com/docs <b>粗体</b> <!-- 注释 -->',
      'Renamed max_retries and calls config.load() now.',
    ].join('\n');
    expect(proseLines(text)).toEqual(['Fixed the crash.', 'See at 粗体', 'Renamed and calls now.']);
  });

  it('removes an identifier inside unspaced CJK text, not the sentence around it', () => {
    expect(proseLines('本次修改调整了max_retries的默认值。')).toEqual(['本次修改调整了 的默认值。']);
  });

  it('keeps the text after a fence that never closes', () => {
    expect(proseLines('Intro.\n```\n修复了解析器的问题')).toEqual(['Intro.', '```', '修复了解析器的问题']);
  });
});

describe('scriptMismatch', () => {
  it('passes a mostly-English comment with a Chinese name and a quoted error in prose', () => {
    const text =
      'Thanks 张伟 for the report! The error 配置错误 came from the loader, which now checks for an empty file first.';
    expect(scriptMismatch(text, ['Latin'])).toBeNull();
  });

  it('passes a short comment with one foreign word', () => {
    expect(scriptMismatch('Thanks, 谢谢!', ['Latin'])).toBeNull();
  });

  it('ignores another script inside code blocks and inline identifiers', () => {
    const text =
      'The fix renames the field.\n\n```ts\nconst 字段 = 读取配置();\n```\n\nSee `用户名称` and `错误信息` in the schema.';
    expect(scriptMismatch(text, ['Latin'])).toBeNull();
  });

  it('flags a Chinese body sprinkled with English terms', () => {
    const mismatch = scriptMismatch('修复了 parser 在 blank input 时的 crash 问题', ['Latin']);
    expect(mismatch?.foreign).toEqual(['Han/Kana']);
    expect(mismatch?.excerpt).toContain('修复了');
  });

  it.each([
    ['snake_case', '本次修改调整了max_retries的默认值，并修复了超时后连接未关闭的问题。同时更新了文档说明。'],
    ['a dot between CJK words', '修复了解析器.在输入为空时崩溃的问题'],
    ['slashes for sentence ends', '修复了解析器在输入为空时崩溃的问题/同时更新了文档说明/补充了单元测试'],
    ['a call', '调用parse()之后会返回空列表，修复了崩溃问题'],
    ['a dotted file name', '更新了config.yaml中的默认超时设置，并修复了崩溃问题'],
    ['a path', '修改了src/index.ts里的入口逻辑，并修复了崩溃问题'],
  ])('flags unspaced Chinese with %s for an English repo', (_name, text) => {
    expect(scriptMismatch(text, ['Latin'])?.foreign).toEqual(['Han/Kana']);
  });

  it('flags Chinese after a fence that never closes', () => {
    const text = '```\n修复了解析器在输入为空时崩溃的问题。现在空输入会返回一个空列表。';
    expect(scriptMismatch(text, ['Latin'])?.foreign).toEqual(['Han/Kana']);
  });

  it('flags a Cyrillic body for an English repo', () => {
    expect(scriptMismatch('Исправлена ошибка при пустом конфигурационном файле.', ['Latin'])?.foreign).toEqual([
      'Cyrillic',
    ]);
  });

  it('never flags Latin-script text, even for a repo whose docs are in Han/Kana', () => {
    expect(
      scriptMismatch('This change fixes the crash when the configuration file is empty.', ['Han/Kana']),
    ).toBeNull();
  });

  it.each([
    ['Chinese', CHINESE_README],
    ['Japanese', JAPANESE_README],
    ['Korean', KOREAN_README],
    ['Russian', RUSSIAN_README],
  ])('passes the default claim message and an English reply into %s-only docs', (_name, readme) => {
    const accepted = docScripts(readme) ?? [];
    expect(accepted).not.toContain('Latin');
    expect(scriptMismatch(DEFAULT_CLAIM_MESSAGE, accepted)).toBeNull();
    expect(scriptMismatch(ENGLISH_REPLY, accepted)).toBeNull();
  });
});

describe('titleMismatch', () => {
  it.each([
    'Add 微信支付 support',
    'Support 微信支付',
    'Fix 繁體中文 typo',
    'feat(i18n): add 简体中文 and 繁體中文 locales',
    'Rename 设置 to 偏好设置',
    'Add 简体中文',
    'fix: handle 中文 filenames',
    'docs: translate README to 简体中文',
    'feat: support Кириллица in slugs',
    'fix: crash on عربى input',
    'Update 日本語 locale strings',
    'feat: add 繁體中文 translation',
    'i18n: add 한국어 locale',
    'docs: add Русский README',
    'Add WeChat Pay (微信支付) support',
    'Add 日本語 docs',
    'Add Українська locale',
  ])('passes the English title %j for an English repo', (title) => {
    expect(titleMismatch(title, ['Latin'])).toBeNull();
  });

  it.each([
    'fix: 修复空输入时解析器崩溃',
    '修复解析器崩溃',
    'fix(parser): 修复空输入崩溃',
    'feat: 新增配置项',
    'fix: исправить разбор',
    '파서 충돌 수정',
    // Only a non-Latin name after the prefix: refused, the title says nothing in English.
    'feat: 微信支付',
  ])('refuses the title %j for an English repo', (title) => {
    expect(titleMismatch(title, ['Latin'])).not.toBeNull();
  });
});

describe('describeMismatch', () => {
  it('names the scripts, points quoted logs to a fence or blockquote, and names the CLI override', () => {
    const text = 'I get this error when running the build:\n错误：无法找到模块，请检查配置文件路径\nAny idea?';
    const mismatch = scriptMismatch(text, ['Latin']);
    const message = mismatch && describeMismatch('o/r', { scripts: ['Latin'], isDefault: false }, mismatch);
    expect(message).toContain('o/r writes in Latin script');
    expect(message).toContain('is in Han/Kana script');
    expect(message).toContain('a ``` code fence or a > blockquote');
    expect(message).toContain(
      "Only if the user confirms the repo's language was misjudged, they can post from the terminal with --allow-script-mismatch.",
    );
    expect(message).toContain('错误：无法找到模块');
  });
});

describe('docScripts', () => {
  it('reads one script from single-language docs', () => {
    expect(docScripts(ENGLISH_README)).toEqual(['Latin']);
    expect(docScripts(CHINESE_README)).toEqual(['Han/Kana']);
  });

  it('reads a Chinese README that writes code names without spaces as Han/Kana, and passes a Chinese reply', () => {
    const accepted = docScripts(CHINESE_README_WITH_CODE);
    expect(accepted).toEqual(['Han/Kana']);
    expect(scriptMismatch('感谢审查！我已经把检查移到了加载器里，并为空文件补充了测试。', accepted ?? [])).toBeNull();
  });

  it('accepts both scripts of bilingual docs', () => {
    expect(docScripts(`${ENGLISH_README}\n${CHINESE_README}`)).toEqual(['Latin', 'Han/Kana']);
  });

  it('returns null for docs with too little prose', () => {
    expect(docScripts('# x\n\n```sh\nnpm i x\n```\n')).toBeNull();
  });
});

function octokitWith(readme: string | Error, contributing?: { path: string; text: string }): Octokit {
  const getReadme = vi.fn(() =>
    typeof readme === 'string'
      ? Promise.resolve({ data: { content: base64(readme) }, headers: {} })
      : Promise.reject(readme),
  );
  const contributingUrl = contributing && `https://api.github.com/repos/o/r/contents/${contributing.path}`;
  const getCommunityProfileMetrics = vi.fn(() =>
    Promise.resolve({
      data: { files: { contributing: contributingUrl ? { url: contributingUrl } : null } },
      headers: {},
    }),
  );
  const getContent = vi.fn(({ path }: { path: string }) =>
    path === contributing?.path
      ? Promise.resolve({ data: { content: base64(contributing.text) }, headers: {} })
      : Promise.reject(Object.assign(new Error('Not Found'), { status: 404 })),
  );
  return { repos: { getReadme, getContent, getCommunityProfileMetrics } } as unknown as Octokit;
}

describe('readRepoScripts', () => {
  it('reads the scripts from the README', async () => {
    const octokit = octokitWith(CHINESE_README);
    await expect(readRepoScripts(octokit, 'o', 'zh')).resolves.toEqual({
      scripts: ['Han/Kana'],
      isDefault: false,
    });
  });

  it('reads CONTRIBUTING wherever the community profile finds it', async () => {
    const octokit = octokitWith('# x\n', { path: 'docs/CONTRIBUTING.md', text: CHINESE_README });
    await expect(readRepoScripts(octokit, 'o', 'zh-docs')).resolves.toEqual({
      scripts: ['Han/Kana'],
      isDefault: false,
    });
    expect(octokit.repos.getContent).toHaveBeenCalledWith(expect.objectContaining({ path: 'docs/CONTRIBUTING.md' }));
  });

  it('assumes English when the docs cannot be read', async () => {
    const octokit = octokitWith(new Error('rate limited'));
    await expect(readRepoScripts(octokit, 'o', 'down')).resolves.toEqual({
      scripts: ['Latin'],
      isDefault: true,
    });
  });
});
