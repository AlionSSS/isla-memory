import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatSummary, SubjectSummary } from '../src/types.ts';
import { buildCommandItems, filterCommandItems } from '../src/utils/commandFilter.ts';

function makeChat(idx: number, scope: 'private' | 'group' = 'group'): ChatSummary {
  return {
    scope,
    chatId: String(10000 + idx),
    title: idx === 30 ? '隐藏三十号群' : `测试群 ${idx}`,
    rawCount: idx,
    lastMessageAt: idx,
    episodeCount: 2,
    semanticCount: 3,
    tentativeCount: 1,
    collectEnabled: true,
    lastExtractAt: 0,
    skippedCount: 0,
    pendingRawRows: 0,
    lastReflectedAt: 0,
  };
}

function makeSubject(idx: number): SubjectSummary {
  return {
    userId: String(20000 + idx),
    displayName: idx === 28 ? '目标用户二十八' : `成员 ${idx}`,
    semanticCount: 4,
    tentativeCount: 0,
    paused: false,
    dmSyncEnabled: true,
  };
}

test('filterCommandItems searches full list before slicing', () => {
  const chats = Array.from({ length: 35 }, (_, i) => makeChat(i));
  const subjects = Array.from({ length: 35 }, (_, i) => makeSubject(i));
  const all = buildCommandItems(chats, subjects, {
    onNavigate: () => {},
    onOpenChatMemories: () => {},
    onOpenProfile: () => {},
  });

  const defaultList = filterCommandItems(all, '');
  assert.equal(defaultList.length, 14);

  const chatMatch = filterCommandItems(all, '隐藏三十号群');
  assert.equal(chatMatch.length, 1);
  assert.equal(chatMatch[0]?.id, 'chat-group-10030');

  const userMatch = filterCommandItems(all, '20028');
  assert.equal(userMatch.length, 1);
  assert.equal(userMatch[0]?.id, 'user-20028');
});

test('buildCommandItems routes private chats to memories and groups to profiles', () => {
  const visited: string[] = [];
  const items = buildCommandItems(
    [makeChat(1, 'private'), makeChat(2, 'group')],
    [makeSubject(1)],
    {
      onNavigate: (s) => visited.push(`nav:${s}`),
      onOpenChatMemories: (key) => visited.push(`mem:${key}`),
      onOpenProfile: (kind, id) => visited.push(`prof:${kind}:${id}`),
    },
  );

  items.find((i) => i.id === 'chat-private-10001')?.action();
  items.find((i) => i.id === 'chat-group-10002')?.action();
  items.find((i) => i.id === 'user-20001')?.action();

  assert.deepEqual(visited, [
    'mem:private:10001',
    'prof:group:10002',
    'prof:user:20001',
  ]);
});
