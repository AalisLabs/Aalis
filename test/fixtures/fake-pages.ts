import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// ════════════════════════════════════════════════════════════
// Cloudflare Pages（Direct Upload）API 的本机替身，只监听 127.0.0.1。回应的形状照以前在临时项目上实测过的：
// - 应答都是 `{ success, errors: [{ code, message }], messages, result }`；
// - 项目端点与建部署认 API 令牌，资产端点只认上传凭据（JWT），拿错一律 401；
// - 资产存储不核对键与内容；建部署的 manifest 引了存储里没有的键回 400；
// - 新建的部署 latest_stage 是 queued，查过 queuedPolls 次之后变成 deploy 阶段的 success（或 failure、canceled、skipped）；
// - 列部署的 per_page 超过 25 回 400（8000024）：实测 100 被拒、25 通过；
// - 分支别名只挂在这个分支最新一次成功的部署上，同一分支上更早的部署 aliases 是 null。
// ════════════════════════════════════════════════════════════

type Outcome = 'success' | 'failure' | 'canceled' | 'skipped';

export interface FakeDeployment {
  id: string;
  branch: string;
  manifest: Record<string, string>;
  polls: number;
  /** 查过 queuedPolls 次之后 deploy 阶段的结局 */
  outcome: Outcome;
  /** 不设时按分支别名的规则给 */
  aliases?: string[];
  modifiedOn?: string;
  createdOn?: string;
}

export interface FakePages {
  /** API 基址，同真实的 /client/v4 */
  readonly url: string;
  readonly token: string;
  readonly accountId: string;
  readonly projectName: string;
  readonly project: { production_branch: string; subdomain: string };
  readonly assets: Map<string, { bytes: Buffer; contentType: string }>;
  readonly deployments: FakeDeployment[];
  /** 收到的请求：方法与路径 */
  readonly requests: Array<{ method: string; path: string }>;
  /** 新建的部署要查几次才有结局；缺省 0（建好就有） */
  queuedPolls: number;
  /** 下一次建的部署的结局 */
  nextOutcome: Outcome;
  /** 列部署每页最多给几条，再受请求的 per_page 限制；缺省 25 */
  pageSize: number;
  listLimit?: number;
  omitTotals?: boolean;
  onUpload?: () => void;
  onList?: () => void;
  onDelete?: () => void;
  addDeployment(branch: string): FakeDeployment;
  /** 下一次路径含 fragment 的请求回这个错误 */
  fail(fragment: string, status: number, message: string): void;
  /** 下一次路径含 fragment 的请求一直不应答 */
  stall(fragment: string): void;
  /** 部署的文件：路径 → 内容与类型 */
  filesOf(deployment: FakeDeployment): Map<string, { bytes: Buffer; contentType: string }>;
  close(): Promise<void>;
}

