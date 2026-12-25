import type { Dispatch } from 'react';
import { Flame } from 'lucide-react';
import type { EpisodeItem } from '../../types.ts';
import { Button, Field, Modal } from '../ui/index.ts';
import type { MemoriesModalAction, MemoriesModalState } from './memoriesReducer.ts';

export function MemoryModals({
  state,
  dispatch,
  onSaveEpisode,
  onSaveSemantic,
  onCreateSemantic,
  onPreviewForget,
  onExecuteForget,
}: {
  state: MemoriesModalState;
  dispatch: Dispatch<MemoriesModalAction>;
  onSaveEpisode: () => void;
  onSaveSemantic: () => void;
  onCreateSemantic: () => void;
  onPreviewForget: () => void;
  onExecuteForget: () => void;
}) {
  const { activeModal, saving, error, epForm, semEditText, createForm, forgetForm, forgetPreview } = state;
  const close = () => dispatch({ type: 'closeModal' });

  if (activeModal === 'editEp') {
    return (
      <Modal title="订正情景记忆（原始消息保持只读）" closeDisabled={saving} onClose={close}>
        <div className="space-y-3 text-xs">
          <Field label="话题标题 (topic)">
            {(id) => (
              <input
                id={id}
                value={epForm.topic}
                onChange={(e) => dispatch({ type: 'updateEpForm', patch: { topic: e.target.value } })}
                className="hairline-input w-full px-3 py-2 text-sm"
              />
            )}
          </Field>
          <Field label="情景摘要 (summary)">
            {(id) => (
              <textarea
                id={id}
                rows={4}
                value={epForm.summary}
                onChange={(e) => dispatch({ type: 'updateEpForm', patch: { summary: e.target.value } })}
                className="hairline-input w-full px-3 py-2 text-sm"
              />
            )}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="事件状态 (outcome)">
              {(id) => (
                <select
                  id={id}
                  value={epForm.outcome}
                  onChange={(e) => dispatch({ type: 'updateEpForm', patch: { outcome: e.target.value as EpisodeItem['outcome'] } })}
                  className="hairline-input w-full px-3 py-2 text-xs"
                >
                  <option value="resolved">已解决 (resolved)</option>
                  <option value="ongoing">进行中 (ongoing)</option>
                  <option value="open_question">待定问题 (open_question)</option>
                  <option value="casual">日常闲聊 (casual)</option>
                </select>
              )}
            </Field>
            <Field label="显著性评分 (1..5)">
              {(id) => (
                <input
                  id={id}
                  type="number"
                  min={1}
                  max={5}
                  value={epForm.salienceScore}
                  onChange={(e) => dispatch({ type: 'updateEpForm', patch: { salienceScore: Number(e.target.value) } })}
                  className="hairline-input w-full px-3 py-2 font-mono-num text-xs"
                />
              )}
            </Field>
          </div>
          <label className="flex items-center gap-2 rounded-lg bg-[var(--bg-elevated)] p-2.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              disabled={epForm.salienceScore < 3}
              checked={epForm.salienceScore >= 3 && epForm.reextract}
              onChange={(e) => dispatch({ type: 'updateEpForm', patch: { reextract: e.target.checked } })}
            />
            {epForm.salienceScore >= 3
              ? '保存后同时将该情景标记为「待重提炼下游语义」（不自动覆写已加锁的语义记忆）'
              : '仅显著性 ≥ 3 的情景会入队下游语义提炼（低显著性情景将在周期全局反思中处理）'}
          </label>
          {error && (
            <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-xs text-[var(--accent-danger)]">
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" size="sm" onClick={close} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" size="sm" loading={saving} onClick={onSaveEpisode}>
              {saving ? '保存中...' : '保存订正'}
            </Button>
          </div>
        </div>
      </Modal>
    );
  }

  if (activeModal === 'editSem') {
    return (
      <Modal title="编辑语义记忆（自动写入 edited_at 锁定）" closeDisabled={saving} onClose={close}>
        <div className="space-y-3 text-xs">
          <Field label="语义记忆内容">
            {(id) => (
              <textarea
                id={id}
                rows={4}
                value={semEditText}
                onChange={(e) => dispatch({ type: 'setSemEditText', text: e.target.value })}
                className="hairline-input w-full px-3 py-2 text-sm"
              />
            )}
          </Field>
          {error && (
            <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-xs text-[var(--accent-danger)]">
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={close} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" size="sm" loading={saving} onClick={onSaveSemantic}>
              {saving ? '保存中...' : '保存并锁定'}
            </Button>
          </div>
        </div>
      </Modal>
    );
  }

  if (activeModal === 'createSem') {
    return (
      <Modal title="手工新增语义记忆" closeDisabled={saving} onClose={close}>
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <Field label="记忆作用域">
              {(id) => (
                <select
                  id={id}
                  value={createForm.scopeType}
                  onChange={(e) => {
                    const next = e.target.value as 'dm' | 'group_member' | 'group';
                    dispatch({
                      type: 'updateCreateForm',
                      patch: {
                        scopeType: next,
                        category: next === 'group' ? 'group_context' : 'user_profile',
                      },
                    });
                  }}
                  className="hairline-input w-full px-3 py-2"
                >
                  <option value="dm">私聊记忆 (dm)</option>
                  <option value="group_member">群内个人记忆 (group_member)</option>
                  <option value="group">群共享上下文 (group)</option>
                </select>
              )}
            </Field>
            <Field label="分类">
              {(id) => (
                <select
                  id={id}
                  value={createForm.category}
                  onChange={(e) =>
                    dispatch({
                      type: 'updateCreateForm',
                      patch: { category: e.target.value as typeof createForm.category },
                    })
                  }
                  className="hairline-input w-full px-3 py-2"
                >
                  {createForm.scopeType !== 'group' && <option value="user_profile">个体画像</option>}
                  {createForm.scopeType === 'group' && <option value="group_context">群体语境</option>}
                  <option value="domain_fact">领域事实</option>
                </select>
              )}
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="会话 ID (chatId)">
              {(id) => (
                <input
                  id={id}
                  value={createForm.chatId}
                  onChange={(e) => dispatch({ type: 'updateCreateForm', patch: { chatId: e.target.value } })}
                  placeholder="QQ号或群号"
                  className="hairline-input w-full px-3 py-2 font-mono-num"
                />
              )}
            </Field>
            {(createForm.scopeType === 'group_member' || (createForm.scopeType === 'dm' && createForm.category === 'user_profile')) && (
              <Field label={createForm.scopeType === 'dm' ? '主体用户 ID（可选，留空为对方）' : '主体用户 ID (subjectId)'}>
                {(id) => (
                  <input
                    id={id}
                    value={createForm.subjectId}
                    onChange={(e) => dispatch({ type: 'updateCreateForm', patch: { subjectId: e.target.value } })}
                    placeholder={createForm.scopeType === 'dm' ? '留空默认取会话 ID，可填机器人 ID' : '成员 QQ号'}
                    className="hairline-input w-full px-3 py-2 font-mono-num"
                  />
                )}
              </Field>
            )}
            {createForm.category === 'user_profile' && (
              <Field label="画像子维度">
                {(id) => (
                  <select
                    id={id}
                    value={createForm.subCategory}
                    onChange={(e) =>
                      dispatch({
                        type: 'updateCreateForm',
                        patch: { subCategory: e.target.value as typeof createForm.subCategory },
                      })
                    }
                    className="hairline-input w-full px-3 py-2"
                  >
                    <option value="identity">身份属性 (identity)</option>
                    <option value="personal_fact">个人事实 (personal_fact)</option>
                    <option value="preference">偏好 (preference)</option>
                  </select>
                )}
              </Field>
            )}
          </div>
          <Field label="记忆内容">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                value={createForm.content}
                onChange={(e) => dispatch({ type: 'updateCreateForm', patch: { content: e.target.value } })}
                className="hairline-input w-full px-3 py-2 text-sm"
              />
            )}
          </Field>
          {error && (
            <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-xs text-[var(--accent-danger)]">
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={close} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" size="sm" loading={saving} onClick={onCreateSemantic}>
              {saving ? '创建中...' : '创建'}
            </Button>
          </div>
        </div>
      </Modal>
    );
  }

  if (activeModal === 'forget') {
    return (
      <Modal title="显式遗忘级联（不可逆操作）" closeDisabled={saving} onClose={close}>
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <Field label="场景类型">
              {(id) => (
                <select
                  id={id}
                  value={forgetForm.scope}
                  onChange={(e) =>
                    dispatch({
                      type: 'updateForgetForm',
                      patch: { scope: e.target.value as 'private' | 'group' },
                    })
                  }
                  className="hairline-input w-full px-3 py-2"
                >
                  <option value="group">群聊 (group)</option>
                  <option value="private">私聊 (private)</option>
                </select>
              )}
            </Field>
            <Field label="会话 ID (chatId)">
              {(id) => (
                <input
                  id={id}
                  value={forgetForm.chatId}
                  onChange={(e) => dispatch({ type: 'updateForgetForm', patch: { chatId: e.target.value } })}
                  className="hairline-input w-full px-3 py-2 font-mono-num"
                />
              )}
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="限定成员 ID（可选）">
              {(id) => (
                <input
                  id={id}
                  value={forgetForm.targetUserId}
                  onChange={(e) => dispatch({ type: 'updateForgetForm', patch: { targetUserId: e.target.value } })}
                  placeholder="留空作用于全会话"
                  className="hairline-input w-full px-3 py-2 font-mono-num"
                />
              )}
            </Field>
            <Field label="遗忘关键词">
              {(id) => (
                <input
                  id={id}
                  value={forgetForm.keyword}
                  onChange={(e) => dispatch({ type: 'updateForgetForm', patch: { keyword: e.target.value } })}
                  className="hairline-input w-full px-3 py-2"
                />
              )}
            </Field>
          </div>

          {forgetPreview && (
            <div className="rounded-lg border border-[var(--accent-danger)]/40 bg-[var(--accent-danger-soft)] p-3 text-[var(--accent-danger)]">
              <div className="mb-1 flex items-center gap-1.5 font-semibold">
                <Flame className="h-3.5 w-3.5" /> 影响范围预演
              </div>
              <div className="grid grid-cols-2 gap-1 font-mono-num text-[11px]">
                <span>将抹除原始消息：{forgetPreview.redactedEpisodesCount}</span>
                <span>将失效情景记忆：{forgetPreview.deletedEpisodesCount}</span>
                <span>将失效语义记忆：{forgetPreview.deletedSemanticCount}</span>
                <span>将失效语义图谱边：{forgetPreview.deletedSemanticEdgesCount}</span>
                <span>将失效互动信号边：{forgetPreview.invalidatedEdgesCount}</span>
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-xs text-[var(--accent-danger)]">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" size="sm" onClick={close} disabled={saving}>
              取消
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={onPreviewForget}
              className="text-[var(--accent-primary)] hover:border-[var(--accent-primary)]/45 hover:bg-[var(--accent-primary-soft)]"
            >
              预演影响范围
            </Button>
            {forgetPreview && (
              <Button variant="danger-solid" size="sm" loading={saving} onClick={onExecuteForget}>
                {saving ? '执行中...' : '确认级联遗忘'}
              </Button>
            )}
          </div>
        </div>
      </Modal>
    );
  }

  return null;
}
