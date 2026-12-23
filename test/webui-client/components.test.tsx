// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CircleStop, Ellipsis, Send } from 'lucide-react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Badge } from '../../packages/plugin-webui-client/src/components/Badge.js';
import { Button } from '../../packages/plugin-webui-client/src/components/Button.js';
import { CopyButton } from '../../packages/plugin-webui-client/src/components/CopyButton.js';
import { Dialog } from '../../packages/plugin-webui-client/src/components/Dialog.js';
import { EmptyState } from '../../packages/plugin-webui-client/src/components/EmptyState.js';
import { FetchError } from '../../packages/plugin-webui-client/src/components/FetchError.js';
import { IconButton } from '../../packages/plugin-webui-client/src/components/IconButton.js';
import { List, ListItem } from '../../packages/plugin-webui-client/src/components/List.js';
import { Menu } from '../../packages/plugin-webui-client/src/components/Menu.js';
import { Panel } from '../../packages/plugin-webui-client/src/components/Panel.js';
import { Picture } from '../../packages/plugin-webui-client/src/components/Picture.js';
import { Select } from '../../packages/plugin-webui-client/src/components/Select.js';
import { TABLE_PAGE_SIZE, Table, type TableColumn } from '../../packages/plugin-webui-client/src/components/Table.js';
import { Tabs } from '../../packages/plugin-webui-client/src/components/Tabs.js';
import { ToastProvider, useToast } from '../../packages/plugin-webui-client/src/components/Toast.js';
import { Toggle } from '../../packages/plugin-webui-client/src/components/Toggle.js';
import { watchHeldEnter } from '../../packages/plugin-webui-client/src/keys.js';
import { setLanguage } from '../../packages/plugin-webui-client/src/language.js';
import { getJson } from '../../packages/plugin-webui-client/src/rest.js';
import { clock, stubPlatform } from '../helpers/browser.js';
import { choose, setupDialogs } from './harness.js';

// ════════════════════════════════════════════════════════════
// 基础组件：键盘可达、焦点可见、读屏标签，以及各组件自己的行为（Toast 的计时、Menu 的方向键、Table 的筛选与全选）
// ════════════════════════════════════════════════════════════

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Button 与 IconButton', () => {
  it('默认是 type=button；进行中时不可点、标 aria-busy，图标换成旋转图标，文案不变', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button variant="primary" icon={Send} onClick={onClick}>
        发送
      </Button>,
    );
    const button = screen.getByRole('button', { name: '发送' });
    expect(button.getAttribute('type')).toBe('button');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button variant="primary" icon={Send} onClick={onClick} busy>
        发送
      </Button>,
    );
    expect(button).toHaveProperty('disabled', true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelectorAll('svg')).toHaveLength(1);
    expect(button.querySelector('svg')?.getAttribute('class')).toContain('spin');
    expect(button.textContent).toBe('发送');
  });

  it('图标按钮带读屏标签，悬停提示写上快捷键', () => {
    render(<IconButton icon={Ellipsis} label="搜索" shortcut="⌘K" />);
    const button = screen.getByRole('button', { name: '搜索' });
    expect(button.getAttribute('title')).toBe('搜索（⌘K）');
  });
});

