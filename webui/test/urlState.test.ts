import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDefaultUrlState,
  planUrlStateCommit,
  sameUrlAppState,
  serializeUrlState,
} from '../src/utils/urlState.ts';

test('planUrlStateCommit preserves hidden mode/layer state changes without touching browser history', () => {
  const prev = createDefaultUrlState();
  prev.nav = 'profiles';
  prev.bot = 'default:100000001';
  prev.profiles.mode = 'user';
  prev.profiles.uid = '10001';

  const next = {
    ...prev,
    profiles: {
      ...prev.profiles,
      gid: '300000002',
    },
  };

  assert.equal(sameUrlAppState(prev, next), false);
  const currentSearch = serializeUrlState(prev);
  assert.equal(serializeUrlState(next), currentSearch);

  const plan = planUrlStateCommit({
    prev,
    next,
    prevStack: [],
    nextStack: [],
    currentLocationSearch: currentSearch,
  });

  assert.equal(plan.shouldUpdateState, true);
  assert.equal(plan.shouldUpdateStack, false);
  assert.equal(plan.shouldUpdateHistory, false);
});

test('planUrlStateCommit updates history when switching to group mode with pre-selected gid', () => {
  const prev = createDefaultUrlState();
  prev.nav = 'profiles';
  prev.bot = 'default:100000001';
  prev.profiles.mode = 'user';
  prev.profiles.uid = '10001';
  prev.profiles.gid = '300000002';

  const next = {
    ...prev,
    profiles: {
      ...prev.profiles,
      mode: 'group' as const,
    },
  };

  const plan = planUrlStateCommit({
    prev,
    next,
    prevStack: [],
    nextStack: [],
    currentLocationSearch: serializeUrlState(prev),
  });

  assert.equal(plan.shouldUpdateState, true);
  assert.equal(plan.shouldUpdateHistory, true);
  assert.equal(plan.nextSearch, '?nav=profiles&bot=default%3A100000001&pmode=group&gid=300000002');
});

test('planUrlStateCommit skips identical state updates', () => {
  const prev = createDefaultUrlState();
  prev.nav = 'graph';
  prev.graph.layer = 'semantic';
  prev.graph.gid = '300000002';

  const next = {
    ...prev,
    graph: { ...prev.graph },
  };

  const plan = planUrlStateCommit({
    prev,
    next,
    prevStack: [],
    nextStack: [],
    currentLocationSearch: serializeUrlState(prev),
  });

  assert.deepEqual(plan, {
    shouldUpdateState: false,
    shouldUpdateStack: false,
    shouldUpdateHistory: false,
    nextSearch: '?nav=graph',
  });
});
