import { INGESTION_DEFAULTS } from '../../../../src/config/constraints.ts';
import { Field } from '../ui/index.ts';

function formatIdList(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.map((item) => String(item)).join('\n');
}

function parseIdList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export function IngestionAccessCard({
  ingestionValue,
  onUpdateField,
}: {
  ingestionValue: (field: string, fallback: unknown) => unknown;
  onUpdateField: (field: string, value: unknown) => void;
}) {
  return (
    <div className="panel-card space-y-3 p-4 text-xs lg:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-semibold">采集准入名单</div>
        <label className="flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            checked={ingestionValue('enabled', INGESTION_DEFAULTS.enabled) !== false}
            onChange={(e) => onUpdateField('enabled', e.target.checked)}
          />
          启用该机器人入站采集
        </label>
      </div>
      <p className="text-[11px] text-[var(--text-muted)]">
        判定优先级：本开关 → 群聊/私聊名单模式（仅白名单：只采集列出的 ID；拦截黑名单：排除列出的
        ID）。每行或逗号分隔填写一个 ID。
      </p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <Field label="群聊采集模式">
            {(id) => (
              <select
                id={id}
                value={String(ingestionValue('groupMode', INGESTION_DEFAULTS.groupMode))}
                onChange={(e) => onUpdateField('groupMode', e.target.value)}
                className="hairline-input w-full px-2.5 py-1.5"
              >
                <option value="blocklist">拦截黑名单 (blocklist)</option>
                <option value="allowlist">仅白名单 (allowlist)</option>
              </select>
            )}
          </Field>
          <Field label="群聊名单">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                value={formatIdList(ingestionValue('groupIds', []))}
                onChange={(e) => onUpdateField('groupIds', parseIdList(e.target.value))}
                placeholder="例如：123456789&#10;987654321"
                className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
              />
            )}
          </Field>
        </div>
        <div className="space-y-2">
          <Field label="私聊采集模式">
            {(id) => (
              <select
                id={id}
                value={String(ingestionValue('privateMode', INGESTION_DEFAULTS.privateMode))}
                onChange={(e) => onUpdateField('privateMode', e.target.value)}
                className="hairline-input w-full px-2.5 py-1.5"
              >
                <option value="blocklist">拦截黑名单 (blocklist)</option>
                <option value="allowlist">仅白名单 (allowlist)</option>
              </select>
            )}
          </Field>
          <Field label="私聊名单">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                value={formatIdList(ingestionValue('privateIds', []))}
                onChange={(e) => onUpdateField('privateIds', parseIdList(e.target.value))}
                placeholder="例如：10001&#10;10002"
                className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
              />
            )}
          </Field>
        </div>
      </div>
    </div>
  );
}