describe('英文界面', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setLanguage({ chain: [], timeZone: 'UTC', packs: new Map() });
  });

  it('悬停提示里的快捷键、取数失败的一行与 REST 没给原因时的状态码说明按英文写', async () => {
    setLanguage({ chain: ['en'], timeZone: 'UTC', packs: new Map() });
    render(<IconButton icon={Ellipsis} label="Search" shortcut="⌘K" />);
    expect(screen.getByRole('button', { name: 'Search' }).getAttribute('title')).toBe('Search (⌘K)');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 502 })),
    );
    const error = await getJson('/api/zz', new AbortController().signal).catch((err: Error) => err);
    render(<FetchError what="Plugin list" error={error as Error} retry={() => {}} stale />);
    expect(screen.getByText('Plugin list couldn’t be refreshed: /api/zz returned 502')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('Dialog', () => {
  setupDialogs();

  function Confirm({ onClose }: { onClose: () => void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          删除
        </button>
        <Dialog
          open={open}
          title="删除会话「周报」？"
          onClose={() => {
            onClose();
            setOpen(false);
          }}
          footer={
            <button type="button" data-autofocus>
              取消
            </button>
          }
        >
          删除后不能恢复。
        </Dialog>
      </>
    );
  }

  it('打开时以模态显示，焦点落在标了 data-autofocus 的元素上，标题就是对话框的名字', () => {
    render(<Confirm onClose={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog', { name: '删除会话「周报」？' });
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
    expect(dialog.textContent).toContain('删除后不能恢复。');
  });

  it('Esc（cancel 事件）交给 onClose，由调用方关掉', () => {
    const onClose = vi.fn();
    render(<Confirm onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog.hasAttribute('open')).toBe(false);
  });

  /** 打开操作发生在框架文档里（插件前端请宿主开外链确认框）：打开时宿主的焦点在 iframe 上；关上时 moveTo 给了就把焦点移到它 */
  function Framed({ moveTo }: { moveTo?: () => HTMLElement }) {
    const [shown, setShown] = useState(false);
    const close = () => {
      setShown(false);
      moveTo?.().focus();
    };
    return (
      <>
        <iframe title="框架" />
        <button type="button" onClick={() => setShown(true)}>
          框架请求打开
        </button>
        <button type="button">别处</button>
        <Dialog
          open={shown}
          title="打开外部链接？"
          onClose={close}
          footer={
            <button type="button" data-autofocus onClick={close}>
              取消
            </button>
          }
        >
          地址
        </Dialog>
      </>
    );
  }

  it('关上后焦点没有落点时还给打开时宿主的焦点元素：打开时焦点在 iframe 上，按钮或 Esc 关上后焦点回到 iframe', () => {
    render(<Framed />);
    const iframe = screen.getByTitle('框架');
    for (const shut of ['button', 'cancel'] as const) {
      act(() => iframe.focus());
      // 不经点按移焦点：打开的那一下在框架里
      fireEvent.click(screen.getByRole('button', { name: '框架请求打开' }));
      const dialog = screen.getByRole('dialog');
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
      if (shut === 'button') fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
      else act(() => void dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
      expect(document.activeElement, shut).toBe(iframe);
    }
  });

  it('关上时焦点已移到对话框外别处的：不抢回来，打开时的 iframe 也不中途拿到焦点', () => {
    render(<Framed moveTo={() => screen.getByRole('button', { name: '别处' })} />);
    const iframe = screen.getByTitle('框架');
    act(() => iframe.focus());
    fireEvent.click(screen.getByRole('button', { name: '框架请求打开' }));
    const focused = vi.fn();
    iframe.addEventListener('focus', focused);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '别处' }));
    expect(focused).not.toHaveBeenCalled();
  });

  it('开着被卸下时同样：关上时焦点还在框里，还给打开时的 iframe', () => {
    const Host = ({ shown }: { shown: boolean }) => (
      <>
        <iframe title="框架" />
        {shown && (
          <Dialog
            open
            title="打开外部链接？"
            onClose={() => {}}
            footer={
              <button type="button" data-autofocus>
                取消
              </button>
            }
          >
            地址
          </Dialog>
        )}
      </>
    );
    const { rerender } = render(<Host shown={false} />);
    const iframe = screen.getByTitle('框架');
    act(() => iframe.focus());
    rerender(<Host shown />);
    expect(document.activeElement).toBe(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    rerender(<Host shown={false} />);
    expect(document.activeElement).toBe(iframe);
  });

  /** 危险的确认、不危险的主要按钮与「取消」；submitted 给了就把危险的确认做成正文里那张表单的提交按钮 */
  function Risky({
    confirmed,
    saved,
    cleared,
    submitted,
  }: {
    confirmed(): void;
    saved?(): void;
    cleared?(): void;
    submitted?(): void;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          打开
        </button>
        <Dialog
          open={open}
          title="删除？"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button variant="primary" onClick={saved}>
                保存
              </Button>
              <Button variant="text" danger onClick={cleared}>
                清空
              </Button>
              <Button
                variant="primary"
                danger
                onClick={confirmed}
                {...(submitted && { type: 'submit', form: 'zz-form' })}
              >
                删除
              </Button>
            </>
          }
        >
          <form
            id="zz-form"
            onSubmit={event => {
              event.preventDefault();
              submitted?.();
            }}
          >
            删除后不能恢复。
          </form>
        </Dialog>
      </>
    );
  }
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开' }));
  const inDialog = () => within(screen.getByRole('dialog'));

  it('危险的确认按钮在打开后 500 毫秒内的点按不算数（点在按钮里的字上也一样），之后照常；这段时间内「取消」与不危险的主要按钮照常；关了再开重新起算', () => {
    const time = clock();
    const confirmed = vi.fn();
    const saved = vi.fn();
    const cleared = vi.fn();
    render(<Risky confirmed={confirmed} saved={saved} cleared={cleared} />);
    open();
    time.set(1_499);
    fireEvent.click(inDialog().getByRole('button', { name: '删除' }));
    fireEvent.click(inDialog().getByText('删除', { selector: '.button-label' }));
    expect(confirmed).not.toHaveBeenCalled();
    fireEvent.click(inDialog().getByRole('button', { name: '保存' }));
    expect(saved).toHaveBeenCalledTimes(1);
    // 危险色字的文字按钮不是确认：不管
    expect(fireEvent.mouseDown(inDialog().getByRole('button', { name: '清空' }))).toBe(true);
    fireEvent.click(inDialog().getByRole('button', { name: '清空' }));
    expect(cleared).toHaveBeenCalledTimes(1);
    fireEvent.click(inDialog().getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog'), '这段时间内「取消」照常关上').toBeNull();

    time.set(5_000);
    open();
    time.set(5_499);
    fireEvent.click(inDialog().getByRole('button', { name: '删除' }));
    expect(confirmed, '重新打开后重新起算').not.toHaveBeenCalled();
    time.set(5_500);
    fireEvent.click(inDialog().getByRole('button', { name: '删除' }));
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('危险的确认是表单的提交按钮时：这段时间内点它不提交，之后提交', () => {
    const time = clock();
    const submitted = vi.fn();
    render(<Risky confirmed={() => {}} submitted={submitted} />);
    open();
    time.set(1_499);
    fireEvent.click(inDialog().getByRole('button', { name: '删除' }));
    expect(submitted).not.toHaveBeenCalled();
    time.set(1_500);
    fireEvent.click(inDialog().getByRole('button', { name: '删除' }));
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it('从对话框真正打开（showModal 之后）起算：渲染与 showModal 之间被阻塞的时间不算进这 500 毫秒', () => {
    const time = clock();
    const show = HTMLDialogElement.prototype.showModal;
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      time.advance(400);
      show.call(this);
    });
    const confirmed = vi.fn();
    render(<Risky confirmed={confirmed} />);
    open();
    // 真正打开是在 1400：按点按发生的时刻判断，排队晚到的也照发生的时刻算
    const clickAt = (at: number) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'timeStamp', { value: at });
      fireEvent(inDialog().getByRole('button', { name: '删除' }), event);
    };
    time.set(3_000);
    clickAt(1_899);
    expect(confirmed).not.toHaveBeenCalled();
    clickAt(1_900);
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('被拦下的那一下不把焦点带到危险的确认上：这段时间内在它上面按下，按下的默认动作（聚焦）一并取消', () => {
    const time = clock();
    render(<Risky confirmed={() => {}} />);
    open();
    time.set(1_499);
    expect(fireEvent.mouseDown(inDialog().getByRole('button', { name: '删除' })), '这段时间内取消').toBe(false);
    expect(fireEvent.mouseDown(inDialog().getByRole('button', { name: '取消' })), '别的按钮不管').toBe(true);
    time.set(1_500);
    expect(fireEvent.mouseDown(inDialog().getByRole('button', { name: '删除' })), '之后照常').toBe(true);
  });

  it('开着时被卸下：先经 close() 关上，这时它还在文档里（浏览器这才把焦点还给打开它的元素）', () => {
    const connected: boolean[] = [];
    const close = HTMLDialogElement.prototype.close;
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
      connected.push(this.isConnected);
      close.call(this);
    });
    const { unmount } = render(
      <Dialog open title="表单" onClose={() => {}}>
        正文
      </Dialog>,
    );
    unmount();
    expect(connected).toEqual([true]);
  });
});

describe('Toast', () => {
  function Trigger({ toast, label = '触发' }: { toast: Parameters<ReturnType<typeof useToast>>[0]; label?: string }) {
    const show = useToast();
    return (
      <button type="button" onClick={() => show(toast)}>
        {label}
      </button>
    );
  }

  const trigger = () => fireEvent.click(screen.getByRole('button', { name: '触发' }));

  it('聚焦的通知关闭后，其余通知继续计时', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Trigger toast={{ kind: 'success', text: '已保存' }} />
      </ToastProvider>,
    );
    trigger();
    trigger();
    const button = screen.getAllByRole('button', { name: '关闭' })[0];
    act(() => button.focus());
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }), { detail: 2 });
    expect(screen.getByText('已保存')).toBeTruthy();
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.queryByText('已保存')).toBeNull();
  });

  it.each(['鼠标', '焦点'])('%s先离开通知区时继续暂停，两者都离开后接着计时', first => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Trigger toast={{ kind: 'success', text: '已归档', action: { label: '撤销', run() {} } }} />
      </ToastProvider>,
    );
    trigger();
    const region = screen.getByRole('region', { name: '通知' });
    const button = within(region).getByRole('button', { name: '撤销' });
    act(() => vi.advanceTimersByTime(3000));
    fireEvent.mouseEnter(region);
    act(() => button.focus());
    const leave = () => fireEvent.mouseLeave(region);
    const blur = () => act(() => button.blur());
    if (first === '鼠标') leave();
    else blur();
    act(() => vi.advanceTimersByTime(9000));
    expect(button.isConnected).toBe(true);
    if (first === '鼠标') blur();
    else leave();
    act(() => vi.advanceTimersByTime(4999));
    expect(button.isConnected).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(button.isConnected).toBe(false);
  });

  it('成功的 4 秒后消失，悬停时暂停计时；通知区是礼貌的读屏播报区', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Trigger toast={{ kind: 'success', text: '已归档' }} />
      </ToastProvider>,
    );
    trigger();
    const region = screen.getByRole('region', { name: '通知' });
    expect(region.getAttribute('aria-live')).toBe('polite');
    const toast = within(region).getByText('已归档');
    act(() => vi.advanceTimersByTime(3_000));
    fireEvent.mouseEnter(toast);
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText('已归档')).not.toBeNull();
    fireEvent.mouseLeave(toast);
    act(() => vi.advanceTimersByTime(999));
    expect(screen.queryByText('已归档')).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('已归档')).toBeNull();
  });

  it('带动作的 8 秒后消失，点动作执行并关掉', () => {
    vi.useFakeTimers();
    const undo = vi.fn();
    render(
      <ToastProvider>
        <Trigger toast={{ kind: 'success', text: '已归档', action: { label: '撤销', run: undo } }} />
      </ToastProvider>,
    );
    trigger();
    act(() => vi.advanceTimersByTime(7_999));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('已归档')).toBeNull();
  });

  it('出错的（danger）不自动消失、立即播报，手动关；几条都留着，不受条数上限', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Trigger toast={{ kind: 'danger', text: '删除失败：会话不存在' }} />
        {[1, 2, 3].map(n => (
          <Trigger key={n} label={`出错 ${n}`} toast={{ kind: 'danger', text: `读不出 ${n}` }} />
        ))}
      </ToastProvider>,
    );
    trigger();
    act(() => vi.advanceTimersByTime(60_000));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('删除失败：会话不存在');
    // 语气名与颜色令牌同名，样式按它取危险色
    expect(alert.dataset.kind).toBe('danger');
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByRole('button', { name: `出错 ${n}` }));
    expect(screen.getAllByRole('alert')).toHaveLength(4);
    fireEvent.click(within(screen.getAllByRole('alert')[0]).getByRole('button', { name: '关闭' }));
    expect(screen.getAllByRole('alert')).toHaveLength(3);
  });

  it('同一句出错的还挂着时不再加一条，关掉之后再来照样出；来源不同的、带着后续操作的、会到时消失的照加', () => {
    const text = '没标成已读：磁盘写满了';
    const count = () => screen.queryAllByText(text).length;
    render(
      <MemoryRouter>
        <ToastProvider>
          <Trigger label="甲" toast={{ kind: 'danger', text, source: 'zz-a' }} />
          <Trigger label="乙" toast={{ kind: 'danger', text, source: 'zz-b' }} />
          <Trigger
            label="带操作"
            toast={{ kind: 'danger', text, source: 'zz-a', action: { label: '撤销', run() {} } }}
          />
          <Trigger label="成功" toast={{ kind: 'success', text }} />
        </ToastProvider>
      </MemoryRouter>,
    );
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    press('成功');
    press('成功');
    expect(count()).toBe(2);
    press('甲');
    expect(count()).toBe(3);
    press('甲');
    expect(count()).toBe(3);
    press('乙');
    expect(count()).toBe(4);
    press('带操作');
    press('带操作');
    expect(count()).toBe(6);
    for (const alert of screen.getAllByRole('alert')) {
      fireEvent.click(within(alert).getByRole('button', { name: '关闭' }));
    }
    press('甲');
    expect(count()).toBe(3);
  });

  it('会到时消失的同时最多 3 条，旧的先走；不自动消失的不被它们挤掉', () => {
    render(
      <ToastProvider>
        <Trigger label="出错" toast={{ kind: 'danger', text: '这 1 个文件之后又被改过，没有回滚：/zz/a.txt' }} />
        {[1, 2, 3, 4].map(n => (
          <Trigger key={n} label={`成功 ${n}`} toast={{ kind: 'success', text: `已保存 ${n}` }} />
        ))}
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '出错' }));
    for (const n of [1, 2, 3, 4]) fireEvent.click(screen.getByRole('button', { name: `成功 ${n}` }));
    const region = within(screen.getByRole('region', { name: '通知' }));
    expect(region.getByRole('alert').textContent).toContain('/zz/a.txt');
    expect(region.queryByText('已保存 1')).toBeNull();
    for (const n of [2, 3, 4]) expect(region.getByText(`已保存 ${n}`)).toBeTruthy();
  });
});

