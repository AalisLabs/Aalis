import { type ApprovalRequest, approvals } from '../../packages/api-approval/src/index.js';
import { definePlugin, provide } from '../../packages/core/src/index.js';

/** 审批服务的替身：把每个审批请求记进 requests，一律批准 */
export const approvingPlugin = (requests: ApprovalRequest[]) =>
  definePlugin({
    name: 'zz-approvals',
    uses: { provide },
    apply({ provide }) {
      provide.use(approvals, {
        async request(req) {
          requests.push(req);
          return { approvalId: `zz-${requests.length}`, approved: true };
        },
        list: () => [],
        attachSurface: () => {
          throw new Error('替身不接审批面');
        },
      });
    },
  });
