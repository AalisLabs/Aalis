import { describe, expect, it } from 'vitest';
import { configSchema, resolveConfig } from '../../packages/plugin-scheduler/src/index.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';

const resolveParsedConfig = (raw: Record<string, unknown>) => resolveConfig(parseConfig(configSchema, raw));

// ════════════════════════════════════════════════════════════
// scheduler resolveConfig：静态 YAML job 的 runAt/people/timeZone 透传
//   回归此前 resolveConfig 静默丢弃这些 schema 已声明字段的 bug。
// ════════════════════════════════════════════════════════════

describe('resolveConfig 静态任务字段透传', () => {
  it.each(['', '  '])('明确写了空白任务名 %j 时拒绝配置', name => {
    expect(() => resolveParsedConfig({ jobs: [{ name, interval: 60 }] })).toThrow('名称不能为空');
  });

  it('保留 runAt / people / timeZone（此前被丢弃）', () => {
    const cfg = resolveParsedConfig({
      jobs: [
        {
          name: 'j1',
          cron: '@daily',
          content: '提醒',
          runAt: '2030-01-01T00:00:00Z',
          people: ['onebot:123', 'webui:console'],
          timeZone: 'Asia/Shanghai',
        },
      ],
    });
    expect(cfg.jobs[0]).toMatchObject({
      name: 'j1',
      runAt: '2030-01-01T00:00:00Z',
      people: ['onebot:123', 'webui:console'],
      timeZone: 'Asia/Shanghai',
    });
  });

  // resolveConfig 只做透传，不填默认——静态 YAML 的 owner 缺省补在配置载入处（见 apply()），
  // 触发路径不为空名单发明身份。守这条的是 scheduler-people-identity.test.ts。
  it('缺省字段不报错、名单留空（默认由配置载入处补，非透传层）；写 [] 的原样是空名单', () => {
    const cfg = resolveParsedConfig({
      jobs: [
        { name: 'j2', interval: 60, content: 'x' },
        { name: 'j3', interval: 60, content: 'x', people: [] },
      ],
    });
    expect(cfg.jobs[0].people).toBeUndefined();
    expect(cfg.jobs[0].timeZone).toBeUndefined();
    expect(cfg.jobs[1].people).toEqual([]);
  });

  // YAML 反序列化不受 TS 类型约束 —— schema 声明字符串列表不代表拿到的是字符串：名单里不带引号的一项（如数字）
  // 转成字符串交给载入处判写法，不留给下游的字符串方法去炸。凡是「schema 声明 string、来源是 YAML/JSON」的字段，
  // 都该有一条非字符串的用例。
  it('名单里写成数字的一项被转成字符串', () => {
    const cfg = resolveParsedConfig({ jobs: [{ name: 'j4', interval: 60, content: 'x', people: [10001] }] });
    expect(cfg.jobs[0].people).toEqual(['10001']);
  });

  it('null 不被转成字符串 "null"（那会变成一个真实存在的、谁也不是的身份）：按没写', () => {
    const cfg = resolveParsedConfig({ jobs: [{ name: 'j5', interval: 60, content: 'x', people: null }] });
    expect(cfg.jobs[0].people).toBeUndefined();
  });

  it.each([
    'cron',
    'interval',
    'runAt',
    'sessionId',
    'timeZone',
  ])('%s 类型写错时整份配置拒收并点名字段，不按剩下的字段排程', field => {
    const job = { name: 'j6', cron: '@daily', content: 'x' };
    expect(() => resolveParsedConfig({ jobs: [{ ...job, [field]: {} }] })).toThrow(`jobs[0].${field}`);
    expect(resolveParsedConfig({ jobs: [{ ...job, [field]: null }] }).jobs).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════
// persistPath 只接受 storage URI：旧的相对路径写法（data/scheduler-jobs.json）不再被归一，直接拒绝激活，
// 否则读写都抛「URI 不合法」，动态任务静默不加载、新建的只在内存里。未设或留空仍用默认值。
// ════════════════════════════════════════════════════════════
describe('resolveConfig persistPath', () => {
  it('storage URI 原样采用；未设、留空用 schema 默认值', () => {
    expect(resolveParsedConfig({ persistPath: 'data:/jobs/a.json' }).persistPath).toBe('data:/jobs/a.json');
    expect(resolveParsedConfig({ persistPath: ' data:/a.json ' }).persistPath).toBe('data:/a.json');
    expect(resolveParsedConfig({}).persistPath).toBe('data:/scheduler-jobs.json');
    expect(resolveParsedConfig({ persistPath: '' }).persistPath).toBe('data:/scheduler-jobs.json');
    expect(() => resolveParsedConfig({ persistPath: { path: 'data:/a.json' } })).toThrow(/persistPath/);
  });

  it.each([
    'data/scheduler-jobs.json',
    'scheduler-jobs.json',
  ])('非 URI 写法（%s）报配置错误，文案给出正确写法', input => {
    expect(() => resolveParsedConfig({ persistPath: input })).toThrow(
      /^persistPath=.*不是 storage URI.*data:\/scheduler-jobs\.json/,
    );
    // 配置错误不带堆栈：激活失败日志只有一行
    expect(() => resolveParsedConfig({ persistPath: input })).toThrow(expect.objectContaining({ name: 'ConfigError' }));
  });
});
