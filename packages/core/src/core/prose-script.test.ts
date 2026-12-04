import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { docScripts, proseLines, readRepoScripts, scriptMismatch } from './prose-script.js';

// eslint-disable-next-line unicorn/prefer-uint8array-base64 -- Uint8Array#toBase64 is not in Node 22, which CI runs
const base64 = (text: string) => Buffer.from(text).toString('base64');

const ENGLISH_README =
  '# Parser\n\nA small parser for configuration files. It reads YAML and TOML and reports errors with line numbers.\n';
const CHINESE_README =
  '# 解析器\n\n一个用于配置文件的小型解析器。它读取配置并在出错时报告行号。欢迎提交问题和合并请求。\n';

describe('proseLines', () => {
  it('drops fenced code, blockquotes, inline code, URLs, tags, comments and identifiers', () => {
    const text = [
      'Fixed the crash.',
      '```',
      '错误代码',
      '```',
      '> 引用的维护者原话',
      'See `解析器.parse()` at https://example.com/文档 <b>粗体</b> <!-- 注释 -->',
      'Renamed 解析_器 and calls 配置.加载 now.',
    ].join('\n');
    expect(proseLines(text)).toEqual(['Fixed the crash.', 'See at 粗体', 'Renamed and calls now.']);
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

  it('flags a Latin-script body for a repo that writes in Han/Kana', () => {
    const text = 'This change fixes the crash when the configuration file is empty.';
    expect(scriptMismatch(text, ['Han/Kana'])?.foreign).toEqual(['Latin']);
  });

  it('flags a Cyrillic body for an English repo', () => {
    expect(scriptMismatch('Исправлена ошибка при пустом конфигурационном файле.', ['Latin'])?.foreign).toEqual([
      'Cyrillic',
    ]);
  });
});

describe('docScripts', () => {
  it('reads one script from single-language docs', () => {
    expect(docScripts(ENGLISH_README)).toEqual(['Latin']);
    expect(docScripts(CHINESE_README)).toEqual(['Han/Kana']);
  });

  it('accepts both scripts of bilingual docs', () => {
    expect(docScripts(`${ENGLISH_README}\n${CHINESE_README}`)).toEqual(['Latin', 'Han/Kana']);
  });

  it('returns null for docs with too little prose', () => {
    expect(docScripts('# x\n\n```sh\nnpm i x\n```\n')).toBeNull();
  });
});

function octokitWith(readme: string | Error): Octokit {
  const getReadme = vi.fn(() =>
    typeof readme === 'string'
      ? Promise.resolve({ data: { content: base64(readme) }, headers: {} })
      : Promise.reject(readme),
  );
  const getContent = vi.fn(() => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 })));
  return { repos: { getReadme, getContent } } as unknown as Octokit;
}

describe('readRepoScripts', () => {
  it('reads the scripts from the README', async () => {
    const octokit = octokitWith(CHINESE_README);
    await expect(readRepoScripts(octokit, 'o', 'zh')).resolves.toEqual({
      scripts: ['Han/Kana'],
      isDefault: false,
    });
  });

  it('assumes English when the docs cannot be read', async () => {
    const octokit = octokitWith(new Error('rate limited'));
    await expect(readRepoScripts(octokit, 'o', 'down')).resolves.toEqual({
      scripts: ['Latin'],
      isDefault: true,
    });
  });
});
