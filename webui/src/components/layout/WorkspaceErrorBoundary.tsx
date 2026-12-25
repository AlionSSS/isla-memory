import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '../ui/index.ts';

export class WorkspaceErrorBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Isla WebUI] render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="panel-card mx-auto my-8 max-w-2xl border-[var(--accent-danger)]/40 p-6">
          <div className="text-sm font-semibold text-[var(--accent-danger)]">界面渲染发生异常</div>
          <p className="mt-2 font-mono-num text-xs text-[var(--text-secondary)]">
            {this.state.error.message || String(this.state.error)}
          </p>
          <Button variant="primary" size="sm" onClick={() => this.setState({ error: null })} className="mt-4">
            重试渲染
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}
