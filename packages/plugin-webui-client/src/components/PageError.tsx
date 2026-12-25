import { Component, type ReactNode } from 'react';
import { tr } from '../language';
import { Button } from './Button';
import { EmptyState } from './EmptyState';

/** 套在整个界面外面：渲染时抛的错没有别处接，写明原因、给一个刷新；没有它，一处出错整页都是空白 */
export class PageError extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const refresh = <Button onClick={() => location.reload()}>{tr('refresh')}</Button>;
    return <EmptyState tone="danger" title={tr('pageCrashed')} description={error.message} action={refresh} />;
  }
}
