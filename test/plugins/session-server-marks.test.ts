import { describe, expect, it } from 'vitest';
import { drawMarks } from '../../packages/plugin-session-server/src/marks.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';

// ════════════════════════════════════════════════════════════
// 房间里她说的话给界面看的写法（plugin-session-server 的 marks.ts）：@ 与引用标记换成的 Markdown，与昵称、原话的转义。
// 实时推送与历史怎么用它见 session-server-timeline 的用例，网页上画出来的样子见 webui-client 的 markdown 用例。
// ════════════════════════════════════════════════════════════

const asked = (content: string, nickname?: string): Message => ({
  role: 'user',
  content,
  timestamp: 1,
  metadata: { [WellKnownMetadataKeys.UserId]: '424242', [WellKnownMetadataKeys.Nickname]: nickname },
});
const draw = (text: string, quoted?: Message) => toSource(drawMarks(text, () => quoted));

describe('她说的话里的 @ 与引用标记', () => {
  it('@ 的各种写法：名字空着或只有空白的写账号，没写 id 的内容就是账号，@全体写成 @all；适配器不认的写法照原文', () => {
    const cases: Array<[string, string]> = [
      ["<at id='424242'>小明</at>", '@小明'],
      ['<at id="424242" >小明</at>', '@小明'],
      ['<at self id="10000">Aalis</at>', '@Aalis'],
      ["<at id='424242'> </at>", '@424242'],
      ['<at>424242</at>', '@424242'],
      ['<at>all</at>', '@all'],
      ["<at id=' all '>全体成员</at>", '@all'],
      ['<at id=424242>小明</at>', '<at id=424242>小明</at>'],
      ["<at id='424242'>", "<at id='424242'>"],
      ['<reply id=1/>在', '<reply id=1/>在'],
    ];
    for (const [text, drawn] of cases) expect(draw(text), text).toBe(drawn);
  });

  it('没有标记的话一字不动，有引用的话只去掉引用标记前后的空白', () => {
    expect(draw('  缩进\n\n**粗** <b> \n')).toBe('  缩进\n\n**粗** <b> \n');
    expect(draw("  甲 \n <reply id='1'/>\n 乙\n\n丙 \n", asked('原话', '小明'))).toBe(
      '甲\n\n> 引用 小明：原话\n\n乙\n\n丙',
    );
  });

  it('昵称、原话与 @ 的名字占一行，记号与裸的网址不起作用；她自己写的 Markdown 照旧', () => {
    expect(draw("**好**<reply id='1'/>[x](y)", asked('a\n# b\r\n\u2028> `c` $d$ ~~e~~ 好~', '*小*\n\n_明_'))).toBe(
      '**好**\n\n> 引用 \\*小\\* \\_明\\_：a # b > \\`c\\` \\$d\\$ \\~~e\\~~ 好~\n\n[x](y)',
    );
    expect(draw("<reply id='1'/>", asked(`甲${'\n'.repeat(80)}乙`, '小明'))).toBe('> 引用 小明：甲 乙');
    expect(draw("<at id='1'>[点](https://a.example/b_c)\n&lt;</at>")).toBe('@[点\\](`https://a.example/b_c)` \\&lt;');
    expect(
      draw("<reply id='1'/>", asked('看https://a.example/b_c?d=1&e=2，或 WWW.a.example、f_g@a.example', '小明')),
    ).toBe('> 引用 小明：看`https://a.example/b_c?d=1&e=2`，或 `WWW.a.example`、`f_g@a.example`');
  });

  it('按读者的语言写；昵称与原话不变', () => {
    const picture = { ...asked('', '小明'), metadata: { nickname: '小明', attachments: [{ kind: 'image' }] } };
    const english = (quoted?: Message) => {
      const drawn = drawMarks("<reply id='1'/>ok", () => quoted);
      return typeof drawn === 'string' ? drawn : resolveText(drawn, ['en']);
    };
    expect(english(asked('在吗', '小明'))).toBe('> Quoting 小明: 在吗\n\nok');
    expect(english(picture)).toBe('> Quoting 小明: [image]\n\nok');
    expect(english()).toBe('> Quoting a message that could not be found\n\nok');
  });
});
