import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialMemoriesModalState, memoriesModalReducer } from '../src/components/memories/memoriesReducer.ts';

test('memoriesModalReducer clears stale forget preview when forget form changes', () => {
  let state = memoriesModalReducer(initialMemoriesModalState, { type: 'openForget' });
  state = memoriesModalReducer(state, {
    type: 'updateForgetForm',
    patch: { chatId: '12345', keyword: 'secret' },
  });
  state = memoriesModalReducer(state, {
    type: 'setForgetPreview',
    preview: {
      redactedEpisodesCount: 2,
      deletedEpisodesCount: 1,
      deletedSemanticCount: 3,
      deletedSemanticEdgesCount: 0,
      invalidatedEdgesCount: 1,
    },
  });
  assert.ok(state.forgetPreview);

  state = memoriesModalReducer(state, {
    type: 'updateForgetForm',
    patch: { keyword: 'other' },
  });
  assert.equal(state.forgetPreview, null);
  assert.equal(state.forgetForm.keyword, 'other');
});
