import { describe, expect, it } from 'vitest';
import authority from '../../packages/plugin-authority/src/index.js';
import sessionSettings from '../../packages/plugin-session-settings/src/index.js';
import { isTextRef } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 第一方插件写进配置文档顶层的键，要在插件定义的 hostConfigKeys 里声明说明：宿主据它向人说明这些键，没声明的说明不出来。
// 每行写一个插件与它写进顶层的键；值是映射、子键固定的，连子键一起列。标签与说明是文字对象，按读者语言渲染。
// ════════════════════════════════════════════════════════════

const WRITERS = [
  { plugin: sessionSettings, keys: { sessionConfig: ['platforms', 'platformTypes'] } },
  { plugin: authority, keys: { owners: [], deniedCapabilities: [], authorityOverrides: [], authorityGroups: [] } },
];

describe('插件写进配置文档顶层的键带说明', () => {
  for (const { plugin, keys } of WRITERS) {
    it(`${plugin.name}：声明它写的每个顶层键与子键，标签与说明都是文字对象`, () => {
      const notes = plugin.hostConfigKeys ?? {};
      expect(Object.keys(notes)).toEqual(Object.keys(keys));
      for (const [key, fields] of Object.entries(keys)) {
        const note = notes[key];
        expect(isTextRef(note.label) && isTextRef(note.description), key).toBe(true);
        expect(Object.keys(note.fields ?? {}), key).toEqual(fields);
        for (const [name, field] of Object.entries(note.fields ?? {})) {
          expect(isTextRef(field.label) && isTextRef(field.description), `${key}.${name}`).toBe(true);
        }
      }
    });
  }
});
