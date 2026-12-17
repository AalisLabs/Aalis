import { basename } from 'node:path';
import type { ConfigDocument, ConfigProvider, Logger, SecretProvider } from '@aalis/core';
import { CORE_CONFIG_SCHEMA, defaultsFrom } from '@aalis/schema-config';
import { stringify as stringifyYaml } from 'yaml';
import { renderConfigText } from './config-text.js';
import { assertAbsolute } from './data-dir.js';
import { t } from './texts.js';
import { exactInteger, openYamlFile } from './yaml-file.js';

// ============================================================
// FsYamlConfigProvider —— 从 YAML 文件加载+持久化配置
// ============================================================

/** 写进文件的顶层键：值是空数组、空映射的不写；plugins 与 disabledPlugins 总写，文档里没有 disabledPlugins 时写成空列表 */
function fileDocument(config: ConfigDocument): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    const empty =
      value !== null && typeof value === 'object' && (Array.isArray(value) ? value : Object.keys(value)).length === 0;
    if (!empty || key === 'plugins' || key === 'disabledPlugins') doc[key] = value;
  }
  doc.disabledPlugins ??= [];
  return doc;
}

interface FsYamlConfigProviderResult {
  /** 当前快照（交给 `createHost` 的 `config.initial`） */
  config: ConfigDocument;
  /** Provider 实例（交给 `createHost` 的 `config.provider`） */
  provider: ConfigProvider;
}

/**
 * 创建一个基于 YAML 文件的 ConfigProvider。`absPath` 是配置文件的绝对路径（start 传数据目录里的主配置文件）；读写与监听中的
 * 告警记在 `logger` 上，走日志中枢而不是 console：文件日志只订阅日志中枢，脱终端部署下 stderr 进不了 logs/latest.log。
 *
 * - 同步读取 + 解析（值原样加载，不做任何替换）；文件不存在时告警并以内存默认配置启动
 * - `save()` 原子写回：键上方的整行注释按交来的说明生成，盘上那一份里各键的次序与行尾注释留着（见 config-text.ts）；
 *   写前比对盘上内容，有尚未生效的外部修改时拒写（抛 `ConfigSaveRefusedError`，只带路径）；生成的文本与盘上相同时不重写
 * - `assertSavable()` 走同一道比对、不写：宿主写密钥文件之前先问，主配置会拒写时密钥文件也不写
 * - `watch()` 监听配置文件所在目录（按文件名过滤）+ 300ms 去抖，按内容比对去重，避免自激；武装后立即核对一次
 *
 * 读写与监听的细节见 {@link openYamlFile}，与密钥文件共用。
 */
export function createFsYamlConfigProvider(absPath: string, logger: Logger): FsYamlConfigProviderResult {
  assertAbsolute('Config file path', absPath);
  const file = openYamlFile<ConfigDocument>(absPath, {
    label: t('configFile'),
    logger,
    missing: () => {
      logger.warn(`配置文件不存在（${absPath}），使用内存默认配置启动`);
      // 日志等级取 CORE_CONFIG_SCHEMA 的默认值，与配置文档补缺省同一来源
      const { logLevel } = defaultsFrom(CORE_CONFIG_SCHEMA);
      return { logLevel: logLevel as string, plugins: {} };
    },
  });
  return {
    config: file.initial,
    provider: {
      save: (config, notes) => file.save(previous => renderConfigText(fileDocument(config), previous, notes)),
      assertSavable: file.assertSavable,
      watch: file.watch,
      header: t('configHeader'),
    },
  };
}

interface FsSecretsProviderResult {
  /** 当前的键值（交给 `createHost` 的 `config.secrets.values`） */
  values: Record<string, unknown>;
  provider: SecretProvider;
  /** 给人看的称呼：文件名（交给 `createHost` 的 `config.secrets.label`） */
  label: string;
}

/**
 * 创建基于数据目录 `secrets.yaml` 的密钥存储：顶层是「键 → 值」的映射。读写、拒写与监听同配置文件，
 * 另有五处不同：文件不存在时按空映射处理、不告警（第一次保存时建出）；运行中改成空文件或只剩注释时按空映射处理；
 * 原子写的临时文件一律以 0600 创建，不沿用原文件的权限位；每次保存按交来的键值整份重新生成，不沿用盘上那一份：
 * 手写的注释（行尾注释也算）不保留，键按交来的次序写；生成的文本与盘上相同时也照写，顺带把权限位收回 0600
 * （配置文件这种情况不重写）。
 */
export function createFsSecretsProvider(absPath: string, logger: Logger): FsSecretsProviderResult {
  assertAbsolute('Secrets file path', absPath);
  const file = openYamlFile<Record<string, unknown>>(absPath, {
    label: t('secretsFile'),
    logger,
    missing: () => ({}),
    mode: 0o600,
    emptyAsMissing: true,
  });
  return {
    values: file.initial,
    provider: {
      save: values => file.save(() => stringifyYaml(values, (_key, value) => exactInteger(value), { lineWidth: 0 })),
      watch: file.watch,
    },
    label: basename(absPath),
  };
}