export async function startFakePages(projectName = 'works'): Promise<FakePages> {
  const token = `tok-${randomUUID()}`;
  const accountId = '0123456789abcdef0123456789abcdef';
  const jwts = new Set<string>();
  const failures: Array<{ fragment: string; status: number; message: string }> = [];
  const stalls: string[] = [];
  const base = `/client/v4`;
  const projectPath = `${base}/accounts/${accountId}/pages/projects/${projectName}`;

  const send = (res: ServerResponse, status: number, result: unknown, resultInfo?: object, code = 8000000 + status) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    const ok = status < 400;
    res.end(
      JSON.stringify({
        success: ok,
        errors: ok ? [] : [{ code, message: result }],
        messages: [],
        result: ok ? result : null,
        ...(resultInfo && { result_info: resultInfo }),
      }),
    );
  };

  const done = (d: FakeDeployment) => d.polls >= fake.queuedPolls;
  const deploymentJson = (d: FakeDeployment) => {
    const current = fake.deployments
      .filter(each => each.branch === d.branch && done(each) && each.outcome === 'success')
      .at(-1);
    return {
      id: d.id,
      environment: d.branch === fake.project.production_branch ? 'production' : 'preview',
      aliases: d.aliases ?? (current === d ? [`https://${d.branch}.${fake.project.subdomain}`] : null),
      modified_on: d.modifiedOn ?? new Date().toISOString(),
      created_on: d.createdOn ?? d.modifiedOn ?? new Date().toISOString(),
      deployment_trigger: { metadata: { branch: d.branch } },
      latest_stage: done(d) ? { name: 'deploy', status: d.outcome } : { name: 'queued', status: 'active' },
    };
  };

  async function handle(req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> {
    const path = req.url ?? '';
    const auth = req.headers.authorization?.replace(/^Bearer /, '');
    fake.requests.push({ method: req.method ?? '', path });
    const stalled = stalls.findIndex(fragment => path.includes(fragment));
    if (stalled >= 0) {
      stalls.splice(stalled, 1);
      return;
    }
    const failure = failures.findIndex(each => path.includes(each.fragment));
    if (failure >= 0) {
      const [{ status, message }] = failures.splice(failure, 1);
      return send(res, status, message);
    }
    const viaToken = () => auth === token;
    const viaJwt = () => auth !== undefined && jwts.has(auth);

    if (path.startsWith(`${base}/pages/assets/`)) {
      if (!viaJwt()) return send(res, 401, 'Unauthorized');
      if (path.endsWith('/upload')) {
        for (const item of JSON.parse(body.toString()) as Array<{
          key: string;
          value: string;
          metadata: { contentType: string };
          base64: boolean;
        }>) {
          if (!/^[0-9a-f]{32}$/.test(item.key) || !item.base64) return send(res, 400, 'bad asset');
          if (!fake.assets.has(item.key)) {
            fake.assets.set(item.key, {
              bytes: Buffer.from(item.value, 'base64'),
              contentType: item.metadata.contentType,
            });
          }
        }
        fake.onUpload?.();
        fake.onUpload = undefined;
        return send(res, 200, { successful_key_count: 1 });
      }
      return send(res, 404, 'Not found');
    }
    if (!path.startsWith(projectPath)) return send(res, 404, 'Project not found');
    if (!viaToken()) return send(res, 403, 'Authentication error');
    const rest = path.slice(projectPath.length);
    if (req.method === 'GET' && rest === '') {
      return send(res, 200, { name: projectName, ...fake.project });
    }
    if (req.method === 'GET' && rest === '/upload-token') {
      const jwt = `eyJ.${randomUUID()}.sig`;
      jwts.add(jwt);
      return send(res, 200, { jwt });
    }
    if (req.method === 'GET' && rest.startsWith('/deployments?')) {
      const query = new URL(`http://fake${rest}`).searchParams;
      const page = Number(query.get('page') ?? '1');
      const perPage = Number(query.get('per_page') ?? '25');
      if (!Number.isInteger(perPage) || perPage < 1 || perPage > 25)
        return send(
          res,
          400,
          'Invalid list options provided. Review the `page` or `per_page` parameter.',
          undefined,
          8000024,
        );
      const size = Math.min(perPage, fake.pageSize);
      const all = [...fake.deployments]
        .reverse()
        .filter(d => query.get('env') !== 'preview' || d.branch !== fake.project.production_branch);
      const listed = all
        .slice((page - 1) * size, page * size)
        .slice(0, fake.listLimit)
        .map(deploymentJson);
      fake.onList?.();
      fake.onList = undefined;
      return send(res, 200, listed, {
        page,
        per_page: size,
        count: all.slice((page - 1) * size, page * size).slice(0, fake.listLimit).length,
        ...(!fake.omitTotals && { total_count: all.length, total_pages: Math.ceil(all.length / size) }),
      });
    }
    if (req.method === 'POST' && rest === '/deployments') {
      const form = await new Request('http://fake', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body: new Uint8Array(body),
      }).formData();
      const manifest = JSON.parse(String(form.get('manifest'))) as Record<string, string>;
      if (Object.values(manifest).some(key => !fake.assets.has(key))) return send(res, 400, 'missing asset');
      const d: FakeDeployment = {
        id: randomUUID(),
        branch: String(form.get('branch') ?? fake.project.production_branch),
        manifest,
        polls: 0,
        outcome: fake.nextOutcome,
        modifiedOn: new Date(Date.now() + fake.deployments.length).toISOString(),
        createdOn: new Date(Date.now() + fake.deployments.length).toISOString(),
      };
      fake.nextOutcome = 'success';
      fake.deployments.push(d);
      return send(res, 200, deploymentJson(d));
    }
    const polled = req.method === 'GET' && fake.deployments.find(d => rest === `/deployments/${d.id}`);
    if (polled) {
      polled.polls++;
      return send(res, 200, deploymentJson(polled));
    }
    const deleted = req.method === 'DELETE' && fake.deployments.find(d => rest.startsWith(`/deployments/${d.id}`));
    if (deleted) {
      const i = fake.deployments.indexOf(deleted);
      fake.deployments.splice(i, 1);
      fake.onDelete?.();
      fake.onDelete = undefined;
      return send(res, 200, null);
    }
    return send(res, 404, 'Not found');
  }

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks)).catch(err => send(res, 500, String(err)));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const fake: FakePages = {
    url: `http://127.0.0.1:${port}${base}`,
    token,
    accountId,
    projectName,
    project: { production_branch: 'main', subdomain: `${projectName}.pages.dev` },
    assets: new Map(),
    deployments: [],
    requests: [],
    queuedPolls: 0,
    nextOutcome: 'success',
    pageSize: 25,
    addDeployment(branch) {
      // 创建时间在加的时候定下、按加的先后递增：列部署时现取时钟的话，负载高时两条的先后会颠倒
      const createdOn = new Date(Date.now() + fake.deployments.length).toISOString();
      const d: FakeDeployment = { id: randomUUID(), branch, manifest: {}, polls: 0, outcome: 'success', createdOn };
      fake.deployments.push(d);
      return d;
    },
    fail: (fragment, status, message) => failures.push({ fragment, status, message }),
    stall: fragment => stalls.push(fragment),
    filesOf: d =>
      new Map(
        Object.entries(d.manifest).map(([path, key]) => [
          path,
          fake.assets.get(key) ?? { bytes: Buffer.alloc(0), contentType: '' },
        ]),
      ),
    close: () => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
  return fake;
}
