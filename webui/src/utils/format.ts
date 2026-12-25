import type { BadgeTone } from '../components/Badge.tsx';
import type { SemanticFacet } from '../types.ts';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** idx;
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatNumber(
  value: number | null | undefined,
  digits = 2,
  fallback = '—',
): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : fallback;
}

export function formatCount(value: number | null | undefined, fallback = '0'): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : fallback;
}

export function sanitizeDisplayText(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u115F\u1160\u200B-\u200F\u202A-\u202E\u2066-\u2069\u3164\uFEFF\uFFA0]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatDateWindow(startTs: number | null | undefined, endTs: number | null | undefined): string {
  if (!startTs && !endTs) return '—';
  const start = startTs ? formatTime(startTs) : '—';
  const end = endTs ? formatTime(endTs) : '—';
  const startDay = start.slice(0, 10);
  const endDay = end.slice(0, 10);
  if (startDay === endDay && startDay !== '—') {
    const startClock = start.slice(11, 16);
    const endClock = end.slice(11, 16);
    return startClock === endClock ? `${startDay} ${startClock}` : `${startDay} ${startClock} ~ ${endClock}`;
  }
  return `${startDay} ~ ${endDay}`;
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatRelative(ms: number | null | undefined): string {
  if (!ms) return '从未';
  const diff = Date.now() - ms;
  if (diff < 0) {
    const ahead = Math.ceil(-diff / 1000);
    return ahead < 60 ? `${ahead}s 后` : `${Math.ceil(ahead / 60)}m 后`;
  }
  if (diff < 60_000) return `${Math.max(1, Math.floor(diff / 1000))}s 前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m 前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h 前`;
  return `${Math.floor(diff / 86_400_000)}d 前`;
}

export function scopeLabel(scopeType: string): string {
  if (scopeType === 'dm' || scopeType === 'private') return '私聊记忆';
  if (scopeType === 'group_member') return '群内个人记忆';
  if (scopeType === 'group') return '群共享上下文';
  return scopeType;
}

export function categoryLabel(category: string, subCategory?: string | null): string {
  if (category === 'user_profile') {
    if (subCategory === 'identity') return '个体画像 · 身份属性';
    if (subCategory === 'personal_fact') return '个体画像 · 个人事实';
    if (subCategory === 'preference') return '个体画像 · 偏好';
    return '个体画像';
  }
  if (category === 'group_context') return '群体语境';
  if (category === 'domain_fact') return '领域事实';
  return category;
}

const FACET_LABELS: Record<SemanticFacet, string> = {
  real_name: '本名',
  alias: '称呼',
  group_role: '群内角色',
  gender: '性别',
  occupation: '职业',
  location: '常住地',
  timezone: '时区',
  birthday: '生日',
  external_account: '外部账号',
  comm_style: '沟通偏好',
  routine: '作息',
  group_purpose: '群定位',
  group_rule: '群规',
  group_vibe: '群氛围',
};

export function facetLabel(facet: SemanticFacet | string | null | undefined): string | null {
  if (!facet) return null;
  return (FACET_LABELS as Record<string, string>)[facet] ?? facet;
}

export function statusLabel(status: string): string {
  if (status === 'confirmed') return '已生效';
  if (status === 'tentative') return '观察期';
  if (status === 'superseded') return '已替代';
  if (status === 'expired') return '已过期';
  return status;
}

export function statusTone(status: string): BadgeTone {
  if (status === 'confirmed') return 'success';
  if (status === 'tentative') return 'tentative';
  return 'neutral';
}

export function outcomeLabel(outcome: string): string {
  if (outcome === 'resolved') return '已解决';
  if (outcome === 'ongoing') return '进行中';
  if (outcome === 'open_question') return '待定问题';
  if (outcome === 'casual') return '日常闲聊';
  return outcome;
}
