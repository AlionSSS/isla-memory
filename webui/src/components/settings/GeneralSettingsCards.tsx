import {
  DEFAULT_TIME_ZONE,
  EPISODE_RETENTION_DEFAULTS,
  EXTRACTION_DEFAULTS,
  REFLECTION_DEFAULTS,
} from '../../../../src/config/constraints.ts';
import { Field } from '../ui/index.ts';

interface GeneralSettingsCardsProps {
  scope: 'global' | 'bot';
  getInheritedField: (path: readonly string[]) => unknown;
  getDraftValue: (path: readonly string[]) => unknown;
  updateDraftPath: (path: readonly string[], value: unknown) => void;
}

function getInheritedText(
  getInheritedField: (path: readonly string[]) => unknown,
  path: readonly string[],
  fallback = '',
): string {
  const value = getInheritedField(path);
  if (value === undefined || value === null || value === '') return fallback;
  return String(value);
}

export function BaseRetentionCard({
  scope,
  getInheritedField,
  getDraftValue,
  updateDraftPath,
}: GeneralSettingsCardsProps) {
  const inheritedText = (path: readonly string[], fallback = '') => getInheritedText(getInheritedField, path, fallback);

  return (
    <div className="panel-card space-y-3 p-4 text-xs">
      <div className="text-sm font-semibold">基础、采集边界与冷存保留</div>
      <div className="grid grid-cols-2 gap-3">
        <Field label={`时区${scope === 'bot' ? '（留空跟随全局）' : ''}`}>
          {(id) => (
            <input
              id={id}
              value={String(getDraftValue(['timeZone']) ?? '')}
              onChange={(e) => updateDraftPath(['timeZone'], e.target.value)}
              placeholder={scope === 'bot' ? `跟随全局：${inheritedText(['timeZone'], DEFAULT_TIME_ZONE)}` : DEFAULT_TIME_ZONE}
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
        <Field label={`原文保留天数${scope === 'bot' ? '（留空跟随全局）' : ''}`}>
          {(id) => (
            <input
              id={id}
              type="number"
              value={String(getDraftValue(['episodeRetention', 'maxDays']) ?? '')}
              onChange={(e) =>
                updateDraftPath(['episodeRetention', 'maxDays'], e.target.value ? Number(e.target.value) : undefined)
              }
              placeholder={
                scope === 'bot'
                  ? `跟随全局：${inheritedText(['episodeRetention', 'maxDays'], String(EPISODE_RETENTION_DEFAULTS.maxDays))}`
                  : String(EPISODE_RETENTION_DEFAULTS.maxDays)
              }
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
        <Field label={`单 Bot 原文行数上限${scope === 'bot' ? '（留空跟随全局）' : ''}`}>
          {(id) => (
            <input
              id={id}
              type="number"
              value={String(getDraftValue(['episodeRetention', 'maxRowsPerBot']) ?? '')}
              onChange={(e) =>
                updateDraftPath(
                  ['episodeRetention', 'maxRowsPerBot'],
                  e.target.value ? Number(e.target.value) : undefined,
                )
              }
              placeholder={
                scope === 'bot'
                  ? `跟随全局：${inheritedText(['episodeRetention', 'maxRowsPerBot'], String(EPISODE_RETENTION_DEFAULTS.maxRowsPerBot))}`
                  : String(EPISODE_RETENTION_DEFAULTS.maxRowsPerBot)
              }
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
      </div>
      {scope === 'bot' ? (
        <Field label="允许外发公网云端模型端点（留空跟随全局）">
          {(id) => {
            const explicit = getDraftValue(['collection', 'allowExternalCloudModels']);
            const inheritedEnabled = getInheritedField(['collection', 'allowExternalCloudModels']) !== false;
            return (
              <select
                id={id}
                value={explicit === undefined ? '' : String(Boolean(explicit))}
                onChange={(e) =>
                  updateDraftPath(
                    ['collection', 'allowExternalCloudModels'],
                    e.target.value === '' ? undefined : e.target.value === 'true',
                  )
                }
                className="hairline-input w-full px-2.5 py-1.5"
              >
                <option value="">跟随全局基线（当前：{inheritedEnabled ? '启用' : '禁用'}）</option>
                <option value="true">启用</option>
                <option value="false">禁用</option>
              </select>
            );
          }}
        </Field>
      ) : (
        <label className="flex items-center gap-2 pt-1" title="collection.allowExternalCloudModels">
          <input
            type="checkbox"
            checked={getDraftValue(['collection', 'allowExternalCloudModels']) !== false}
            onChange={(e) => updateDraftPath(['collection', 'allowExternalCloudModels'], e.target.checked)}
          />
          允许外发公网云端模型端点
        </label>
      )}
    </div>
  );
}

export function ExtractionBudgetCard({
  scope,
  getInheritedField,
  getDraftValue,
  updateDraftPath,
}: GeneralSettingsCardsProps) {
  const inheritedText = (path: readonly string[], fallback = '') => getInheritedText(getInheritedField, path, fallback);

  return (
    <div className="panel-card space-y-3 p-4 text-xs">
      <div className="text-sm font-semibold">提炼调度与每日预算</div>
      <div className="grid grid-cols-2 gap-3">
        <Field label={`每日提炼调用预算 (0=无限${scope === 'bot' ? '，留空跟随全局' : ''})`}>
          {(id) => (
            <input
              id={id}
              type="number"
              value={String(getDraftValue(['triggers', 'dailyMaxLlmCalls']) ?? '')}
              onChange={(e) =>
                updateDraftPath(
                  ['triggers', 'dailyMaxLlmCalls'],
                  e.target.value !== '' ? Number(e.target.value) : undefined,
                )
              }
              placeholder={
                scope === 'bot'
                  ? `跟随全局：${inheritedText(['triggers', 'dailyMaxLlmCalls'], String(EXTRACTION_DEFAULTS.dailyMaxLlmCalls))}`
                  : String(EXTRACTION_DEFAULTS.dailyMaxLlmCalls)
              }
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
        <Field label={`轮询间隔 (毫秒${scope === 'bot' ? '，留空跟随全局' : ''})`}>
          {(id) => (
            <input
              id={id}
              type="number"
              value={String(getDraftValue(['triggers', 'pollIntervalMs']) ?? '')}
              onChange={(e) =>
                updateDraftPath(['triggers', 'pollIntervalMs'], e.target.value ? Number(e.target.value) : undefined)
              }
              placeholder={
                scope === 'bot'
                  ? `跟随全局：${inheritedText(['triggers', 'pollIntervalMs'], String(EXTRACTION_DEFAULTS.pollIntervalMs))}`
                  : String(EXTRACTION_DEFAULTS.pollIntervalMs)
              }
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
        <Field label={`全局反思周期 (天${scope === 'bot' ? '，留空跟随全局' : ''})`}>
          {(id) => (
            <input
              id={id}
              type="number"
              value={String(getDraftValue(['reflection', 'intervalDays']) ?? '')}
              onChange={(e) =>
                updateDraftPath(['reflection', 'intervalDays'], e.target.value ? Number(e.target.value) : undefined)
              }
              placeholder={
                scope === 'bot'
                  ? `跟随全局：${inheritedText(['reflection', 'intervalDays'], String(REFLECTION_DEFAULTS.intervalDays))}`
                  : String(REFLECTION_DEFAULTS.intervalDays)
              }
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
            />
          )}
        </Field>
        <Field label={`向量 ANN 开关${scope === 'bot' ? '（留空跟随全局）' : ''}`}>
          {(id) => {
            const explicit = getDraftValue(['retrieval', 'annIndex']);
            return (
              <select
                id={id}
                value={
                  scope === 'bot' ? (explicit === undefined ? '' : String(explicit)) : String(explicit ?? 'enabled')
                }
                onChange={(e) =>
                  updateDraftPath(
                    ['retrieval', 'annIndex'],
                    scope === 'bot' && e.target.value === '' ? undefined : e.target.value,
                  )
                }
                className="hairline-input w-full px-2.5 py-1.5"
              >
                {scope === 'bot' && (
                  <option value="">
                    跟随全局基线（当前：{inheritedText(['retrieval', 'annIndex'], 'enabled') === 'disabled' ? '关闭' : '启用'}）
                  </option>
                )}
                <option value="enabled">{scope === 'bot' ? '启用' : '启用（默认）'}</option>
                <option value="disabled">关闭</option>
              </select>
            );
          }}
        </Field>
      </div>
    </div>
  );
}
