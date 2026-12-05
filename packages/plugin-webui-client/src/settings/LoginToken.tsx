import { Eye, EyeOff, QrCode } from 'lucide-react';
import { type FormEvent, useId, useReducer, useState } from 'react';
import { encode } from 'uqr';
import { useAppearance } from '../appearance';
import { Block } from '../components/Block';
import { Button } from '../components/Button';
import { CopyButton } from '../components/CopyButton';
import { Dialog } from '../components/Dialog';
import { FetchError } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { tr } from '../language';
import { useHost } from '../plugins/list';
import { isRecord, postJson, useJson } from '../rest';
import './LoginToken.css';

// 设置「系统」里的登录口令：看（默认遮着）、复制、带口令的登录链接的二维码、换新与改成固定。换了之后服务端已把旧口令作废、
// 断开了各处的连接，这个页面拿新口令登录（换上新的 cookie）接着用，别处的页面要重新登录

/** 口令模式与它的说明 */
const MODES = { ephemeral: 'tokenModeEphemeral', persist: 'tokenModePersist', fixed: 'tokenModeFixed' } as const;
type Mode = keyof typeof MODES;

interface TokenView {
  token: string;
  mode: Mode;
}

function parseToken(body: unknown): TokenView {
  if (
    !isRecord(body) ||
    typeof body.token !== 'string' ||
    typeof body.mode !== 'string' ||
    !Object.hasOwn(MODES, body.mode)
  ) {
    throw new Error(tr('tokenMalformed'));
  }
  return { token: body.token, mode: body.mode as Mode };
}

export function LoginToken() {
  const host = useHost();
  const [version, refetch] = useReducer((n: number) => n + 1, 0);
  const { value, error } = useJson('/api/auth/token', parseToken, version);
  const [shown, setShown] = useState(false);
  const [qr, setQr] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<'regenerate' | 'fixed'>();
  const [fixed, setFixed] = useState('');
  const [failure, setFailure] = useState<string>();
  const fixedId = useId();

  /** 换口令：交回的新口令拿去登录，再重取；不成时写明原因，输入留着 */
  const change = (kind: 'regenerate' | 'fixed', body: unknown) => {
    setConfirming(false);
    setBusy(kind);
    setFailure(undefined);
    postJson(`/api/auth/token/${kind}`, body)
      .then(parseToken)
      .then(next => postJson('/api/auth/login', { token: next.token }))
      .then(
        () => {
          setFixed('');
          refetch();
        },
        (err: Error) => setFailure(err.message),
      )
      .finally(() => setBusy(undefined));
  };
  const submitFixed = (event: FormEvent) => {
    event.preventDefault();
    change('fixed', { token: fixed.trim() });
  };

  return (
    <Block title={tr('loginToken')}>
      <p className="settings-note">{tr('loginTokenNote')}</p>
      {error && (
        <FetchError
          what={tr('loginToken')}
          error={error}
          retry={refetch}
          stale={value !== undefined}
          inline
          source={host}
        />
      )}
      {value && (
        <>
          <p className="settings-note">{tr(MODES[value.mode])}</p>
          <div className="login-token-row">
            <code className="login-token-value">{shown ? value.token : '••••••••••••'}</code>
            <IconButton
              icon={shown ? EyeOff : Eye}
              label={shown ? tr('hideToken') : tr('showToken')}
              onClick={() => setShown(!shown)}
            />
            <CopyButton text={value.token} label={tr('copyToken')} />
            <IconButton icon={QrCode} label={tr('loginQr')} aria-pressed={qr} onClick={() => setQr(!qr)} />
          </div>
          {qr && <LoginQr link={`${location.origin}/?token=${encodeURIComponent(value.token)}`} />}
          {value.mode === 'fixed' ? (
            <p className="settings-note">{tr('tokenFixedNoRegenerate')}</p>
          ) : (
            <div>
              <Button
                danger
                busy={busy === 'regenerate'}
                disabled={busy !== undefined}
                onClick={() => setConfirming(true)}
              >
                {tr('regenerateToken')}
              </Button>
            </div>
          )}
          <form className="login-token-fixed" onSubmit={submitFixed}>
            <label htmlFor={fixedId}>{tr('fixedToken')}</label>
            <input
              id={fixedId}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={fixed}
              placeholder={tr('fixedTokenHint')}
              onChange={event => setFixed(event.target.value)}
            />
            <Button type="submit" busy={busy === 'fixed'} disabled={busy !== undefined || fixed.trim() === ''}>
              {tr('setFixedToken')}
            </Button>
          </form>
          {failure && (
            <p className="settings-result" role="alert">
              {failure}
            </p>
          )}
        </>
      )}
      <Dialog
        open={confirming}
        title={tr('regenerateTokenTitle')}
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button onClick={() => setConfirming(false)} data-autofocus>
              {tr('cancel')}
            </Button>
            <Button variant="primary" danger onClick={() => change('regenerate', {})}>
              {tr('regenerateToken')}
            </Button>
          </>
        }
      >
        <p>{tr('regenerateTokenBody')}</p>
      </Dialog>
    </Block>
  );
}

/** 登录链接的二维码与链接本身。深的模块落在浅的底上：深色主题里正文是浅的，两种颜色对调 */
function LoginQr({ link }: { link: string }) {
  const { size, data } = encode(link, { border: 4 });
  const dark = useAppearance().shown.current.theme.kind === 'dark';
  const modules = data.flatMap((row, y) => row.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : []))).join('');
  return (
    <figure className="login-qr" data-swap={dark || undefined}>
      <svg role="img" aria-label={tr('loginQr')} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
        <path d={modules} />
      </svg>
      <figcaption className="settings-path">{link}</figcaption>
    </figure>
  );
}
