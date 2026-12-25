import { useCallback, useEffect, useState } from 'react';
import { apiFetch, getErrorMessage, subscribeUnauthorized } from '../api.ts';

export interface SessionState {
  checked: boolean;
  authenticated: boolean;
  tokenSource: 'option' | 'env' | 'file';
  setupRequired: boolean;
  setupAllowed: boolean;
}

export function useSession({ onError }: { onError?: (message: string) => void } = {}) {
  const [session, setSession] = useState<SessionState>({
    checked: false,
    authenticated: false,
    tokenSource: 'file',
    setupRequired: false,
    setupAllowed: false,
  });
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const checkSession = useCallback(async () => {
    setSessionError(null);
    try {
      const res = await apiFetch<{
        authenticated: boolean;
        tokenSource: 'option' | 'env' | 'file';
        setupRequired?: boolean;
        setupAllowed?: boolean;
      }>('/auth/session');
      setSession({
        checked: true,
        authenticated: res.authenticated,
        tokenSource: res.tokenSource,
        setupRequired: Boolean(res.setupRequired),
        setupAllowed: Boolean(res.setupAllowed),
      });
    } catch (err) {
      setSessionError(getErrorMessage(err, '无法连接 WebUI 管理服务'));
    }
  }, []);

  useEffect(() => {
    void checkSession();
    return subscribeUnauthorized(() => {
      setSession((prev) => ({ ...prev, checked: true, authenticated: false }));
      setSessionNotice('登录会话已失效或服务已重启，请重新输入访问令牌。');
    });
  }, [checkSession]);

  const logout = useCallback(async (): Promise<boolean> => {
    if (loggingOut) return false;
    setLoggingOut(true);
    try {
      await apiFetch('/auth/logout', { method: 'POST', body: '{}' });
      setSession((s) => ({ ...s, authenticated: false }));
      return true;
    } catch (err) {
      onError?.(`退出登录失败: ${getErrorMessage(err)}`);
      return false;
    } finally {
      setLoggingOut(false);
    }
  }, [loggingOut, onError]);

  const clearSessionNotice = useCallback(() => {
    setSessionNotice(null);
  }, []);

  return {
    session,
    sessionError,
    sessionNotice,
    loggingOut,
    checkSession,
    logout,
    clearSessionNotice,
  };
}