describe('Panel、EmptyState 与 Badge', () => {
  it('Panel 是以标题命名的区域，头部放操作', () => {
    render(
      <Panel title="会话" actions={<IconButton icon={Ellipsis} label="新会话" />}>
        正文
      </Panel>,
    );
    const region = screen.getByRole('region', { name: '会话' });
    expect(within(region).getByRole('heading', { name: '会话' })).toBeTruthy();
    expect(within(region).getByRole('button', { name: '新会话' })).toBeTruthy();
    expect(within(region).queryByRole('link')).toBeNull();
  });

  it('Panel 的 back 是回上一层的按钮（手机上逐层退回）', () => {
    render(
      <MemoryRouter initialEntries={['/rooms']}>
        <Routes>
          <Route
            path="/rooms"
            element={
              <Panel title="房间" back="/">
                正文
              </Panel>
            }
          />
          <Route path="/" element={<p>首页</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByText('首页')).toBeTruthy();
  });

  it('EmptyState 写缺什么、怎么得到，最多一个操作；出错时（danger）作为警示播报', () => {
    const { rerender } = render(<EmptyState title="还没有会话" description="发一条消息就会开始一个新会话" />);
    expect(screen.getByText('还没有会话')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    rerender(
      <EmptyState tone="danger" title="会话列表读取失败" description="连接断开" action={<Button>重试</Button>} />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('会话列表读取失败');
    expect(alert.querySelector('svg.lucide-circle-alert')).toBeTruthy();
    expect(within(alert).getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('Badge 的数字用计数样式', () => {
    render(
      <>
        <Badge tone="attention">{3}</Badge>
        <Badge>平台档</Badge>
      </>,
    );
    expect(screen.getByText('3').hasAttribute('data-count')).toBe(true);
    expect(screen.getByText('平台档').hasAttribute('data-count')).toBe(false);
    expect(screen.getByText('3').getAttribute('data-tone')).toBe('attention');
  });
});

describe('List', () => {
  it('行整行可点，当前项标 aria-current，行首标记带读屏文字，「更多」在行外', () => {
    render(
      <MemoryRouter>
        <List label="我的">
          <ListItem to="/s/a" title="整理周报" detail="等你批准：执行命令" meta="10:12" marker="attention" current />
          <ListItem
            to="/s/b"
            title="读书会"
            marker="unread"
            menu={<Menu label="更多" items={[{ label: '改名', onSelect: () => {} }]} />}
          />
        </List>
      </MemoryRouter>,
    );
    const list = screen.getByRole('list', { name: '我的' });
    const [first, second] = within(list).getAllByRole('link');
    expect(first.getAttribute('href')).toBe('/s/a');
    expect(first.getAttribute('aria-current')).toBe('page');
    expect(first.textContent).toContain('需要处理');
    expect(second.getAttribute('aria-current')).toBeNull();
    expect(second.textContent).toContain('未读');
    expect(within(second).queryByRole('button')).toBeNull();
    expect(within(list).getByRole('button', { name: '更多' })).toBeTruthy();
  });

  it('行尾常显的一个操作在链接外面；子列表挂在这一行下面', () => {
    const stop = vi.fn();
    render(
      <MemoryRouter>
        <List label="子会话">
          <ListItem
            to="/s/p"
            title="父会话"
            action={<IconButton icon={CircleStop} label="停止「父会话」" onClick={stop} />}
          >
            <List label="下一层">
              <ListItem to="/s/c" title="子会话一" />
            </List>
          </ListItem>
        </List>
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: '父会话' });
    expect(within(link).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '停止「父会话」' }));
    expect(stop).toHaveBeenCalledOnce();
    const parent = link.closest('li') as HTMLElement;
    expect(within(within(parent).getByRole('list', { name: '下一层' })).getByRole('link').textContent).toBe('子会话一');
  });
});

describe('Tabs', () => {
  function Panes() {
    const [value, setValue] = useState('plan');
    return (
      <Tabs
        label="会话面板"
        items={[
          { key: 'plan', title: '计划' },
          { key: 'settings', title: '设置' },
          { key: 'usage', title: '用量' },
        ]}
        value={value}
        onChange={setValue}
      >
        {`内容：${value}`}
      </Tabs>
    );
  }

  it('左右方向键切换并移动焦点，Home、End 到两端，只有选中的标签在 Tab 顺序里', () => {
    render(<Panes />);
    const [plan, settings, usage] = screen.getAllByRole('tab');
    expect(plan.getAttribute('aria-selected')).toBe('true');
    expect(settings.tabIndex).toBe(-1);
    const panel = screen.getByRole('tabpanel', { name: '计划' });
    expect(panel.textContent).toBe('内容：plan');

    fireEvent.keyDown(plan, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(settings);
    expect(settings.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: '设置' }).textContent).toBe('内容：settings');
    fireEvent.keyDown(settings, { key: 'End' });
    expect(document.activeElement).toBe(usage);
    fireEvent.keyDown(usage, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(plan);
    fireEvent.keyDown(plan, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(usage);
    fireEvent.keyDown(usage, { key: 'Home' });
    expect(plan.getAttribute('aria-selected')).toBe('true');
  });

  it('换了标签，内容从顶上开始，不接着上一个标签滚到的地方', () => {
    const items = ['a', 'b'].map(key => ({ key, title: key }));
    const show = (value: string) => (
      <Tabs label="测试" items={items} value={value} onChange={() => {}}>
        内容
      </Tabs>
    );
    const { rerender } = render(show('a'));
    screen.getByRole('tabpanel').scrollTop = 300;
    rerender(show('a'));
    expect(screen.getByRole('tabpanel').scrollTop).toBe(300);
    rerender(show('b'));
    expect(screen.getByRole('tabpanel').scrollTop).toBe(0);
  });

  it('可以关闭时：标签列表里只有标签；列表之后是关闭选中标签的按钮，在 Tab 顺序与读屏树里，提示写出 Delete；选中的标签按 Delete 也能关', () => {
    stubPlatform('Win32');
    const onClose = vi.fn();
    render(
      <Tabs
        label="会话面板"
        items={[
          { key: 'plan', title: '计划' },
          { key: 'settings', title: '设置' },
        ]}
        value="settings"
        onChange={() => {}}
        onClose={onClose}
      >
        内容
      </Tabs>,
    );
    const list = screen.getByRole('tablist');
    expect(within(list).queryAllByRole('button')).toEqual([]);
    const [plan, settings] = within(list).getAllByRole('tab');
    expect(settings.getAttribute('aria-keyshortcuts')).toBe('Delete');
    expect(plan.hasAttribute('aria-keyshortcuts')).toBe(false);
    fireEvent.keyDown(plan, { key: 'Delete' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(settings, { key: 'Delete' });
    expect(onClose).toHaveBeenCalledOnce();

    const close = screen.getByRole('button', { name: '关闭「设置」' });
    expect(list.contains(close)).toBe(false);
    expect(close.tabIndex).toBe(0);
    expect(close.title).toBe('关闭「设置」（Delete）');
    fireEvent.click(close);
    fireEvent.click(close, { detail: 2 });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(settings, { key: 'Backspace' });
    expect(onClose, 'Mac 以外 Backspace 不关').toHaveBeenCalledTimes(2);
  });

  it('Mac 上标着 delete 的键送出 Backspace：选中的标签按它（或 fn+delete 送出的 Delete）都能关，提示写 ⌫', () => {
    stubPlatform('MacIntel');
    const onClose = vi.fn();
    render(
      <Tabs
        label="会话面板"
        items={[{ key: 'settings', title: '设置' }]}
        value="settings"
        onChange={() => {}}
        onClose={onClose}
      >
        内容
      </Tabs>,
    );
    const settings = screen.getByRole('tab', { name: '设置' });
    expect(settings.getAttribute('aria-keyshortcuts')).toBe('Backspace');
    expect(screen.getByRole('button', { name: '关闭「设置」' }).title).toBe('关闭「设置」（⌫）');
    fireEvent.keyDown(settings, { key: 'Backspace' });
    fireEvent.keyDown(settings, { key: 'Delete' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('按键关掉选中的标签：关闭落定后（可能要等写入回来）焦点交给新选中的标签，不掉到页面上；这期间焦点已被移走的不抢', () => {
    stubPlatform('Win32');
    function Deferred() {
      const [items, setItems] = useState([
        { key: 'plan', title: '计划' },
        { key: 'settings', title: '设置' },
        { key: 'usage', title: '用量' },
      ]);
      const [value, setValue] = useState('usage');
      const [closing, setClosing] = useState<string>();
      return (
        <>
          <Tabs label="会话面板" items={items} value={value} onChange={setValue} onClose={() => setClosing(value)}>
            {`内容：${value}`}
          </Tabs>
          <button
            type="button"
            onClick={() => {
              setItems(current => current.filter(item => item.key !== closing));
              setValue('plan');
            }}
          >
            写入回来
          </button>
          <input aria-label="别处" />
        </>
      );
    }
    render(<Deferred />);
    const tab = (name: string) => screen.getByRole('tab', { name });
    const settle = () => fireEvent.click(screen.getByRole('button', { name: '写入回来' }));

    tab('用量').focus();
    fireEvent.keyDown(tab('用量'), { key: 'Delete' });
    expect(document.activeElement, '写入回来之前标签还在，焦点不动').toBe(tab('用量'));
    settle();
    expect(screen.queryByRole('tab', { name: '用量' })).toBeNull();
    expect(document.activeElement).toBe(tab('计划'));

    fireEvent.click(tab('设置'));
    tab('设置').focus();
    fireEvent.keyDown(tab('设置'), { key: 'Delete' });
    const elsewhere = screen.getByRole('textbox', { name: '别处' });
    elsewhere.focus();
    settle();
    expect(screen.queryByRole('tab', { name: '设置' })).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe('Toggle', () => {
  it('是带状态的开关，点击切换', () => {
    function Switch() {
      const [on, setOn] = useState(false);
      return <Toggle label="深度思考" checked={on} onChange={setOn} />;
    }
    render(<Switch />);
    const toggle = screen.getByRole('switch', { name: '深度思考' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});

describe('Menu', () => {
  const rename = vi.fn();
  const remove = vi.fn();
  const items = [
    { label: '改名', onSelect: rename },
    { label: '删除', onSelect: remove, danger: true },
  ];

  it('开着时有焦点的那一项没了（被摘掉，或按文字当标识的项换了字重新挂上）：焦点放到第一项上，不掉到页面上；别的项变了不抢焦点', () => {
    const noop = () => {};
    const jobs = (count: number) => ({ label: `后台 ${count}`, onSelect: noop });
    const fixed = { label: '目录', id: 'dirs', onSelect: noop };
    const { rerender } = render(<Menu label="更多" items={[items[0], jobs(1), fixed]} />);
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const first = () => screen.getAllByRole('menuitem')[0];
    screen.getByRole('menuitem', { name: '后台 1' }).focus();
    rerender(<Menu label="更多" items={[items[0], jobs(2), fixed]} />);
    expect(document.activeElement, '换了字重新挂上').toBe(first());
    screen.getByRole('menuitem', { name: '目录' }).focus();
    rerender(<Menu label="更多" items={[items[0], jobs(3), fixed]} />);
    expect(document.activeElement, '别的项变了').toBe(screen.getByRole('menuitem', { name: '目录' }));
    rerender(<Menu label="更多" items={[items[0], jobs(3)]} />);
    expect(document.activeElement, '被摘掉').toBe(first());
  });

  it('开着时焦点在菜单外的别处（另一个输入框、一个框架里）：项变了不把焦点拉回菜单', () => {
    const noop = () => {};
    const page = (count: number) => (
      <>
        <input aria-label="别处" />
        <iframe title="框架" />
        <Menu label="更多" items={[items[0], { label: `后台 ${count}`, onSelect: noop }]} />
      </>
    );
    const { rerender } = render(page(1));
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
    const places = [screen.getByRole('textbox', { name: '别处' }), screen.getByTitle('框架')];
    for (const [index, elsewhere] of places.entries()) {
      elsewhere.focus();
      rerender(page(index + 2));
      expect(screen.getByRole('menuitem', { name: `后台 ${index + 2}` })).toBeTruthy();
      expect(document.activeElement).toBe(elsewhere);
    }
  });

  it('点在外面关闭时，焦点已经在菜单外的别处：不拉到按钮上', () => {
    render(
      <>
        <input aria-label="别处" />
        <Menu label="更多" items={items} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const elsewhere = screen.getByRole('textbox', { name: '别处' });
    elsewhere.focus();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('方向键打开并在项之间移动，Esc 关闭并把焦点还给按钮', () => {
    render(<Menu label="更多" items={items} />);
    const trigger = screen.getByRole('button', { name: '更多' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: '更多' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const [first, second] = within(menu).getAllByRole('menuitem');
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    expect(second.getAttribute('data-danger')).toBe('true');
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('选中一项：关闭、焦点回到按钮、执行动作；点在菜单外面关闭', () => {
    render(<Menu label="更多" items={items} />);
    const trigger = screen.getByRole('button', { name: '更多' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '改名' }));
    expect(rename).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Tab 离开菜单时关闭', () => {
    render(<Menu label="更多" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '改名' }), { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Select', () => {
  const FEW = [
    { value: 'info', label: '信息' },
    { value: 'warn', label: '警告' },
    { value: 'gone', label: '已下线', disabled: true },
    { value: 'error', label: '错误' },
  ];
  const MANY = Array.from({ length: 12 }, (_, index) => ({ value: `m${index}`, label: `model-${index}` }));

  function Picker({ options, initial = '' }: { options: typeof FEW; initial?: string }) {
    const [value, setValue] = useState(initial);
    return (
      <>
        <Select aria-label="级别" value={value} options={options} placeholder="全部" onChange={setValue} />
        <output data-testid="chosen">{value}</output>
      </>
    );
  }

  const chosen = () => screen.getByTestId('chosen').textContent;

  it('按钮写选中的那一项，读屏标签是名字；点开列出选项、标出选中的，点一项交出它的值、关闭并把焦点还给按钮', () => {
    render(<Picker options={FEW} initial="warn" />);
    const trigger = screen.getByRole('combobox', { name: '级别' });
    expect(trigger.textContent).toBe('警告');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const list = screen.getByRole('listbox', { name: '级别' });
    expect(
      within(list)
        .getAllByRole('option')
        .map(option => option.textContent),
    ).toEqual(['信息', '警告', '已下线', '错误']);
    expect(within(list).getByRole('option', { name: '警告' }).getAttribute('aria-selected')).toBe('true');
    expect(within(list).getByRole('option', { name: '已下线' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(list).getByRole('option', { name: '已下线' }));
    expect(chosen()).toBe('warn');
    fireEvent.click(within(list).getByRole('option', { name: '错误' }));
    expect(chosen()).toBe('error');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe('错误');
  });

  it.each([
    ['几项（焦点进列表）', FEW],
    ['10 项以上（焦点进过滤框）', MANY],
  ])('全界面的按住回车规则装上时，%s：在没选的选择器上按住回车，第一下打开列表，自动重复的那几下不替人选中第一项', (_name, options) => {
    onTestFinished(watchHeldEnter());
    render(<Picker options={options} />);
    const trigger = screen.getByRole('combobox', { name: '级别' });
    trigger.focus();
    // 第一下：浏览器把按钮上的回车变成一次点击（jsdom 不做，这里补上）
    if (fireEvent.keyDown(trigger, { key: 'Enter' })) fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();
    const focused = document.activeElement as Element;
    expect(focused).not.toBe(trigger);
    fireEvent.keyDown(focused, { key: 'Enter', repeat: true });
    expect(chosen()).toBe('');
    expect(screen.getByRole('listbox'), '列表还开着').toBeTruthy();
    // 另按的一下照常选中
    fireEvent.keyDown(focused, { key: 'Enter' });
    expect(chosen()).toBe(options[0].value);
  });

  it('没选时写占位的字；选项少时没有过滤框，方向键在可选的项之间移动（跳过不可选的），回车选中，Esc 关闭不改', () => {
    render(<Picker options={FEW} />);
    const trigger = screen.getByRole('combobox', { name: '级别' });
    expect(trigger.textContent).toBe('全部');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const list = screen.getByRole('listbox');
    expect(list.closest('[data-placement]')?.getAttribute('data-placement')).toBe('down');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(document.activeElement).toBe(list);
    const active = () => document.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect(active()).toBe('信息');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(active()).toBe('错误');
    fireEvent.keyDown(list, { key: 'Home' });
    expect(active()).toBe('信息');
    fireEvent.keyDown(list, { key: 'End' });
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(active()).toBe('警告');
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(chosen()).toBe('');
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Enter' });
    expect(chosen()).toBe('warn');
  });

  it('选项多时有过滤框：只留下名字含所写文字的项（不分大小写），方向键移动、回车选中；没有匹配的写明', () => {
    render(<Picker options={MANY} />);
    fireEvent.click(screen.getByRole('combobox', { name: '级别' }));
    const filter = screen.getByRole('searchbox', { name: '过滤' });
    expect(document.activeElement).toBe(filter);
    fireEvent.change(filter, { target: { value: 'MODEL-1' } });
    const list = screen.getByRole('listbox');
    expect(
      within(list)
        .getAllByRole('option')
        .map(option => option.textContent),
    ).toEqual(['model-1', 'model-10', 'model-11']);
    fireEvent.keyDown(filter, { key: 'ArrowDown' });
    expect(document.getElementById(filter.getAttribute('aria-activedescendant')!)?.textContent).toBe('model-10');
    fireEvent.keyDown(filter, { key: 'Enter' });
    expect(chosen()).toBe('m10');
    fireEvent.click(screen.getByRole('combobox', { name: '级别' }));
    fireEvent.change(screen.getByRole('searchbox', { name: '过滤' }), { target: { value: '没有这个' } });
    expect(within(screen.getByRole('listbox')).queryAllByRole('option')).toEqual([]);
    expect(screen.getByText('没有符合的项')).toBeTruthy();
  });

  it('打开时把选中的那一项滚进视野：长列表里选中的在下面也看得到', () => {
    const scrolled: string[] = [];
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.textContent ?? '');
    });
    onTestFinished(() => scroll.mockRestore());
    render(<Picker options={MANY} initial="m11" />);
    fireEvent.click(screen.getByRole('combobox', { name: '级别' }));
    expect(scrolled).toEqual(['model-11']);
  });

  it('点在外面、Tab 离开时关闭', () => {
    render(<Select aria-label="级别" value="" options={FEW} onChange={() => {}} />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Tab' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it.each([
    ['点在外面', () => fireEvent.pointerDown(document.body)],
    ['滚动', () => fireEvent.scroll(document)],
    ['改窗口大小', () => fireEvent(window, new Event('resize'))],
  ])('%s时关闭：弹层里的焦点先还给按钮，不随弹层消失，也不为它把页面滚回去', (_name, dismiss) => {
    render(<Picker options={FEW} />);
    const trigger = screen.getByRole('combobox', { name: '级别' });
    const focus = vi.spyOn(trigger, 'focus');
    fireEvent.click(trigger);
    dismiss();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  describe('在模态对话框里', () => {
    setupDialogs();

    it('弹层挂在对话框里（对话框外面的东西点不到），Esc 只关弹层、不关对话框', () => {
      const onClose = vi.fn();
      render(
        <Dialog open title="表单" onClose={onClose}>
          <Picker options={FEW} />
        </Dialog>,
      );
      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('combobox', { name: '级别' }));
      const list = within(dialog).getByRole('listbox');
      const notCancelled = fireEvent.keyDown(list, { key: 'Escape' });
      expect(notCancelled).toBe(false);
      expect(within(dialog).queryByRole('listbox')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});

describe('Table', () => {
  interface Room {
    id: string;
    name: string;
    type: 'group' | 'private';
    active: number;
  }
  const columns: TableColumn<Room>[] = [
    { key: 'name', label: '名称', primary: true, render: row => row.name, sortValue: row => row.name },
    { key: 'type', label: '类型', render: row => (row.type === 'group' ? '群' : '私聊') },
    {
      key: 'active',
      label: '最后活动',
      render: row => String(row.active),
      sortValue: row => row.active,
    },
  ];
  const roomTable = { label: '房间', columns, rowKey: (row: Room) => row.id, search: (row: Room) => row.name };
  const roomSelection = {
    rowLabel: (row: Room) => row.name,
    actions: (rows: Room[]) => <output>{rows.map(roomTable.rowKey).join(',')}</output>,
  };
  const rooms = (n: number): Room[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `r${i}`,
      name: `房间 ${String(i).padStart(3, '0')}`,
      type: i % 2 ? 'private' : 'group',
      active: i,
    }));
  const names = () =>
    screen
      .getAllByRole('row')
      .slice(1)
      .map(row => row.querySelector('td[data-column="name"]')?.textContent);

  it('点表头排序，aria-sort 跟着变；不可排序的列表头不是按钮', () => {
    render(<Table {...roomTable} rows={rooms(3)} empty="还没有房间" />);
    expect(screen.queryByRole('button', { name: '类型' })).toBeNull();
    const header = screen.getByRole('columnheader', { name: '最后活动' });
    fireEvent.click(within(header).getByRole('button'));
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    expect(names()).toEqual(['房间 000', '房间 001', '房间 002']);
    fireEvent.click(within(header).getByRole('button'));
    expect(header.getAttribute('aria-sort')).toBe('descending');
    expect(names()).toEqual(['房间 002', '房间 001', '房间 000']);
  });

  it('不超过一页时没有搜索框与分页，超过一页才出现；搜索在客户端做，换页按页显示', () => {
    const { rerender } = render(<Table {...roomTable} rows={rooms(TABLE_PAGE_SIZE)} empty="还没有房间" />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('navigation', { name: '分页' })).toBeNull();

    rerender(<Table {...roomTable} rows={rooms(TABLE_PAGE_SIZE + 5)} empty="还没有房间" />);
    expect(screen.getAllByRole('row')).toHaveLength(TABLE_PAGE_SIZE + 1);
    const pager = screen.getByRole('navigation', { name: '分页' });
    fireEvent.click(within(pager).getByRole('button', { name: '下一页' }));
    expect(screen.getAllByRole('row')).toHaveLength(5 + 1);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索房间' }), { target: { value: '房间 00' } });
    expect(names()).toHaveLength(10);
  });

  it('筛选由调用方持有；筛选出空时写明并能清除筛选', () => {
    const onChange = vi.fn();
    const filter = {
      fields: [
        {
          key: 'type',
          label: '类型',
          options: [
            { value: 'group', label: '群' },
            { value: 'private', label: '私聊' },
          ],
          matches: (row: Room, value: string) => row.type === value,
        },
      ],
      onChange,
    };
    const { rerender } = render(
      <Table {...roomTable} rows={rooms(4)} empty="还没有房间" filter={{ ...filter, values: { type: 'private' } }} />,
    );
    expect(names()).toEqual(['房间 001', '房间 003']);
    choose(screen.getByRole('combobox', { name: '类型' }), '群');
    expect(onChange).toHaveBeenLastCalledWith({ type: 'group' });

    rerender(
      <Table
        {...roomTable}
        rows={rooms(4).filter(row => row.type === 'group')}
        empty="还没有房间"
        filter={{ ...filter, values: { type: 'private' } }}
      />,
    );
    expect(screen.getByText('没有符合筛选的项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it('没有数据时保留表头，正文写空状态', () => {
    render(<Table {...roomTable} rows={[]} empty="这一组还没有房间" />);
    expect(screen.getAllByRole('columnheader')).toHaveLength(3);
    expect(screen.getByText('这一组还没有房间')).toBeTruthy();
  });

  it('全选只作用于当前的筛选结果，批量动作拿到的也只有筛选结果里选中的', () => {
    function Selectable() {
      const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(['r1']));
      const [values, setValues] = useState<Record<string, string>>({ type: 'group' });
      return (
        <Table
          {...roomTable}
          rows={rooms(6)}
          empty="还没有房间"
          filter={{
            fields: [
              {
                key: 'type',
                label: '类型',
                options: [
                  { value: 'group', label: '群' },
                  { value: 'private', label: '私聊' },
                  { value: 'empty', label: '其他' },
                ],
                matches: (row, value) => row.type === value,
              },
            ],
            values,
            onChange: setValues,
          }}
          selection={{ ...roomSelection, selected, onChange: setSelected }}
        />
      );
    }
    render(<Selectable />);
    // r1 是私聊，被筛掉了：不算进批量
    expect(screen.queryByRole('status')).toBeNull();
    const all = screen.getByRole('checkbox', { name: '全选筛选结果' });
    fireEvent.click(all);
    expect(screen.getByRole('status').textContent).toBe('r0,r2,r4');
    expect(screen.getByText('已选 3 项')).toBeTruthy();
    // 筛掉的行没被全选带上：换成私聊，只剩原先选的 r1
    choose(screen.getByRole('combobox', { name: '类型' }), '私聊');
    expect(screen.getByRole('status').textContent).toBe('r1');
    choose(screen.getByRole('combobox', { name: '类型' }), '群');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 房间 002' }));
    expect(screen.getByRole('status').textContent).toBe('r0,r4');
    expect((all as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(all);
    expect(screen.getByRole('status').textContent).toBe('r0,r2,r4');
    fireEvent.click(all);
    expect(screen.queryByRole('status')).toBeNull();
    choose(screen.getByRole('combobox', { name: '类型' }), '其他');
    expect((all as HTMLInputElement).disabled).toBe(true);
    expect((all as HTMLInputElement).checked).toBe(false);
  });

  it('勾选框的可点区是一个控件见方（触屏上随令牌放大）：点框旁边也能勾上', () => {
    function Selectable() {
      const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
      return (
        <Table
          {...roomTable}
          rows={rooms(3)}
          empty="还没有房间"
          selection={{ ...roomSelection, selected, onChange: setSelected }}
        />
      );
    }
    render(<Selectable />);
    const hitArea = (name: string) => {
      const label = screen.getByRole('checkbox', { name }).closest('label');
      expect(label?.parentElement?.className).toBe('table-check');
      return label as HTMLLabelElement;
    };
    fireEvent.click(hitArea('选择 房间 001'));
    expect(screen.getByRole('status').textContent).toBe('r1');
    fireEvent.click(hitArea('全选筛选结果'));
    expect(screen.getByRole('status').textContent).toBe('r0,r1,r2');
  });
});

it('长列表过滤框里组字按回车只上屏，不选项', () => {
  const onChange = vi.fn();
  const options = Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: `模型${i}` }));
  render(<Select options={options} value="9" onChange={onChange} />);
  fireEvent.click(screen.getByRole('combobox'));
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '模型1' } });
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true, keyCode: 229 });
  fireEvent.keyDown(search, { key: 'Escape', keyCode: 229 });
  expect(screen.getByRole('searchbox')).toBe(search);
  expect(onChange).not.toHaveBeenCalled();
});

it('选择器开着时可选项从十项减至一项，隐藏的筛选词不能让唯一的项消失', () => {
  const options = Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: `型号${i}` }));
  const show = (n: number) => <Select value="0" options={options.slice(0, n)} onChange={() => {}} />;
  const view = render(show(10));
  fireEvent.click(screen.getByRole('combobox'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '型号9' } });
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['型号9']);
  view.rerender(show(1));
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryAllByRole('option').map(node => node.textContent)).toEqual(['型号0']);
});

it('图片取不到后换成另一张再换回，重新请求当前图片', () => {
  const view = render(<Picture src="/a.png" alt="封面" />);
  fireEvent.error(view.container.querySelector('img')!);
  expect(view.container.querySelector('img')).toBeNull();
  view.rerender(<Picture src="/b.png" alt="封面" />);
  fireEvent.load(view.container.querySelector('img')!);
  view.rerender(<Picture src="/a.png" alt="封面" />);
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('/a.png');
});

it.each(['已复制', '没能复制'])('再次复制时「%s」提示从本次结果重新计时两秒', async label => {
  vi.stubGlobal('isSecureContext', true);
  const writeText = vi.fn(async () => {
    if (label === '没能复制') throw new Error('无法写入');
  });
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  vi.useFakeTimers();
  render(<CopyButton text="示例" label="复制代码" />);
  try {
    const button = screen.getByRole('button', { name: '复制代码' });
    await act(async () => {
      fireEvent.click(button);
    });
    act(() => vi.advanceTimersByTime(1900));
    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(150));
    expect(screen.getByRole('button', { name: label })).toBeTruthy();
    act(() => vi.advanceTimersByTime(1850));
    expect(screen.getByRole('button', { name: '复制代码' })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});
